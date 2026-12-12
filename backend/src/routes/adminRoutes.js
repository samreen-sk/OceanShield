const express = require("express");
const router = express.Router();
const {
  getAdminSummary,
  getAdminAnalytics,
  getAuditLogs
} = require("../controllers/adminController");
const { authenticate } = require("../middleware/authMiddleware");
const { authorize } = require("../middleware/roleMiddleware");
const { ROLES } = require("../config/constants");

// Protect all admin endpoints with JWT and ADMIN role
router.use(authenticate, authorize(ROLES.ADMIN));

router.get("/summary", getAdminSummary);
router.get("/analytics", getAdminAnalytics);
router.get("/audit-logs", getAuditLogs);

module.exports = router;
