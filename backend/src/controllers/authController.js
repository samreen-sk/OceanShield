const User = require("../models/userModel");
const asyncHandler = require("../utils/asyncHandler");
const { successResponse, errorResponse } = require("../utils/apiResponse");
const {
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
  hashToken
} = require("../utils/generateToken");
const { ROLES, AUDIT_ACTIONS } = require("../config/constants");

const MAX_ACTIVE_REFRESH_TOKENS = 5;

/**
 * Persist a newly issued refresh token hash on the user document (pruning expired & excess entries)
 */
const storeRefreshToken = async (user, rawToken, familyId, expiresAt) => {
  const now = new Date();
  const activeTokens = (user.refreshTokens || []).filter((t) => t.expiresAt > now);
  activeTokens.push({
    tokenHash: hashToken(rawToken),
    familyId,
    expiresAt,
    createdAt: now
  });

  // Cap stored refresh tokens per user to prevent unbounded growth
  user.refreshTokens = activeTokens.slice(-MAX_ACTIVE_REFRESH_TOKENS);
  await user.save();
};

/**
 * Register a new Citizen user
 * POST /api/v1/auth/register
 */
const register = asyncHandler(async (req, res) => {
  const { name, email, password } = req.body;

  const existingUser = await User.findOne({ email: email.toLowerCase() });
  if (existingUser) {
    return errorResponse(res, "An account with this email address already exists", 409);
  }

  // Create new user (Citizen role is enforced; role cannot be injected via registration)
  const user = await User.create({
    name: name.trim(),
    email: email.toLowerCase().trim(),
    passwordHash: password,
    role: ROLES.CITIZEN
  });

  const accessToken = generateAccessToken(user._id, user.role);
  const refresh = generateRefreshToken(user._id);
  await storeRefreshToken(user, refresh.token, refresh.familyId, refresh.expiresAt);

  if (global.recordAuditLog) {
    global.recordAuditLog({
      actorId: user._id,
      action: AUDIT_ACTIONS.USER_REGISTERED,
      entityType: "USER",
      entityId: user._id,
      metadata: { role: user.role },
      req
    });
  }

  return successResponse(
    res,
    "Citizen registered successfully",
    {
      user: user.toPublicJSON(),
      tokens: {
        accessToken,
        refreshToken: refresh.token
      }
    },
    201
  );
});

/**
 * Log in an existing user
 * POST /api/v1/auth/login
 */
const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  const user = await User.findOne({ email: email.toLowerCase().trim() }).select(
    "+passwordHash +refreshTokens"
  );

  if (!user) {
    return errorResponse(res, "Invalid email or password", 401);
  }

  const isMatch = await user.matchPassword(password);
  if (!isMatch) {
    return errorResponse(res, "Invalid email or password", 401);
  }

  const accessToken = generateAccessToken(user._id, user.role);
  const refresh = generateRefreshToken(user._id);
  await storeRefreshToken(user, refresh.token, refresh.familyId, refresh.expiresAt);

  if (global.recordAuditLog) {
    global.recordAuditLog({
      actorId: user._id,
      action: AUDIT_ACTIONS.USER_LOGGED_IN,
      entityType: "USER",
      entityId: user._id,
      metadata: { role: user.role },
      req
    });
  }

  return successResponse(
    res,
    "Login successful",
    {
      user: user.toPublicJSON(),
      tokens: {
        accessToken,
        refreshToken: refresh.token
      }
    },
    200
  );
});

/**
 * Get current authenticated user profile
 * GET /api/v1/auth/me
 */
const getMe = asyncHandler(async (req, res) => {
  return successResponse(res, "User profile retrieved successfully", {
    user: req.user.toPublicJSON()
  });
});

/**
 * Refresh access token with rotation and reuse detection
 * POST /api/v1/auth/refresh
 */
