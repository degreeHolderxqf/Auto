const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, test } = require("node:test");

const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "whatsapp-outreach-test-"));
process.env.DATABASE_PATH = path.join(testDataDir, "leads.sqlite");
process.env.LOGS_DIR = testDataDir;
process.env.OUTPUT_DIR = testDataDir;

const db = require("../src/db/database");
const settingsService = require("../src/services/settingsService");
const emailTemplates = require("../src/services/emailTemplates");
const whatsappGenerator = require("../src/services/whatsappGenerator");
const evolutionGoClient = require("../src/services/evolutionGoClient");
const whatsappWorkflow = require("../src/workflows/whatsappWorkflow");

let fixtureIndex = 0;
function createCompany() {
  fixtureIndex += 1;
  return db.upsertCompany({
    name: `Test Company ${fixtureIndex}`,
    normalized_name: `test-company-${fixtureIndex}`,
    domain: `test-company-${fixtureIndex}.example`
  });
}

after(() => {
  try { db.getRawDb().close(); } catch { /* database may not have been opened */ }
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

test("freelancing WhatsApp copy keeps the stable portfolio URL literal through JSON serialization", () => {
  const originalGetSettings = settingsService.getSettings;
  settingsService.getSettings = () => ({
    candidateName: "Test Candidate",
    candidateExperience: "5 years"
  });

  try {
    const generated = whatsappGenerator.generateMessage({ name: "Test Store" }, null, "freelancingStores");
    const serializedText = JSON.parse(JSON.stringify({ text: generated.text })).text;

    assert.equal(emailTemplates.PORTFOLIO_URL, "https://himanshusoni-lilac.vercel.app/");
    assert.ok(serializedText.includes("https://himanshusoni-lilac.vercel.app/"));
    assert.ok(!serializedText.includes("https\\://"));
    assert.equal(serializedText, generated.text);
  } finally {
    settingsService.getSettings = originalGetSettings;
  }
});

test("Evolution text request retains the plain URL in its serialized payload without network access", async () => {
  const originals = {
    getApiConfig: evolutionGoClient.getApiConfig,
    checkHealth: evolutionGoClient.checkHealth,
    request: evolutionGoClient.request
  };
  let capturedPayload = null;
  const apiConfig = {
    apiUrl: "https://mock.invalid",
    apiKey: "test-only",
    instanceName: "mock-instance",
    enabled: true,
    dryRun: false
  };
  const text = "Portfolio: https://himanshusoni-lilac.vercel.app/";

  evolutionGoClient.getApiConfig = () => apiConfig;
  evolutionGoClient.checkHealth = async () => ({
    authenticated: true,
    profile: "evolution-api-v2",
    apiUrl: apiConfig.apiUrl,
    instanceName: apiConfig.instanceName
  });
  evolutionGoClient.request = async (_endpoint, _method, body) => {
    capturedPayload = JSON.parse(JSON.stringify(body));
    return { ok: true, status: 200, data: { messageId: "mock-message" } };
  };

  try {
    const result = await evolutionGoClient.sendTextMessage("12025550123", text);
    assert.equal(result.ok, true);
    assert.equal(capturedPayload.text, text);
    assert.ok(!capturedPayload.text.includes("https\\://"));
  } finally {
    evolutionGoClient.getApiConfig = originals.getApiConfig;
    evolutionGoClient.checkHealth = originals.checkHealth;
    evolutionGoClient.request = originals.request;
  }
});

test("live send reservation blocks concurrent retries and applies the account-wide cooldown", () => {
  const firstCompany = createCompany();
  const secondCompany = createCompany();
  const first = db.reserveWhatsAppMessage({
    company_id: firstCompany.id,
    phone: "12025550123",
    message: "Mock message"
  }, 30000);

  assert.equal(first.ok, true);
  assert.equal(db.getWhatsAppSendBlock(firstCompany.id, "12025550123").status, "SENDING");

  const duplicate = db.reserveWhatsAppMessage({
    company_id: firstCompany.id,
    phone: "12025550123",
    message: "Mock retry"
  }, 30000);
  assert.deepEqual({ ok: duplicate.ok, reason: duplicate.reason }, { ok: false, reason: "SENDING" });

  const otherRecipient = db.reserveWhatsAppMessage({
    company_id: secondCompany.id,
    phone: "12025550124",
    message: "Mock message"
  }, 30000);
  assert.equal(otherRecipient.reason, "RATE_LIMITED");
  assert.ok(otherRecipient.retryAfterMs > 0);
});

test("dry-run logs neither count as sent nor block a later live send", () => {
  const company = createCompany();
  db.logWhatsAppMessage({
    company_id: company.id,
    phone: "12025550125",
    message: "Mock dry run",
    status: "DRY_RUN_SENT"
  });

  assert.equal(db.isWhatsAppContacted(company.id, "12025550125"), false);
  assert.equal(db.getCompanyById(company.id).whatsapp_status, "READY");
  assert.equal(db.reserveWhatsAppMessage({
    company_id: company.id,
    phone: "12025550125",
    message: "Mock live send"
  }, 0).ok, true);
});

test("dry-run batches report simulations and do not sleep between recipients", async () => {
  const originals = {
    getSettings: settingsService.getSettings,
    getActiveTemplateId: emailTemplates.getActiveTemplateId,
    sendSingleMessage: whatsappWorkflow.sendSingleMessage
  };
  settingsService.getSettings = () => ({ whatsAppDryRun: true, whatsAppEnabled: true, whatsAppDelayMs: 250 });
  emailTemplates.getActiveTemplateId = async () => "freelancingStores";
  whatsappWorkflow.sendSingleMessage = async () => ({ success: true, dryRun: true, attempted: false });

  try {
    const results = await whatsappWorkflow.sendBatch([11, 12], null, {
      sleep: async () => { throw new Error("dry runs must not wait"); }
    });
    assert.equal(results.sent, 0);
    assert.equal(results.simulated, 2);
    assert.equal(results.dryRun, true);
  } finally {
    settingsService.getSettings = originals.getSettings;
    emailTemplates.getActiveTemplateId = originals.getActiveTemplateId;
    whatsappWorkflow.sendSingleMessage = originals.sendSingleMessage;
  }
});

test("live batch preserves pacing and stops after a provider health failure", async () => {
  const originals = {
    getSettings: settingsService.getSettings,
    getActiveTemplateId: emailTemplates.getActiveTemplateId,
    sendSingleMessage: whatsappWorkflow.sendSingleMessage
  };
  settingsService.getSettings = () => ({ whatsAppDryRun: false, whatsAppEnabled: true, whatsAppDelayMs: 275 });
  emailTemplates.getActiveTemplateId = async () => "freelancingStores";
  const waits = [];
  let callCount = 0;

  try {
    whatsappWorkflow.sendSingleMessage = async () => {
      callCount += 1;
      if (callCount === 1) return { success: true, attempted: true, dryRun: false };
      if (callCount === 2) return { success: false, providerUnavailable: true, stopBatch: true, error: "Provider unavailable" };
      return { success: true, attempted: true, dryRun: false };
    };
    const results = await whatsappWorkflow.sendBatch([21, 22, 23], null, {
      sleep: async (ms) => { waits.push(ms); }
    });

    assert.equal(results.sent, 1);
    assert.equal(results.failed, 1);
    assert.equal(results.notAttempted, 1);
    assert.deepEqual(waits, [275]);
    assert.equal(callCount, 2);
  } finally {
    settingsService.getSettings = originals.getSettings;
    emailTemplates.getActiveTemplateId = originals.getActiveTemplateId;
    whatsappWorkflow.sendSingleMessage = originals.sendSingleMessage;
  }
});
