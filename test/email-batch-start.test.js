const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, test } = require("node:test");

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "email-batch-start-test-"));
process.env.DATABASE_PATH = path.join(tempDir, "leads.sqlite");
process.env.MIN_APP_RELEVANCE_SCORE = "0";
process.env.MIN_EMPLOYEE_COUNT = "0";

const handler = require("../src/server.cjs");
const db = require("../src/db/database");
const emailSender = require("../src/services/emailSender");
const saasAuthRoutes = require("../src/api/saasAuthRoutes");

after(() => {
  try { db.getRawDb().close(); } catch { /* database may not have been opened */ }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("email batch creation returns a batch id without sending inside the start request", async () => {
  const company = db.upsertCompany({
    name: "Batch Start Test Company",
    normalized_name: "batch-start-test-company",
    status: "READY",
    app_relevance_score: 100,
  });
  db.upsertContact({
    company_id: company.id,
    email: "developer@batch-start-test.example",
    email_type: "Personal / Professional",
    confidence: "HIGH",
  });

  const originals = {
    authenticateLegacyRequest: saasAuthRoutes.authenticateLegacyRequest,
    authorizeCronRequest: saasAuthRoutes.authorizeCronRequest,
    scheduleNextChunk: emailSender.scheduleNextChunk,
    processBatchChunk: emailSender.processBatchChunk,
  };
  let processCalled = false;
  let processOptions = null;
  saasAuthRoutes.authenticateLegacyRequest = async () => true;
  emailSender.scheduleNextChunk = () => {};
  emailSender.processBatchChunk = async (_batchId, options) => {
    processCalled = true;
    processOptions = options;
    return { moreWork: true };
  };

  try {
    const response = {
      statusCode: null,
      headers: {},
      setHeader(name, value) {
        this.headers[name] = value;
      },
      end(body) {
        this.body = body;
      },
    };

    await handler({
      method: "POST",
      url: "/api/email/send",
      headers: { host: "localhost" },
      body: { leadIds: [company.id], dryRun: true, templateId: "freelancingStores" },
    }, response);

    const payload = JSON.parse(response.body);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(payload.success, true);
    assert.ok(payload.batchId);
    assert.equal(payload.results.pending, 1);
    assert.equal(processCalled, false);
    assert.equal(db.getEmailBatch(payload.batchId).pending, 1);

    const resumeResponse = {
      statusCode: null,
      headers: {},
      setHeader(name, value) {
        this.headers[name] = value;
      },
      end(body) {
        this.body = body;
      },
    };
    await handler({
      method: "POST",
      url: `/api/email/batch/${payload.batchId}/resume`,
      headers: { host: "localhost" },
      body: {},
    }, resumeResponse);

    assert.equal(resumeResponse.statusCode, 200);
    assert.equal(processCalled, true);
    assert.deepEqual(processOptions, { verify: true, chunkSize: 1, wallMs: 25000 });
  } finally {
    saasAuthRoutes.authenticateLegacyRequest = originals.authenticateLegacyRequest;
    saasAuthRoutes.authorizeCronRequest = originals.authorizeCronRequest;
    emailSender.scheduleNextChunk = originals.scheduleNextChunk;
    emailSender.processBatchChunk = originals.processBatchChunk;
  }
});

test("Vercel GET cron requests are authorized and reach the email batch worker", async () => {
  const originalSecret = process.env.CRON_SECRET;
  const originalAuthenticate = saasAuthRoutes.authenticateLegacyRequest;
  process.env.CRON_SECRET = "test-cron-secret-that-is-long-enough";
  saasAuthRoutes.authenticateLegacyRequest = async () => {
    throw new Error("Cron requests should use the cron bearer authorization.");
  };

  try {
    const response = {
      statusCode: null,
      headers: {},
      setHeader(name, value) {
        this.headers[name] = value;
      },
      end(body) {
        this.body = body;
      },
    };

    await handler({
      method: "GET",
      url: "/api/email/batch/worker",
      headers: { host: "localhost", authorization: `Bearer ${process.env.CRON_SECRET}` },
    }, response);

    const payload = JSON.parse(response.body);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(payload.success, true);
    assert.equal(payload.resumed, 0);
  } finally {
    saasAuthRoutes.authenticateLegacyRequest = originalAuthenticate;
    if (originalSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalSecret;
  }
});
