const assert = require("node:assert/strict");
const { test } = require("node:test");
const handler = require("../src/server.cjs");

function createResponse() {
  return {
    headers: {},
    statusCode: null,
    body: "",
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = body;
    }
  };
}

test("Evolution webhook rejects requests without the configured secret", async () => {
  process.env.EVOLUTION_WEBHOOK_SECRET = "a".repeat(32);
  const res = createResponse();

  await handler(
    { method: "POST", url: "/api/webhooks/evolution", headers: { host: "localhost" } },
    res
  );

  assert.equal(res.statusCode, 401);
  assert.equal(JSON.parse(res.body).error, "Unauthorized");
});

test("Evolution webhook remains disabled until a strong secret is configured", async () => {
  process.env.EVOLUTION_WEBHOOK_SECRET = "short";
  const res = createResponse();

  await handler(
    { method: "POST", url: "/api/webhooks/evolution", headers: { host: "localhost" } },
    res
  );

  assert.equal(res.statusCode, 503);
  assert.equal(JSON.parse(res.body).error, "Webhook authentication is not configured");
});

test("Evolution webhook accepts authenticated non-message events", async () => {
  process.env.EVOLUTION_WEBHOOK_SECRET = "a".repeat(32);
  const res = createResponse();

  await handler(
    {
      method: "POST",
      url: "/api/webhooks/evolution",
      headers: {
        host: "localhost",
        "x-evolution-webhook-secret": process.env.EVOLUTION_WEBHOOK_SECRET
      },
      body: { event: "connection.update", data: {} }
    },
    res
  );

  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).received, true);
});
