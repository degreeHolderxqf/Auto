const test = require("node:test");
const assert = require("node:assert/strict");

process.env.DATABASE_PATH = ":memory:";

const config = require("../src/config");
const db = require("../src/db/database");
const settingsService = require("../src/services/settingsService");
const validator = require("../src/services/validator");
const merchantIngestion = require("../src/services/merchantIngestion");

test("allows an explicit zero app relevance setting to disable the filter", () => {
  const previous = process.env.MIN_APP_RELEVANCE_SCORE;
  try {
    process.env.MIN_APP_RELEVANCE_SCORE = "0";
    assert.equal(settingsService.getDefaults().minAppRelevanceScore, 0);
    process.env.MIN_APP_RELEVANCE_SCORE = "42";
    assert.equal(settingsService.getDefaults().minAppRelevanceScore, 42);
    delete process.env.MIN_APP_RELEVANCE_SCORE;
    assert.equal(settingsService.getDefaults().minAppRelevanceScore, 70);
  } finally {
    if (previous === undefined) delete process.env.MIN_APP_RELEVANCE_SCORE;
    else process.env.MIN_APP_RELEVANCE_SCORE = previous;
  }
});

test("dashboard ready count and lead records include emailed contacts when score filter is disabled", () => {
  const database = db.getRawDb();
  const qualified = database.prepare(`
    INSERT INTO companies (name, normalized_name, app_relevance_score, status)
    VALUES ('Qualified', 'qualified-ready-test', 0, 'DISCOVERED')
  `).run();
  database.prepare(`
    INSERT INTO contacts (company_id, email, email_type, confidence)
    VALUES (?, 'qualified@example.com', 'General', 'MEDIUM')
  `).run(Number(qualified.lastInsertRowid));

  const lowConfidence = database.prepare(`
    INSERT INTO companies (name, normalized_name, app_relevance_score, status)
    VALUES ('Low Confidence', 'low-confidence-ready-test', 0, 'DISCOVERED')
  `).run();
  database.prepare(`
    INSERT INTO contacts (company_id, email, email_type, confidence)
    VALUES (?, 'low@example.com', 'General', 'LOW')
  `).run(Number(lowConfidence.lastInsertRowid));

  settingsService.updateSettings({ minAppRelevanceScore: 0 });
  assert.equal(config.minAppRelevanceScore, 0);
  const statistics = db.getStatistics();
  assert.equal(statistics.readyToSend, 1);
  assert.equal(statistics.minAppRelevanceScore, 0);
  assert.equal(db.getReadyQueueCount(), db.getFinalQualifiedLeads().length);
  assert.equal(db.getDashboardMetricRecords("readyToSend").length, 1);
  assert.equal(db.getDashboardMetricRecords("emailContacts").length, 2);
  assert.throws(
    () => settingsService.updateSettings({ minAppRelevanceScore: 101 }),
    /between 0 and 100/
  );

  settingsService.updateSettings({ minAppRelevanceScore: 70 });
  assert.equal(db.getStatistics().readyToSend, 0);
  assert.equal(db.getDashboardMetricRecords("readyToSend").length, 0);
});

test("customer-support emails are rejected while a professional contact remains outreach-eligible", () => {
  settingsService.updateSettings({ minAppRelevanceScore: 0 });
  const companyId = Number(db.getRawDb().prepare(`
    INSERT INTO companies (name, normalized_name, app_relevance_score, status)
    VALUES ('Support Contact Company', 'support-contact-company-test', 0, 'DISCOVERED')
  `).run().lastInsertRowid);

  db.getRawDb().prepare(`
    INSERT INTO contacts (company_id, email, email_type, confidence)
    VALUES (?, 'customer.service@example.com', 'HR / Recruitment', 'HIGH')
  `).run(companyId);
  db.getRawDb().prepare(`
    INSERT INTO contacts (company_id, email, email_type, confidence)
    VALUES (?, 'developer@example.com', 'Personal / Professional', 'MEDIUM')
  `).run(companyId);

  assert.equal(validator.classifyEmailType("customer.service@example.com"), "Support / Sales");
  assert.deepEqual(
    validator.extractOutreachEmails("support@example.org careers@example.org developer@example.org"),
    ["careers@example.org", "developer@example.org"]
  );
  assert.deepEqual(
    db.getContactsByCompanyId(companyId).map((contact) => contact.email),
    ["developer@example.com"]
  );
  assert.equal(db.getFinalQualifiedLeads().find((lead) => lead.id === companyId).email, "developer@example.com");
  assert.equal(db.getReadyQueueCount(), db.getFinalQualifiedLeads().length);
});

test("companies with only customer-support emails are not ready for outreach", () => {
  settingsService.updateSettings({ minAppRelevanceScore: 0 });
  const companyId = Number(db.getRawDb().prepare(`
    INSERT INTO companies (name, normalized_name, app_relevance_score, status)
    VALUES ('Support Only Company', 'support-only-company-test', 0, 'DISCOVERED')
  `).run().lastInsertRowid);
  db.getRawDb().prepare(`
    INSERT INTO contacts (company_id, email, email_type, confidence)
    VALUES (?, 'support@example.com', 'Support / Sales', 'HIGH')
  `).run(companyId);

  assert.equal(db.getFinalQualifiedLeads().some((lead) => lead.id === companyId), false);
  assert.equal(db.getReadyQueueCount(), db.getFinalQualifiedLeads().length);
});

test("merchant lead imports discard customer-support email addresses", () => {
  const lead = merchantIngestion.normalizeLead({
    store_name: "Support Email Store",
    website_url: "https://support-email-store.example",
    contact_email: "support@support-email-store.example",
  }, 1);

  assert.equal(lead.contact_email, "");
});
