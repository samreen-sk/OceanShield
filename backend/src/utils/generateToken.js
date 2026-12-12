const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const env = require("../config/env");

/**
 * Hash a raw refresh token using SHA-256 before storing in MongoDB
 * @param {string} token Raw JWT refresh token
 * @returns {string} Hex digest
 */
const hashToken = (token) => {
  return crypto.createHash("sha256").update(token).digest("hex");
};

/**
 * Parse duration string like '7d', '1h', '15m' into milliseconds
 * @param {string} durationStr
 * @returns {number} Milliseconds
 */
const parseDurationMs = (durationStr = "7d") => {
  const match = /^(\d+)([smhd])$/.exec(String(durationStr).trim());
  if (!match) return 7 * 24 * 60 * 60 * 1000;
  const value = parseInt(match[1], 10);
  const unit = match[2];
  const multipliers = {
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000
  };
  return value * (multipliers[unit] || multipliers.d);
};

/**
 * Generate Access Token (short-lived)
 * @param {string} userId User ID
 * @param {string} role User role ('CITIZEN' | 'ADMIN')
 * @returns {string} JWT Token
 */
const generateAccessToken = (userId, role) => {
  return jwt.sign(
    {
      userId,
      role
    },
    env.JWT_SECRET,
    {
      expiresIn: env.JWT_EXPIRES_IN
    }
  );
};

/**
 * Generate Refresh Token with unique jti and token familyId for rotation & reuse detection
 * @param {string} userId User ID
 * @param {string} [familyId] Existing token family ID (when rotating)
 * @returns {{ token: string, familyId: string, expiresAt: Date }}
 */
const generateRefreshToken = (userId, familyId = null) => {
  const resolvedFamilyId = familyId || crypto.randomBytes(16).toString("hex");
  const jti = crypto.randomBytes(16).toString("hex");
  const expiresAt = new Date(Date.now() + parseDurationMs(env.JWT_REFRESH_EXPIRES_IN));

  const token = jwt.sign(
    {
      userId,
      familyId: resolvedFamilyId,
      jti
    },
    env.JWT_REFRESH_SECRET,
    {
      expiresIn: env.JWT_REFRESH_EXPIRES_IN
    }
  );

  return {
    token,
    familyId: resolvedFamilyId,
    expiresAt
  };
};

/**
 * Verify Refresh Token
 * @param {string} token Refresh token
 * @returns {object} Decoded payload
 */
const verifyRefreshToken = (token) => {
  return jwt.verify(token, env.JWT_REFRESH_SECRET);
};

module.exports = {
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
  hashToken
};
