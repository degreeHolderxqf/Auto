const crypto = require("node:crypto");
const {
  AUTHORIZED_ADMIN_EMAIL,
  FREE_LEAD_LIMIT,
  getAccountState
} = require("./saasAccessService");

const MANUAL_PAYMENT_PROVIDER = "MANUAL_UPI";
const PAYMENT_AMOUNT_MINOR = 99900;
const PAYMENT_CURRENCY = "INR";

function paymentError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function getPaymentInstructions() {
  const upiId = process.env.SAAS_PAYMENT_UPI_ID?.trim() || "";
  return {
    configured: /^[A-Za-z0-9._-]{2,256}@[A-Za-z0-9.-]{2,64}$/.test(upiId),
    upiId: /^[A-Za-z0-9._-]{2,256}@[A-Za-z0-9.-]{2,64}$/.test(upiId) ? upiId : null,
    amountMinor: PAYMENT_AMOUNT_MINOR,
    currency: PAYMENT_CURRENCY
  };
}

function normalizePaymentReference(value) {
  if (typeof value !== "string") {
    throw paymentError("Enter the UPI transaction reference after making the transfer.");
  }
  const reference = value.trim();
  if (!/^[A-Za-z0-9._/-]{6,128}$/.test(reference)) {
    throw paymentError("Transaction reference must be 6-128 letters, numbers, dots, underscores, slashes, or hyphens.");
  }
  return reference;
}

async function getPaymentState(pool, userId) {
  const result = await pool.query(`
    SELECT id, provider_order_id AS reference, amount_minor, currency, status, created_at
    FROM saas_payment_orders
    WHERE user_id = $1 AND provider = $2
    ORDER BY created_at DESC
    LIMIT 1
  `, [userId, MANUAL_PAYMENT_PROVIDER]);
  return result.rows[0] || null;
}

