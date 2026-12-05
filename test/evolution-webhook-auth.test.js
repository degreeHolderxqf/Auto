const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  isEvolutionWebhookSecretConfigured,
  isEvolutionWebhookAuthorized
} = require("../src/services/evolutionWebhookAuth");

const secret = "a".repeat(32);

test("Evolution webhook secret must be at least 32 bytes", () => {
  assert.equal(isEvolutionWebhookSecretConfigured(secret), true);
  assert.equal(isEvolutionWebhookSecretConfigured("short"), false);
  assert.equal(isEvolutionWebhookSecretConfigured(""), false);
});

test("Evolution webhook authorization requires an exact matching header", () => {
  assert.equal(
    isEvolutionWebhookAuthorized({ headers: { "x-evolution-webhook-secret": secret } }, secret),
    true
  );
  assert.equal(
    isEvolutionWebhookAuthorized({ headers: { "x-evolution-webhook-secret": "b".repeat(32) } }, secret),
    false
  );
  assert.equal(isEvolutionWebhookAuthorized({ headers: {} }, secret), false);
  assert.equal(isEvolutionWebhookAuthorized({ headers: { "x-evolution-webhook-secret": secret } }, "short"), false);
});
