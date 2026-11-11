const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MANUAL_PAYMENT_PROVIDER,
  PAYMENT_AMOUNT_MINOR,
  createManualPaymentRequest,
  getPaymentInstructions,
  normalizePaymentReference,
  reviewManualPayment
} = require("../src/services/saasPaymentService");

const userId = "00000000-0000-4000-8000-000000000001";
const adminId = "00000000-0000-4000-8000-000000000002";
const orderId = "00000000-0000-4000-8000-000000000003";

function makeAccessPool({ role = "USER", freeLeadsUsed = 5, admin = false } = {}) {
  const statements = [];
  const client = {
    async query(sql, params = []) {
      const statement = sql.replace(/\s+/g, " ").trim();
      statements.push({ statement, params });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
      if (statement.includes("FROM saas_users u CROSS JOIN saas_bootstrap_state b")) {
        return {
          rowCount: 1,
          rows: [{
            id: admin ? adminId : userId,
            email_normalized: admin ? "himanshusoni7899@gmail.com" : "user@example.com",
            role,
            registered_at: new Date("2026-11-03T00:00:00Z"),
            disabled_at: null,
            admin_user_id: admin ? adminId : null,
            payment_launch_at: new Date("2026-11-02T12:00:00Z"),
            has_lifetime_entitlement: false,
            free_leads_used: freeLeadsUsed
          }]
        };
      }
      if (statement.startsWith("SELECT id FROM saas_users WHERE id")) {
        return { rowCount: 1, rows: [{ id: params[0] }] };
      }
      if (statement.includes("FROM saas_payment_orders") && statement.includes("status = 'PENDING'")) {
        return { rowCount: 0, rows: [] };
      }
      if (statement.startsWith("INSERT INTO saas_payment_orders")) {
        return { rowCount: 1, rows: [] };
      }
      if (statement.startsWith("SELECT u.id, u.email_normalized, u.role, b.admin_user_id")) {
        return {
          rowCount: 1,
          rows: [{
            id: admin ? adminId : userId,
            email_normalized: admin ? "himanshusoni7899@gmail.com" : "user@example.com",
            role,
            admin_user_id: admin ? adminId : null
          }]
        };
      }
      if (statement.startsWith("SELECT id, user_id, provider_order_id AS reference")) {
        return {
          rowCount: 1,
          rows: [{
            id: orderId,
            user_id: userId,
            reference: "123456789012",
            amount_minor: PAYMENT_AMOUNT_MINOR,
            currency: "INR",
            status: "PENDING"
          }]
        };
      }
      if (statement.startsWith("INSERT INTO saas_payment_transactions")
        || statement.startsWith("INSERT INTO saas_entitlements")
        || statement.startsWith("UPDATE saas_payment_orders")
        || statement.startsWith("INSERT INTO saas_admin_audit")) {
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected SQL in SaaS payment test: ${statement}`);
    },
    release() {}
  };
  return {
    statements,
    pool: {
      async connect() { return client; },
      async query(...args) { return client.query(...args); }
    }
  };
}

test("manual payment instructions require a valid configured UPI ID", () => {
  const previous = process.env.SAAS_PAYMENT_UPI_ID;
  try {
    process.env.SAAS_PAYMENT_UPI_ID = "merchant@bank";
    assert.deepEqual(getPaymentInstructions(), {
      configured: true,
      upiId: "merchant@bank",
      amountMinor: 99900,
      currency: "INR"
    });
    process.env.SAAS_PAYMENT_UPI_ID = "not a UPI ID";
    assert.equal(getPaymentInstructions().configured, false);
    assert.equal(getPaymentInstructions().upiId, null);
  } finally {
    if (previous === undefined) delete process.env.SAAS_PAYMENT_UPI_ID;
    else process.env.SAAS_PAYMENT_UPI_ID = previous;
  }
});

test("payment references are validated before they are stored", () => {
  assert.equal(normalizePaymentReference("  UPI-123456789  "), "UPI-123456789");
  assert.throws(() => normalizePaymentReference("123"), /Transaction reference/);
  assert.throws(() => normalizePaymentReference("invalid reference"), /Transaction reference/);
});

test("does not accept payment references before a UPI destination is configured", async () => {
  const previous = process.env.SAAS_PAYMENT_UPI_ID;
  delete process.env.SAAS_PAYMENT_UPI_ID;
  try {
    await assert.rejects(
      () => createManualPaymentRequest({ async connect() { throw new Error("Should not connect"); } }, userId, "UPI-123456789"),
      (error) => error.statusCode === 503
    );
  } finally {
    if (previous !== undefined) process.env.SAAS_PAYMENT_UPI_ID = previous;
  }
});

test("creates a pending ₹999 manual request only after free leads are exhausted", async () => {
  const previous = process.env.SAAS_PAYMENT_UPI_ID;
  process.env.SAAS_PAYMENT_UPI_ID = "merchant@bank";
  try {
    const { pool, statements } = makeAccessPool();
    const result = await createManualPaymentRequest(pool, userId, "UPI-123456789");
    const insert = statements.find(({ statement }) => statement.startsWith("INSERT INTO saas_payment_orders"));

    assert.equal(result.order.status, "PENDING");
    assert.equal(result.order.reference, "UPI-123456789");
    assert.equal(result.order.amountMinor, PAYMENT_AMOUNT_MINOR);
    assert.equal(insert.params[2], MANUAL_PAYMENT_PROVIDER);
    assert.equal(insert.params[3], "UPI-123456789");
    assert.equal(insert.params[5], 99900);

    const unexhausted = makeAccessPool({ freeLeadsUsed: 4 });
    await assert.rejects(
      () => createManualPaymentRequest(unexhausted.pool, userId, "UPI-123456789"),
      (error) => error.statusCode === 409
    );
    assert.equal(
      unexhausted.statements.some(({ statement }) => statement.startsWith("INSERT INTO saas_payment_orders")),
      false
    );
  } finally {
    if (previous === undefined) delete process.env.SAAS_PAYMENT_UPI_ID;
    else process.env.SAAS_PAYMENT_UPI_ID = previous;
  }
});

test("only the bound super admin can verify a payment and grant entitlement", async () => {
  const { pool, statements } = makeAccessPool({ role: "ADMIN", admin: true });
  const result = await reviewManualPayment(
    pool,
    { id: adminId },
    orderId,
    true
  );
  assert.equal(result.status, "SUCCESS");
  assert.equal(
    statements.some(({ statement }) => statement.startsWith("INSERT INTO saas_entitlements")),
    true
  );
  assert.equal(
    statements.some(({ statement }) => statement.startsWith("INSERT INTO saas_admin_audit")),
    true
  );

  const nonAdmin = makeAccessPool();
  await assert.rejects(
    () => reviewManualPayment(nonAdmin.pool, { id: userId }, orderId, true),
    (error) => error.statusCode === 403
  );
  assert.equal(
    nonAdmin.statements.some(({ statement }) => statement.startsWith("SELECT id, user_id, provider_order_id")),
    false
  );
});

test("rejecting an unverified payment does not grant an entitlement", async () => {
  const { pool, statements } = makeAccessPool({ role: "ADMIN", admin: true });
  const result = await reviewManualPayment(
    pool,
    { id: adminId },
    orderId,
    false,
    "Transfer reference could not be verified"
  );
  assert.equal(result.status, "FAILED");
  assert.equal(
    statements.some(({ statement }) => statement.startsWith("INSERT INTO saas_entitlements")),
    false
  );
  const update = statements.find(({ statement }) => statement.startsWith("UPDATE saas_payment_orders"));
  assert.equal(update.params[1], "FAILED");
});