async function createManualPaymentRequest(pool, userId, submittedReference) {
  const instructions = getPaymentInstructions();
  if (!instructions.configured) {
    throw paymentError("Manual UPI payments are not configured. Contact support.", 503);
  }

  const reference = normalizePaymentReference(submittedReference);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const account = await client.query(
      "SELECT id FROM saas_users WHERE id = $1 FOR UPDATE",
      [userId]
    );
    if (account.rowCount !== 1) throw new Error("Authenticated user account was not found");
    const accountState = await getAccountState(client, userId);
    if (accountState.unlimited) {
      throw paymentError("This account already has unlimited lead access.", 409);
    }
    if (accountState.freeLeadsUsed < FREE_LEAD_LIMIT) {
      throw paymentError("Use your remaining free leads before requesting paid access.", 409);
    }

    const pending = await client.query(`
      SELECT id, provider_order_id AS reference, amount_minor, currency, status, created_at
      FROM saas_payment_orders
      WHERE user_id = $1 AND provider = $2 AND status = 'PENDING'
      ORDER BY created_at DESC
      LIMIT 1
      FOR UPDATE
    `, [userId, MANUAL_PAYMENT_PROVIDER]);
    if (pending.rowCount) {
      if (pending.rows[0].reference === reference) {
        await client.query("COMMIT");
        return { order: pending.rows[0], duplicate: true };
      }
      throw paymentError("A payment request is already awaiting review.", 409);
    }

    const order = {
      id: crypto.randomUUID(),
      reference,
      amountMinor: PAYMENT_AMOUNT_MINOR,
      currency: PAYMENT_CURRENCY,
      status: "PENDING"
    };
    await client.query(`
      INSERT INTO saas_payment_orders
        (id, user_id, provider, provider_order_id, idempotency_key, amount_minor, currency, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING')
    `, [
      order.id,
      userId,
      MANUAL_PAYMENT_PROVIDER,
      reference,
      crypto.randomUUID(),
      PAYMENT_AMOUNT_MINOR,
      PAYMENT_CURRENCY
    ]);

    await client.query("COMMIT");
    return { order, duplicate: false };
  } catch (error) {
    await client.query("ROLLBACK");
    if (error.code === "23505") {
      throw paymentError("This transaction reference has already been submitted.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function listPendingManualPayments(pool, admin) {
  await assertAuthorizedAdmin(pool, admin.id);
  const result = await pool.query(`
    SELECT o.id, o.user_id, u.email, o.provider_order_id AS reference,
           o.amount_minor, o.currency, o.created_at
    FROM saas_payment_orders o
    JOIN saas_users u ON u.id = o.user_id
    WHERE o.provider = $1 AND o.status = 'PENDING'
    ORDER BY o.created_at ASC
    LIMIT 100
  `, [MANUAL_PAYMENT_PROVIDER]);
  return result.rows;
}

async function assertAuthorizedAdmin(client, adminId) {
  const result = await client.query(`
    SELECT u.id, u.email_normalized, u.role, b.admin_user_id
    FROM saas_users u
    CROSS JOIN saas_bootstrap_state b
    WHERE u.id = $1 AND b.singleton = TRUE
  `, [adminId]);
  const admin = result.rows[0];
  if (!admin || admin.role !== "ADMIN"
    || admin.email_normalized !== AUTHORIZED_ADMIN_EMAIL
    || String(admin.id) !== String(admin.admin_user_id)) {
    throw paymentError("Administrator access is required.", 403);
  }
  return admin;
}

async function reviewManualPayment(pool, admin, orderId, approve, reason = "") {
  if (typeof orderId !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
    throw paymentError("A valid payment request ID is required.");
  }
  if (typeof approve !== "boolean") {
    throw paymentError("Payment decision must be approve or reject.");
  }
  const reviewReason = typeof reason === "string" ? reason.trim().slice(0, 500) : "";
  if (!approve && !reviewReason) {
    throw paymentError("Add a reason when rejecting a payment request.");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const authorizedAdmin = await assertAuthorizedAdmin(client, admin.id);
    const result = await client.query(`
      SELECT id, user_id, provider_order_id AS reference, amount_minor, currency, status
      FROM saas_payment_orders
      WHERE id = $1 AND provider = $2
      FOR UPDATE
    `, [orderId, MANUAL_PAYMENT_PROVIDER]);
    const order = result.rows[0];
    if (!order) throw paymentError("Payment request was not found.", 404);
    if (order.status !== "PENDING") {
      throw paymentError("Payment request has already been reviewed.", 409);
    }

    if (approve) {
      await client.query(`
        INSERT INTO saas_payment_transactions
          (id, order_id, provider_payment_id, amount_minor, currency, status, verified_at, raw_event)
        VALUES ($1, $2, $3, $4, $5, 'VERIFIED', clock_timestamp(), $6::jsonb)
      `, [
        crypto.randomUUID(),
        order.id,
        order.reference,
        order.amount_minor,
        order.currency,
        JSON.stringify({ provider: MANUAL_PAYMENT_PROVIDER, verifiedBy: authorizedAdmin.id })
      ]);
      await client.query(`
        INSERT INTO saas_entitlements (id, user_id, kind, source)
        VALUES ($1, $2, 'MANUAL_LIFETIME', $3)
        ON CONFLICT DO NOTHING
      `, [crypto.randomUUID(), order.user_id, `${MANUAL_PAYMENT_PROVIDER}:${order.reference}`]);
    }

    const status = approve ? "SUCCESS" : "FAILED";
    await client.query(`
      UPDATE saas_payment_orders
      SET status = $2, updated_at = clock_timestamp()
      WHERE id = $1
    `, [order.id, status]);
    await client.query(`
      INSERT INTO saas_admin_audit
        (id, admin_user_id, admin_email, target_user_id, action, previous_value, new_value, reason)
      VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
    `, [
      crypto.randomUUID(),
      authorizedAdmin.id,
      authorizedAdmin.email_normalized,
      order.user_id,
      approve ? "MANUAL_PAYMENT_APPROVED" : "MANUAL_PAYMENT_REJECTED",
      JSON.stringify({ status: "PENDING" }),
      JSON.stringify({ status, reference: order.reference }),
      reviewReason || "UPI transfer reference verified by administrator"
    ]);

    await client.query("COMMIT");
    return { id: order.id, status, userId: order.user_id };
  } catch (error) {
    await client.query("ROLLBACK");
    if (error.code === "23505") {
      throw paymentError("This transaction reference has already been verified.", 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  MANUAL_PAYMENT_PROVIDER,
  PAYMENT_AMOUNT_MINOR,
  createManualPaymentRequest,
  getPaymentInstructions,
  getPaymentState,
  listPendingManualPayments,
  normalizePaymentReference,
  reviewManualPayment
};
