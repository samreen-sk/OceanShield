const mongoose = require("mongoose");
const asyncHandler = require("../utils/asyncHandler");
const { successResponse } = require("../utils/apiResponse");
const { checkAiHealth } = require("../services/aiService");
const { ensureGeospatialIndexes } = require("../config/db");

/**
 * Basic Liveness & Dependency Health Probe
 * GET /health
 */
const getHealthStatus = asyncHandler(async (req, res) => {
  const dbStateMap = {
    0: "disconnected",
    1: "connected",
    2: "connecting",
    3: "disconnecting"
  };

  const dbState = mongoose.connection.readyState;
  const isDbHealthy = dbState === 1;
  const aiHealth = await checkAiHealth();

  const healthData = {
    status: isDbHealthy ? (aiHealth.reachable ? "healthy" : "degraded_ai") : "degraded",
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    database: {
      status: dbStateMap[dbState] || "unknown",
      readyState: dbState
    },
    aiService: aiHealth,
    system: {
      memoryUsageMB: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      nodeVersion: process.version
    }
  };

  const statusCode = isDbHealthy ? 200 : 503;
  return successResponse(res, "OceanShield Service Status", healthData, statusCode);
});

/**
 * Readiness probe for container orchestrators / load balancers
 * Verifies MongoDB connection and geospatial indexes.
 * GET /ready
 */
const getReadinessStatus = asyncHandler(async (req, res) => {
  const isDbReady = mongoose.connection.readyState === 1;

  if (!isDbReady) {
    return res.status(503).json({
      success: false,
      status: "not_ready",
      message: "Database connection is not ready"
    });
  }

  const indexesReady = await ensureGeospatialIndexes();
  if (!indexesReady) {
    return res.status(503).json({
      success: false,
      status: "not_ready",
      message: "Required geospatial database indexes are not ready"
    });
  }

  const aiHealth = await checkAiHealth();

  return successResponse(res, "Service is ready to accept traffic", {
    status: "ready",
    database: "connected",
    geospatialIndexes: "verified",
    aiService: aiHealth,
    timestamp: new Date().toISOString()
  });
});

module.exports = {
  getHealthStatus,
  getReadinessStatus
};
