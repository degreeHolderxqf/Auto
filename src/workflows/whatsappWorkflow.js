const db = require("../db/database");
const evolutionGoClient = require("../services/evolutionGoClient");
const whatsappGenerator = require("../services/whatsappGenerator");
const emailTemplates = require("../services/emailTemplates");
const settingsService = require("../services/settingsService");
const logger = require("../services/logger");
const config = require("../config");
const resumeStorage = require("../services/resumeStorage");
const path = require("node:path");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const BLOCKED_SEND_STATUSES = new Set(["SENT", "SENDING", "UNKNOWN"]);
const PROVIDER_UNAVAILABLE_CODES = new Set([
  "EVOLUTION_TIMEOUT",
  "EVOLUTION_OFFLINE",
  "EVOLUTION_API_SERVER_ERROR",
  "EVOLUTION_SERVICE_SUSPENDED"
]);

function isAmbiguousProviderFailure(result) {
  if (result?.phase === "health_check") return false;
  if (result?.status === 0 || result?.status >= 500) return true;
  return ["EVOLUTION_TIMEOUT", "EVOLUTION_OFFLINE"].includes(result?.errorCode);
}

function isProviderUnavailable(result) {
  return result?.phase === "health_check"
    && PROVIDER_UNAVAILABLE_CODES.has(result.errorCode);
}