const refreshToken = asyncHandler(async (req, res) => {
  const { refreshToken: token } = req.body;

  if (!token || typeof token !== "string") {
    return errorResponse(res, "Refresh token is required", 400);
  }

  let decoded;
  try {
    decoded = verifyRefreshToken(token);
  } catch (error) {
    return errorResponse(res, "Refresh token is invalid or has expired", 401);
  }

  const user = await User.findById(decoded.userId).select("+refreshTokens");
  if (!user) {
    return errorResponse(res, "User no longer exists", 401);
  }

  const incomingHash = hashToken(token);
  const now = new Date();
  const storedIndex = (user.refreshTokens || []).findIndex(
    (entry) => entry.tokenHash === incomingHash && entry.expiresAt > now
  );

  // Reuse detection: Valid signed refresh token that is no longer in the active store
  // indicates either an already-rotated token was replayed or it was revoked on logout.
  if (storedIndex === -1) {
    if (decoded.familyId) {
      user.refreshTokens = (user.refreshTokens || []).filter(
        (entry) => entry.familyId !== decoded.familyId
      );
    } else {
      user.refreshTokens = [];
    }
    await user.save();

    if (global.recordAuditLog) {
      global.recordAuditLog({
        actorId: user._id,
        action: AUDIT_ACTIONS.TOKEN_REUSE_DETECTED,
        entityType: "USER",
        entityId: user._id,
        metadata: { familyId: decoded.familyId || null },
        req
      });
    }

    return errorResponse(
      res,
      "Refresh token reuse or revocation detected. Session invalidated; please log in again.",
      401
    );
  }

  const tokenFamilyId = user.refreshTokens[storedIndex].familyId;

  // Rotate: remove the used token and issue a fresh token in the same family
  user.refreshTokens.splice(storedIndex, 1);

  const newAccessToken = generateAccessToken(user._id, user.role);
  const rotatedRefresh = generateRefreshToken(user._id, tokenFamilyId);
  await storeRefreshToken(user, rotatedRefresh.token, rotatedRefresh.familyId, rotatedRefresh.expiresAt);

  if (global.recordAuditLog) {
    global.recordAuditLog({
      actorId: user._id,
      action: AUDIT_ACTIONS.TOKEN_REFRESHED,
      entityType: "USER",
      entityId: user._id,
      metadata: { familyId: tokenFamilyId },
      req
    });
  }

  return successResponse(res, "Token refreshed successfully", {
    tokens: {
      accessToken: newAccessToken,
      refreshToken: rotatedRefresh.token
    }
  });
});

/**
 * Logout user and revoke refresh token(s)
 * POST /api/v1/auth/logout
 */
const logout = asyncHandler(async (req, res) => {
  const { refreshToken: token, allSessions } = req.body || {};
  const user = await User.findById(req.user._id).select("+refreshTokens");

  if (user) {
    if (token && typeof token === "string" && !allSessions) {
      const targetHash = hashToken(token);
      const matched = (user.refreshTokens || []).find((entry) => entry.tokenHash === targetHash);
      if (matched) {
        // Revoke the entire token family for that session
        user.refreshTokens = user.refreshTokens.filter(
          (entry) => entry.familyId !== matched.familyId
        );
      } else {
        user.refreshTokens = user.refreshTokens.filter(
          (entry) => entry.tokenHash !== targetHash
        );
      }
    } else {
      // Revoke all active refresh tokens for this user
      user.refreshTokens = [];
    }
    await user.save();
  }

  if (global.recordAuditLog) {
    global.recordAuditLog({
      actorId: req.user._id,
      action: AUDIT_ACTIONS.USER_LOGGED_OUT,
      entityType: "USER",
      entityId: req.user._id,
      metadata: { allSessions: Boolean(allSessions || !token) },
      req
    });
  }

  return successResponse(res, "User logged out and refresh token revoked successfully");
});

module.exports = {
  register,
  login,
  getMe,
  refreshToken,
  logout
};
