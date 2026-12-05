const nodemailer = require("nodemailer");
const config = require("../config");
const db = require("../db/database");
const logger = require("./logger");

const MASKED_SECRET = "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022";

function isMaskedSecret(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    trimmed === MASKED_SECRET ||
    trimmed === "********" ||
    /^\u2022+$/.test(trimmed) ||
    /^(?:\u00e2\u20ac\u00a2)+$/.test(trimmed)
  );
}

class SettingsService {
  constructor() {
    this.cachedSettings = null;
  }

  /**
   * Private values should never be auto-filled from a previous secret unless the
   * user explicitly sets them again. Public/default values are safe to show.
   */
  normalizePrivateField(value, fallback = "") {
    if (value === undefined || value === null) return fallback;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed || trimmed === "" || isMaskedSecret(trimmed)) return fallback;
      return trimmed;
    }
    return value;
  }

  /**
   * Returns default system settings initialized from .env / config.
   *
   * IMPORTANT: User-specific fields (name, email, SMTP credentials, company info,
   * API keys) must NOT be pre-filled with personal data. They remain empty
   * until the user explicitly enters them. The .env file is for the developer
   * running the app locally; production multi-user deployments must seed from
   * each user's authenticated record, not from env vars.
   */
  getDefaults() {
    const readPositiveInt = (rawValue, fallback) => {
      const parsed = Number.parseInt(rawValue, 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    };
    const readNonNegativeInt = (rawValue, fallback) => {
      if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") return fallback;
      const parsed = Number(rawValue);
      return Number.isInteger(parsed) && parsed >= 0 && parsed <= 100 ? parsed : fallback;
    };

    return {
      // 1. Candidate / User Profile — all user-specific, default to empty.
      // Never prefill from a developer's local .env or machine profile.
      candidateName: "",
      candidateRole: "",
      candidateExperience: "",
      candidateEmail: "",
      candidatePhone: "",
      candidateSkills: [],
      resumeFilename: "",
      resumePath: "",

      // 2. SMTP Server Configuration — user-specific, default to empty.
      smtpHost: "",
      smtpPort: readPositiveInt(process.env.SMTP_PORT, 587),
      smtpSecure: process.env.SMTP_SECURE === "true",
      smtpUser: "",
      smtpPass: "",
      emailFrom: "",

      // 3. Lead Discovery & Targeting — global defaults, safe to pre-fill
      shopifyDirectoryUrl: process.env.SHOPIFY_PARTNER_DIRECTORY_URL || "https://www.shopify.com/in/partners/directory/locations/india?minPrice=&maxPrice=&sort=AVERAGE_RATING",
      targetCountry: process.env.TARGET_COUNTRY || "India",
      targetLeads: readPositiveInt(process.env.TARGET_LEADS, 100),
      minAppRelevanceScore: readNonNegativeInt(process.env.MIN_APP_RELEVANCE_SCORE, 70),

      // 4. Employee Size Verification (Optional)
      minEmployeeCount: config.minEmployeeCount !== undefined ? config.minEmployeeCount : null,

      // 5. Safety & Sending Controls — global defaults
      dryRun: config.dryRun !== undefined ? config.dryRun : true,
      sendLimit: readPositiveInt(process.env.SEND_LIMIT, 50),
      emailDelayMs: readPositiveInt(process.env.EMAIL_DELAY_MS, 5000),
      batchSize: readPositiveInt(process.env.BATCH_SIZE, 10),
      batchDelayMs: readPositiveInt(process.env.BATCH_DELAY_MS, 60000),

      // 6. Evolution API WhatsApp Settings — user-specific, default to empty
      evolutionApiUrl: "",
      evolutionApiKey: "",
      evolutionInstanceName: "",
      whatsAppEnabled: config.evolution.enabled !== undefined ? config.evolution.enabled : true,
      whatsAppDryRun: config.evolution.dryRun !== undefined ? config.evolution.dryRun : true,
      whatsAppDelayMs: readPositiveInt(process.env.WHATSAPP_DELAY_MS, 15000),

      // 7. Remote Job Discovery Settings (Additive Only) — global defaults, safe to pre-fill
      // autoApplyDefault MUST default to OFF (human-in-the-loop for every submission)
      remoteJobDiscoveryEnabled: config.remoteJobDiscoveryEnabled !== undefined ? config.remoteJobDiscoveryEnabled : false,
      minRemoteJobRelevanceScore: config.minRemoteJobRelevanceScore !== undefined ? config.minRemoteJobRelevanceScore : 60,
      maxRemoteJobsPerSource: config.maxRemoteJobsPerSource !== undefined ? config.maxRemoteJobsPerSource : 100,
      autoApplyDefault: config.autoApplyDefault !== undefined ? config.autoApplyDefault : false
    };
  }

  /**
   * Retrieves active settings, merging defaults with DB overrides.
   * @param {boolean} maskSecrets - Whether to mask passwords (e.g. for Web UI)
   */
  getSettings(maskSecrets = false) {
    const defaults = this.getDefaults();
    let dbOverrides = {};

    try {
      dbOverrides = db.getAllSettings();
      // Auto-migrate legacy localhost:8080 if user has updated config/env
      if (dbOverrides.evolutionApiUrl === "http://localhost:8080" && defaults.evolutionApiUrl !== "http://localhost:8080") {
        dbOverrides.evolutionApiUrl = defaults.evolutionApiUrl;
        db.saveSetting("evolutionApiUrl", defaults.evolutionApiUrl);
      }
    } catch {
      // Table might not be ready yet
    }

    const merged = {
      ...defaults,
      ...dbOverrides
    };
    const employeeThresholdConfigured =
      dbOverrides.minEmployeeCountConfigured === true ||
      dbOverrides.minEmployeeCountConfigured === "true";
    delete merged.minEmployeeCountConfigured;

    // Legacy migration: previously the system defaulted employee verification to 30.
    // Keep the feature off unless the user explicitly enables it again.
    const rawEmployeeThreshold = process.env.MIN_EMPLOYEE_COUNT !== undefined
      ? process.env.MIN_EMPLOYEE_COUNT
      : process.env.MIN_EMPLOYEES;
    const environmentThreshold = Number.parseInt(String(rawEmployeeThreshold || ""), 10);
    if (
      (merged.minEmployeeCount === 30 || merged.minEmployeeCount === "30") &&
      !employeeThresholdConfigured &&
      (!Number.isFinite(environmentThreshold) || environmentThreshold <= 0)
    ) {
      merged.minEmployeeCount = null;
      try {
        db.saveSetting("minEmployeeCount", "null");
      } catch {
        // DB may not be ready yet; ignore and keep runtime off
      }
    }

    // If evolutionApiKey was stored as empty string in DB, fallback to .env/defaults
    // Do not auto-load private secrets into the global/public defaults. Keep them blank
    // unless the user intentionally saves a secret for the active environment.
    merged.smtpPass = this.normalizePrivateField(merged.smtpPass, "");
    merged.evolutionApiKey = this.normalizePrivateField(merged.evolutionApiKey, "");
    if (!merged.evolutionApiKey && defaults.evolutionApiKey) {
      merged.evolutionApiKey = "";
    }

    // Ensure candidateSkills is an array
    if (typeof merged.candidateSkills === "string") {
      try {
        merged.candidateSkills = JSON.parse(merged.candidateSkills);
      } catch {
        merged.candidateSkills = merged.candidateSkills.split("\n").map((s) => s.trim()).filter(Boolean);
      }
    }

    // Ensure numeric types
    if (merged.smtpPort) merged.smtpPort = parseInt(merged.smtpPort, 10);
    if (merged.targetLeads) merged.targetLeads = parseInt(merged.targetLeads, 10);
    if (merged.minAppRelevanceScore) merged.minAppRelevanceScore = parseInt(merged.minAppRelevanceScore, 10);
    if (merged.sendLimit) merged.sendLimit = parseInt(merged.sendLimit, 10);
    if (merged.emailDelayMs) merged.emailDelayMs = parseInt(merged.emailDelayMs, 10);
    if (merged.batchSize) merged.batchSize = parseInt(merged.batchSize, 10);
    if (merged.batchDelayMs) merged.batchDelayMs = parseInt(merged.batchDelayMs, 10);

    // Normalize minEmployeeCount (null / 0 / false means disabled)
    if (merged.minEmployeeCount !== null && merged.minEmployeeCount !== undefined) {
      if (
        String(merged.minEmployeeCount).trim() === "" ||
        String(merged.minEmployeeCount).toLowerCase() === "false" ||
        merged.minEmployeeCount === 0 ||
        merged.minEmployeeCount === "0"
      ) {
        merged.minEmployeeCount = null;
      } else {
        merged.minEmployeeCount = parseInt(merged.minEmployeeCount, 10);
      }
    }

    // Ensure WhatsApp numeric fields
    if (merged.whatsAppDelayMs) merged.whatsAppDelayMs = parseInt(merged.whatsAppDelayMs, 10);

    // Sync to in-memory config object
    this.syncConfig(merged);

    if (maskSecrets) {
      return {
        ...merged,
        smtpPass: merged.smtpPass ? MASKED_SECRET : "",
        evolutionApiKey: merged.evolutionApiKey ? MASKED_SECRET : ""
      };
    }

    return merged;
  }

  /**
   * Updates settings and saves them to DB.
   * If smtpPass or evolutionApiKey is masked or empty, preserves existing.
   */
  updateSettings(newSettings = {}) {
    const current = this.getSettings(false);
    const updated = { ...current, ...newSettings };

    // Prevent blank / masked secrets from wiping previously saved credentials.
    // Public defaults remain visible; private keys stay blank until a user explicitly stores them.
    if (isMaskedSecret(newSettings.smtpPass) || newSettings.smtpPass === undefined) {
      updated.smtpPass = current.smtpPass;
    } else if (newSettings.smtpPass === "") {
      updated.smtpPass = current.smtpPass;
    }
    if (isMaskedSecret(newSettings.evolutionApiKey) || newSettings.evolutionApiKey === undefined) {
      updated.evolutionApiKey = current.evolutionApiKey;
    } else if (newSettings.evolutionApiKey === "") {
      updated.evolutionApiKey = current.evolutionApiKey;
    }

    // Format candidateSkills array
    if (Array.isArray(updated.candidateSkills)) {
      updated.candidateSkills = updated.candidateSkills.filter((s) => typeof s === "string" && s.trim().length > 0);
    } else if (typeof updated.candidateSkills === "string") {
      updated.candidateSkills = updated.candidateSkills.split("\n").map((s) => s.trim()).filter(Boolean);
    }

    // Format numeric and boolean fields
    if (updated.smtpPort) updated.smtpPort = parseInt(updated.smtpPort, 10);
    if (updated.smtpSecure !== undefined) updated.smtpSecure = Boolean(updated.smtpSecure);
    if (updated.dryRun !== undefined) updated.dryRun = Boolean(updated.dryRun);
    if (updated.targetLeads) updated.targetLeads = parseInt(updated.targetLeads, 10);
    if (updated.minAppRelevanceScore !== undefined) {
      const minAppRelevanceScore = Number(updated.minAppRelevanceScore);
      if (!Number.isInteger(minAppRelevanceScore) || minAppRelevanceScore < 0 || minAppRelevanceScore > 100) {
        throw new Error("Minimum app relevance score must be between 0 and 100");
      }
      updated.minAppRelevanceScore = minAppRelevanceScore;
    }

    if (updated.whatsAppEnabled !== undefined) updated.whatsAppEnabled = Boolean(updated.whatsAppEnabled);
    if (updated.whatsAppDryRun !== undefined) updated.whatsAppDryRun = Boolean(updated.whatsAppDryRun);
    if (updated.whatsAppDelayMs) updated.whatsAppDelayMs = parseInt(updated.whatsAppDelayMs, 10);

    // Remote Job Discovery Settings (additive)
    if (updated.remoteJobDiscoveryEnabled !== undefined) updated.remoteJobDiscoveryEnabled = Boolean(updated.remoteJobDiscoveryEnabled);
    if (updated.autoApplyDefault !== undefined) updated.autoApplyDefault = Boolean(updated.autoApplyDefault);
    if (updated.minRemoteJobRelevanceScore !== undefined) updated.minRemoteJobRelevanceScore = parseInt(updated.minRemoteJobRelevanceScore, 10);
    if (updated.maxRemoteJobsPerSource !== undefined) updated.maxRemoteJobsPerSource = parseInt(updated.maxRemoteJobsPerSource, 10);

    if (updated.minEmployeeCount === 0 || String(updated.minEmployeeCount).toLowerCase() === "false" || updated.minEmployeeCount === "" || updated.minEmployeeCount === null) {
      updated.minEmployeeCount = null;
    } else if (updated.minEmployeeCount) {
      updated.minEmployeeCount = parseInt(updated.minEmployeeCount, 10);
    }

    // Save to DB
    db.saveAllSettings(updated);
    if (Object.prototype.hasOwnProperty.call(newSettings, "minEmployeeCount")) {
      db.saveSetting("minEmployeeCountConfigured", true);
    }

    // Sync in-memory config
    this.syncConfig(updated);

    logger.success("Dynamic settings successfully updated.");
    return this.getSettings(true);
  }

  /**
   * Updates global in-memory config dynamically
   */
  syncConfig(settings) {
    config.smtp.host = settings.smtpHost;
    config.smtp.port = settings.smtpPort;
    config.smtp.secure = settings.smtpSecure;
    config.smtp.user = settings.smtpUser;
    config.smtp.pass = settings.smtpPass;
    config.smtp.from = settings.emailFrom;

    config.shopifyDirectoryUrl = settings.shopifyDirectoryUrl;
    config.targetCountry = settings.targetCountry;
    config.targetLeads = settings.targetLeads;
    config.minAppRelevanceScore = settings.minAppRelevanceScore;
    config.minEmployeeCount = settings.minEmployeeCount;

    config.dryRun = settings.dryRun;
    config.sendLimit = settings.sendLimit;
    config.emailDelayMs = settings.emailDelayMs;
    config.batchSize = settings.batchSize;
    config.batchDelayMs = settings.batchDelayMs;

    if (!config.evolution) config.evolution = {};
    config.evolution.apiUrl = (settings.evolutionApiUrl || config.evolution.apiUrl || "").replace(/\/+$/, "");
    config.evolution.apiKey = settings.evolutionApiKey || "";
    config.evolution.instanceName = settings.evolutionInstanceName || "job-search";
    config.evolution.enabled = settings.whatsAppEnabled !== undefined ? settings.whatsAppEnabled : true;
    config.evolution.dryRun = settings.whatsAppDryRun !== undefined ? settings.whatsAppDryRun : true;
    config.evolution.delayMs = settings.whatsAppDelayMs || 15000;

    config.resumePath = settings.resumePath || config.resumeFallbackPath;
  }

  /**
   * Categorize SMTP errors so the UI can show the right message.
   * Returns: { code, message, stage }
   * - NETWORK_TIMEOUT: TCP / DNS / firewall block (NOT an auth failure)
   * - SMTP_AUTH_FAILED: EAUTH / 535
   * - SMTP_REJECTED: 5xx
   * - SMTP_READY: 250
   */
  categorizeSmtpError(err) {
    const code = err && err.code ? String(err.code).toUpperCase() : "";
    const msg = (err && err.message) ? String(err.message) : "";
    const responseCode = err && err.responseCode ? parseInt(err.responseCode, 10) : 0;
    const lower = msg.toLowerCase();

    // Network / connectivity / DNS failures (NOT auth)
    const networkCodes = ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND", "EDNS", "ENETUNREACH", "EHOSTUNREACH", "EHOSTNOTFOUND", "EPIPE", "ESOCKETTIMEDOUT", "GREETINGTIMEOUT"];
    const networkHints = ["timeout", "timed out", "connection timeout", "enotfound", "getaddrinfo", "econnrefused", "econnreset", "ehostunreach", "enetunreach", "network is unreachable", "connect timeout"];
    if (networkCodes.includes(code) || networkHints.some((h) => lower.includes(h))) {
      return {
        code: "NETWORK_TIMEOUT",
        stage: "connection",
        message: `SMTP connection to ${err && err.host ? err.host : "smtp server"}:${err && err.port ? err.port : 587} failed (${code || "TIMEOUT"}). The server may be blocking outbound SMTP traffic. Try port 465 (SSL) or check network/firewall.`
      };
    }

    // Authentication failure
    if (code === "EAUTH" || responseCode === 535 || (lower.includes("auth") && lower.includes("fail")) || lower.includes("invalid credentials") || lower.includes("username and password not accepted")) {
      return {
        code: "SMTP_AUTH_FAILED",
        stage: "auth",
        message: `SMTP authentication failed for user. Check Gmail App Password and ensure 2-Step Verification is enabled.`
      };
    }

    // TLS / SSL
    if (code === "ETLS" || code === "ESSL" || lower.includes("tls") || lower.includes("ssl") || lower.includes("unsupported protocol") || lower.includes("handshake")) {
      return {
        code: "TLS_ERROR",
        stage: "tls",
        message: `SMTP TLS/SSL handshake failed. Check port (587=STARTTLS, 465=SSL) and secure flag.`
      };
    }

    // SMTP 4xx rejection
    if (responseCode >= 400 && responseCode < 500) {
      return {
        code: "SMTP_REJECTED",
        stage: "smtp",
        message: `SMTP server rejected the request (${responseCode}). ${msg || ""}`.trim()
      };
    }

    // SMTP 5xx server error
    if (responseCode >= 500) {
      return {
        code: "SMTP_SERVER_ERROR",
        stage: "smtp",
        message: `SMTP server error (${responseCode}). ${msg || ""}`.trim()
      };
    }

    return {
      code: code || "SMTP_ERROR",
      stage: "unknown",
      message: msg || "Unknown SMTP failure"
    };
  }

  /**
   * Tests SMTP Connection live with nodemailer.verify()
   * Must match the production transporter in emailSender.js exactly so
   * "SMTP test" reflects what the actual send path will do.
   */
  async testSmtpConnection(customSmtp = {}) {
    const current = this.getSettings(false);
    const host = customSmtp.smtpHost || current.smtpHost;
    const port = parseInt(customSmtp.smtpPort || current.smtpPort, 10);
    const secure = customSmtp.smtpSecure !== undefined ? Boolean(customSmtp.smtpSecure) : current.smtpSecure;
    const user = customSmtp.smtpUser || current.smtpUser;
    let pass = customSmtp.smtpPass;

    if (!pass || isMaskedSecret(pass)) {
      pass = current.smtpPass;
    }

    if (!host || !user || !pass) {
      return {
        success: false,
        error: "Missing required SMTP credentials (Host, Username, or App Password).",
        code: "MISSING_CREDENTIALS",
        stage: "config"
      };
    }

    try {
      const transporter = nodemailer.createTransport({
        host,
        port,
        secure,
        auth: {
          user,
          pass
        },
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 20000,
        tls: {
          rejectUnauthorized: false
        }
      });

      await transporter.verify();

      return {
        success: true,
        message: `Successfully connected and authenticated with ${host}:${port} as ${user}`,
        code: "SMTP_READY",
        stage: "ok"
      };
    } catch (err) {
      const category = this.categorizeSmtpError(err);
      logger.warn(`[SMTP Test] ${category.code} (${category.stage}) host=${host} port=${port} err=${category.message}`);
      return {
        success: false,
        error: category.message,
        code: category.code,
        stage: category.stage,
        host,
        port,
        upstreamCode: err && err.code ? err.code : null,
        upstreamResponse: err && err.responseCode ? err.responseCode : null
      };
    }
  }

  /**
   * Tests Evolution API Connection live
   */
  async testEvolutionConnection(customEvolution = {}) {
    const current = this.getSettings(false);
    const apiUrl = (customEvolution.evolutionApiUrl || current.evolutionApiUrl || config.evolution.apiUrl || "").replace(/\/+$/, "");
    let apiKey = customEvolution.evolutionApiKey !== undefined ? customEvolution.evolutionApiKey : current.evolutionApiKey;
    if (isMaskedSecret(apiKey)) {
      apiKey = current.evolutionApiKey;
    }
    const instanceName = customEvolution.evolutionInstanceName || current.evolutionInstanceName || "job-search";

    const evolutionClient = require("./evolutionGoClient");
    return await evolutionClient.testConnection(apiUrl, apiKey, instanceName);
  }
}

module.exports = new SettingsService();
