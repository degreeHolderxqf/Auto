const crypto = require("node:crypto");

const HEADER_NAME = "x-evolution-webhook-secret";
const MIN_SECRET_BYTES = 32;

function isEvolutionWebhookSecretConfigured(secret = process.env.EVOLUTION_WEBHOOK_SECRET) {
  return typeof secret === "string" && Buffer.byteLength(secret, "utf8") >= MIN_SECRET_BYTES;
}

function isEvolutionWebhookAuthorized(req, expectedSecret = process.env.EVOLUTION_WEBHOOK_SECRET) {
  if (!isEvolutionWebhookSecretConfigured(expectedSecret)) return false;
  const providedSecret = req?.headers?.[HEADER_NAME];
  if (typeof providedSecret !== "string") return false;

  const expected = Buffer.from(expectedSecret, "utf8");
  const provided = Buffer.from(providedSecret, "utf8");
  return expected.length === provided.length && crypto.timingSafeEqual(provided, expected);
}

module.exports = {
  isEvolutionWebhookSecretConfigured,
  isEvolutionWebhookAuthorized
};
