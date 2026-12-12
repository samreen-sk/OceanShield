const express = require("express");
const path = require("path");
const helmet = require("helmet");
const cors = require("cors");
const morgan = require("morgan");

const env = require("./config/env");
const corsOptions = require("./config/cors");
const healthRoutes = require("./routes/healthRoutes");
const authRoutes = require("./routes/authRoutes");
const reportRoutes = require("./routes/reportRoutes");
const incidentRoutes = require("./routes/incidentRoutes");
const mapRoutes = require("./routes/mapRoutes");
const feedbackRoutes = require("./routes/feedbackRoutes");
const adminRoutes = require("./routes/adminRoutes");
const { globalLimiter } = require("./middleware/rateLimitMiddleware");
const { notFoundHandler, errorHandler } = require("./middleware/errorMiddleware");

// Initialize global background job processor & audit logger
require("./jobs/aiProcessingJob");
require("./utils/auditLogger");

const app = express();

// Trust first proxy (safe for reverse proxies & accurate rate limiting / req.ip)
app.set("trust proxy", 1);

// Security Headers with Helmet
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" }
  })
);

// Cross-Origin Resource Sharing
app.use(cors(corsOptions));

// Global Rate Limiting across API
app.use("/api", globalLimiter);

// HTTP Request Logger
if (env.isDevelopment) {
  app.use(morgan("dev"));
} else if (!env.isTest) {
  app.use(morgan("combined"));
}

// Request Payload Parsing
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// Sanitize incoming objects against NoSQL operator injection ($ / . keys)
const sanitizeObject = (obj) => {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    return obj.map(sanitizeObject);
  }
  for (const key of Object.keys(obj)) {
    if (key.startsWith("$") || key.includes(".")) {
      delete obj[key];
    } else if (typeof obj[key] === "object" && obj[key] !== null) {
      sanitizeObject(obj[key]);
    }
  }
  return obj;
};

app.use((req, res, next) => {
  if (req.body) sanitizeObject(req.body);
  if (req.query) sanitizeObject(req.query);
  if (req.params) sanitizeObject(req.params);
  next();
});

// Static directory for uploaded media
app.use("/uploads", express.static(path.resolve(__dirname, "../uploads")));

// Direct root health check routes
app.use("/", healthRoutes);

// API v1 Router Mount
const apiV1Router = express.Router();
apiV1Router.use("/", healthRoutes);
apiV1Router.use("/auth", authRoutes);
apiV1Router.use("/reports", reportRoutes);
apiV1Router.use("/incidents", incidentRoutes);
apiV1Router.use("/map", mapRoutes);
apiV1Router.use("/feedback", feedbackRoutes);
apiV1Router.use("/admin", adminRoutes);

// Mount API v1 namespace
app.use("/api/v1", apiV1Router);

// Centralized 404 & Error Handlers
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
