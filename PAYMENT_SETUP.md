# Manual payment setup

The free account allowance is five unique leads, once per account. After that,
users can request one-time lifetime access for INR 999. Payments are collected
outside the application; there is no payment processor or automatic payment
verification in this flow.

Configure the backend environment variable `SAAS_PAYMENT_UPI_ID` with the
receiving UPI ID. Do not put this value in frontend environment variables. If it
is missing or invalid, the app will not accept payment requests.

After a user submits a transaction reference, sign in with the bound super
administrator account and open the Account page. Verify the amount and
transaction in the UPI/bank account before selecting **Verify & grant**. The
backend records the transaction, grants lifetime access, and writes an
append-only admin audit entry in the same database transaction. Rejecting a
request requires a reason.

The administrator account `himanshusoni7899@gmail.com` is unlimited and never
needs to pay. Its administrator role must first be set up using the existing
verified-email and one-time `ADMIN_BOOTSTRAP_TOKEN` process.

Manual verification does not guarantee that the user's bank or transfer method
has no fees. Confirm the applicable terms with the payment provider.