const whatsappWorkflow = {
  /**
   * Sends one WhatsApp message after checking opt-outs and reserving the
   * recipient atomically. Uncertain provider outcomes remain blocked so a
   * retry cannot create a duplicate.
   */
  async sendSingleMessage(companyId, customPhone = null, customMessage = null, options = {}) {
    const company = db.getCompanyById(parseInt(companyId, 10));
    if (!company) {
      return { success: false, error: "Company not found" };
    }

    const contacts = db.getContactsByCompanyId(company.id);
    const contact = contacts[0] || null;
    const targetPhone = customPhone || contact?.normalized_phone || contact?.phone || company.normalized_phone || company.phone;

    if (!targetPhone) {
      return { success: false, skipped: true, error: "No valid phone number is available" };
    }

    if (db.isWhatsAppOptedOut(targetPhone)) {
      return { success: false, skipped: true, error: "This number has opted out of WhatsApp messaging." };
    }

    const existing = db.getWhatsAppSendBlock(company.id, targetPhone);
    if (existing) {
      const unknown = existing.status === "UNKNOWN" || existing.status === "SENDING";
      return {
        success: false,
        skipped: !unknown,
        unknown,
        inProgress: existing.status === "SENDING",
        error: unknown
          ? "A previous send is still in progress or its delivery status is unknown. Check WhatsApp history before retrying."
          : "This company or phone number has already been contacted on WhatsApp."
      };
    }

    const templateId = options.templateId || await emailTemplates.getActiveTemplateId();
    const generated = whatsappGenerator.generateMessage(company, contact, templateId);
    const messageText = customMessage || generated.text;
    const settings = settingsService.getSettings(false);
    const includeResume = typeof options.includeResume === "boolean"
      ? options.includeResume
      : generated.includeResume;
    const dryRun = settings.whatsAppDryRun !== undefined
      ? Boolean(settings.whatsAppDryRun)
      : Boolean(config.evolution.dryRun);
    const delayMs = Number(settings.whatsAppDelayMs || config.evolution.delayMs || 15000);

    if (settings.whatsAppEnabled === false) {
      return { success: false, error: "WhatsApp sending is disabled in Settings." };
    }

    let resumeBuffer = null;
    let resumeFilename = null;
    if (includeResume) {
      const resumeReference = settings.resumePath || config.resumeFallbackPath || config.resumePath;
      try {
        resumeBuffer = await resumeStorage.readResume(resumeReference);
      } catch (error) {
        logger.error("Unable to load resume for WhatsApp outreach", error);
        return {
          success: false,
          error: `Resume could not be loaded. ${error.message || "Please upload the resume again before sending WhatsApp outreach."}`
        };
      }
      if (!resumeBuffer) {
        return { success: false, error: "Resume not found. Please select/upload a valid resume before sending WhatsApp outreach." };
      }
      resumeFilename = settings.resumeFilename || path.basename(resumeReference);
    }

    let reservation = null;
    if (!dryRun) {
      reservation = db.reserveWhatsAppMessage({
        company_id: company.id,
        contact_id: contact?.id || null,
        phone: targetPhone,
        message: messageText
      }, delayMs);

      if (!reservation.ok) {
        if (reservation.reason === "RATE_LIMITED") {
          return {
            success: false,
            rateLimited: true,
            retryAfterMs: reservation.retryAfterMs,
            error: "WhatsApp send cooldown is active."
          };
        }
        if (reservation.reason === "OPTED_OUT") {
          return { success: false, skipped: true, error: "This number has opted out of WhatsApp messaging." };
        }
        const unknown = BLOCKED_SEND_STATUSES.has(reservation.reason)
          && reservation.reason !== "SENT";
        return {
          success: false,
          skipped: !unknown,
          unknown,
          inProgress: reservation.reason === "SENDING",
          error: unknown
            ? "A previous send is still in progress or its delivery status is unknown. Check WhatsApp history before retrying."
            : "This company or phone number has already been contacted on WhatsApp."
        };
      }
    }

    let result;
    try {
      result = await evolutionGoClient.sendTextMessage(targetPhone, messageText);
    } catch (error) {
      if (reservation?.logId) {
        db.updateWhatsAppMessageLog(reservation.logId, {
          status: "UNKNOWN",
          error: "The provider request ended before delivery could be confirmed."
        });
      }
      return {
        success: false,
        unknown: !dryRun,
        attempted: !dryRun,
        error: "The provider request ended before delivery could be confirmed."
      };
    }

    if (!result?.ok) {
      const unknown = !dryRun && isAmbiguousProviderFailure(result);
      const status = unknown ? "UNKNOWN" : "FAILED";
      const error = result?.error || "Failed to deliver message via Evolution API";
      if (reservation?.logId) {
        db.updateWhatsAppMessageLog(reservation.logId, {
          status,
          error
        });
      } else {
        db.logWhatsAppMessage({
          company_id: company.id,
          contact_id: contact?.id || null,
          phone: targetPhone,
          message: messageText,
          status,
          message_id: null,
          error
        });
      }

      return {
        success: false,
        unknown,
        attempted: !dryRun && result?.phase !== "health_check",
        providerUnavailable: isProviderUnavailable(result),
        stopBatch: result?.phase === "health_check",
        errorCode: result?.errorCode || null,
        error
      };
    }

    const status = result.dryRun ? "DRY_RUN_SENT" : "SENT";
    const logId = reservation?.logId || db.logWhatsAppMessage({
      company_id: company.id,
      contact_id: contact?.id || null,
      phone: targetPhone,
      message: messageText,
      status,
      message_id: result.messageId || null,
      error: null
    });
    if (reservation?.logId) {
      db.updateWhatsAppMessageLog(logId, {
        status,
        messageId: result.messageId || null,
        error: null
      });
    }

    let resumeResult = null;
    if (includeResume && !result.dryRun) {
      try {
        resumeResult = await evolutionGoClient.sendDocumentMessage(targetPhone, resumeBuffer, resumeFilename);
      } catch (error) {
        resumeResult = { ok: false, error: error.message || "Unexpected resume delivery error" };
      }
      if (!resumeResult?.ok) {
        const attachmentError = `WhatsApp text sent, but resume attachment failed: ${resumeResult?.error || "Unknown provider error"}`;
        logger.warn("WhatsApp text was sent but its resume attachment failed.");
        if (reservation?.logId) {
          db.updateWhatsAppMessageLog(logId, {
            status: "SENT",
            messageId: result.messageId || null,
            error: attachmentError
          });
        }
        return {
          success: false,
          partial: true,
          attempted: true,
          textMessageId: result.messageId,
          error: attachmentError
        };
      }
    }

    return {
      success: true,
      dryRun: Boolean(result.dryRun),
      attempted: !result.dryRun,
      messageId: result.messageId,
      resumeMessageId: resumeResult?.messageId || null,
      resumeFilename,
      logId,
      message: result.message || (result.dryRun ? "Message simulated; nothing was sent to WhatsApp." : "Message sent successfully")
    };
  },

  /**
   * Sequentially sends WhatsApp messages. Dashboard callers submit one
   * recipient per HTTP request so long batches cannot outlive the request.
   */
  async sendBatch(companyIds = [], onProgress = null, options = {}) {
    const settings = settingsService.getSettings(false);
    const delayMs = Number(settings.whatsAppDelayMs || config.evolution.delayMs || 15000);
    const dryRun = settings.whatsAppDryRun !== undefined
      ? Boolean(settings.whatsAppDryRun)
      : Boolean(config.evolution.dryRun);
    const ids = [...new Set(companyIds.map((id) => Number(id)))];
    const templateId = options.templateId || await emailTemplates.getActiveTemplateId();
    const template = whatsappGenerator.getTemplateDetails(templateId);
    if (!template) throw new Error("Unknown outreach template target.");

    const results = {
      total: ids.length,
      sent: 0,
      simulated: 0,
      failed: 0,
      skipped: 0,
      unknown: 0,
      notAttempted: 0,
      dryRun,
      delayMs,
      templateId,
      templateTarget: template.target,
      rateLimited: false,
      retryAfterMs: 0,
      providerUnavailable: false,
      stopBatch: false,
      details: []
    };

    logger.info(`Starting WhatsApp batch send for ${ids.length} lead(s).`);
    const wait = typeof options.sleep === "function" ? options.sleep : sleep;

    for (let i = 0; i < ids.length; i++) {
      const companyId = ids[i];
      let sendRes;
      try {
        sendRes = await this.sendSingleMessage(companyId, null, null, { templateId });
      } catch (error) {
        sendRes = { success: false, error: error.message || "Unexpected WhatsApp send error" };
      }

      if (sendRes.rateLimited) {
        if (ids.length > 1 && sendRes.retryAfterMs > 0) {
          await wait(sendRes.retryAfterMs);
          i--;
          continue;
        }
        results.rateLimited = true;
        results.retryAfterMs = sendRes.retryAfterMs || 0;
        results.notAttempted = ids.length - i;
        results.details.push({ companyId, success: false, rateLimited: true });
        break;
      }

      if (sendRes.success) {
        if (sendRes.dryRun) results.simulated++;
        else results.sent++;
        results.details.push({ companyId, success: true, dryRun: Boolean(sendRes.dryRun) });
      } else if (sendRes.unknown || sendRes.inProgress) {
        results.unknown++;
        results.details.push({ companyId, success: false, unknown: true, error: sendRes.error });
      } else if (sendRes.skipped) {
        results.skipped++;
        results.details.push({ companyId, success: false, skipped: true, error: sendRes.error });
      } else {
        results.failed++;
        results.details.push({ companyId, success: false, error: sendRes.error });
      }

      results.providerUnavailable = results.providerUnavailable || Boolean(sendRes.providerUnavailable);
      results.stopBatch = results.stopBatch || Boolean(sendRes.stopBatch);
      if (onProgress) {
        onProgress({ current: i + 1, total: ids.length, result: sendRes });
      }

      if (sendRes.stopBatch || sendRes.providerUnavailable) {
        results.notAttempted += ids.length - i - 1;
        break;
      }

      if (i < ids.length - 1 && sendRes.attempted && !sendRes.dryRun) {
        await wait(delayMs);
      }
    }

    logger.info(`WhatsApp batch complete: ${results.sent} sent, ${results.simulated} simulated, ${results.failed} failed, ${results.skipped} skipped, ${results.unknown} uncertain.`);
    return results;
  }
};

module.exports = whatsappWorkflow;
