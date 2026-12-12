const AuditLog = require("../models/auditLogModel");

/**
 * Extract and sanitize client IP address from Express request.
 * Uses req.ip (respecting Express trust proxy) and strips IPv6-mapped IPv4 prefix.
 * @param {object} req Express request
 * @returns {string|null}
 */
const extractSanitizedIp = (req) => {
  if (!req) return null;
  let rawIp = req.ip || req.socket?.remoteAddress || null;
  if (!rawIp || typeof rawIp !== "string") return null;

  // Strip IPv6-mapped IPv4 prefix and any unexpected characters
  rawIp = rawIp.replace(/^::ffff:/i, "").trim();
  if (!/^[0-9a-fA-F.:]+$/.test(rawIp)) {
    return null;
  }
  return rawIp.slice(0, 45);
};

/**
 * Record an audit log entry safely
 * @param {object} params
 * @param {string|null} params.actorId User ID performing action
 * @param {string} params.action Predefined action enum
 * @param {string} params.entityType e.g. 'INCIDENT', 'REPORT', 'USER'
 * @param {string|null} params.entityId ID of target entity
 * @param {object} params.metadata Non-sensitive metadata details
 * @param {object} [params.req] Optional Express request to extract IP & user agent
 */
const recordAuditLog = async ({
  actorId = null,
  action,
  entityType,
  entityId = null,
  metadata = {},
  req = null
}) => {
  try {
    const ipAddress = extractSanitizedIp(req);
    const rawUa = req?.headers?.["user-agent"];
    const userAgent = typeof rawUa === "string" ? rawUa.slice(0, 256) : null;

    // Sanitize metadata to prevent logging sensitive keys
    const sanitizedMetadata = { ...metadata };
    delete sanitizedMetadata.password;
    delete sanitizedMetadata.passwordHash;
    delete sanitizedMetadata.token;
    delete sanitizedMetadata.refreshToken;
    delete sanitizedMetadata.accessToken;

    await AuditLog.create({
      actorId,
      action,
      entityType,
      entityId,
      metadata: sanitizedMetadata,
      ipAddress,
      userAgent
    });
  } catch (error) {
    console.error(`[Audit Log Error] Failed to write audit record: ${error.message}`);
  }
};

global.recordAuditLog = recordAuditLog;

module.exports = {
  recordAuditLog,
  extractSanitizedIp
};
