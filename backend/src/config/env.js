const dotenv = require("dotenv");
const path = require("path");

// Load .env from backend root once without printing secrets or URI fragments
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

const env = {
  NODE_ENV: process.env.NODE_ENV || "development",
  PORT: parseInt(process.env.PORT, 10) || 5000,
  MONGO_URI: process.env.MONGO_URI || "mongodb://localhost:27017/oceanshield",
  MONGO_URI_TEST: process.env.MONGO_URI_TEST || "mongodb://localhost:27017/oceanshield_test",

  // JWT configuration
  JWT_SECRET: process.env.JWT_SECRET || "default_dev_secret_change_in_production",
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || "15m",
  JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || "default_dev_refresh_secret_change_in_production",
  JWT_REFRESH_EXPIRES_IN: process.env.JWT_REFRESH_EXPIRES_IN || "7d",

  // CORS Frontend origin
  CLIENT_URL: process.env.CLIENT_URL || "http://localhost:5173",

  // Python AI Service URL
  AI_SERVICE_URL: process.env.AI_SERVICE_URL || "http://localhost:8000",

  // Rate Limiting
  RATE_LIMIT_WINDOW_MS: parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
  RATE_LIMIT_MAX: parseInt(process.env.RATE_LIMIT_MAX, 10) || 100,
  AUTH_RATE_LIMIT_MAX: parseInt(process.env.AUTH_RATE_LIMIT_MAX, 10) || 10,
  REPORT_RATE_LIMIT_MAX: parseInt(process.env.REPORT_RATE_LIMIT_MAX, 10) || 15,

  // Geospatial & Clustering Thresholds
  INCIDENT_CLUSTER_RADIUS_METERS: parseInt(process.env.INCIDENT_CLUSTER_RADIUS_METERS, 10) || 5000,
  INCIDENT_CLUSTER_TIME_MINUTES: parseInt(process.env.INCIDENT_CLUSTER_TIME_MINUTES, 10) || 1440,

  // Upload limits
  UPLOAD_MAX_SIZE_MB: parseInt(process.env.UPLOAD_MAX_SIZE_MB, 10) || 25,

  // Demo seeding safeguard
  ALLOW_DEMO_SEED: process.env.ALLOW_DEMO_SEED === "true",

  isProduction: process.env.NODE_ENV === "production",
  isDevelopment: process.env.NODE_ENV !== "production",
  isTest: process.env.NODE_ENV === "test"
};

if (
  env.isProduction &&
  (!process.env.JWT_SECRET ||
    process.env.JWT_SECRET.includes("default") ||
    process.env.JWT_SECRET.includes("supersecret") ||
    process.env.JWT_SECRET.length < 32)
) {
  throw new Error("FATAL: Production requires a strong JWT_SECRET (>= 32 characters).");
}

if (
  env.isProduction &&
  (!process.env.JWT_REFRESH_SECRET ||
    process.env.JWT_REFRESH_SECRET.includes("default") ||
    process.env.JWT_REFRESH_SECRET.includes("supersecret") ||
    process.env.JWT_REFRESH_SECRET.length < 32)
) {
  throw new Error("FATAL: Production requires a strong JWT_REFRESH_SECRET (>= 32 characters).");
}

module.exports = env;
