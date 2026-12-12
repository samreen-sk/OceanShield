const express = require("express");
const router = express.Router();
const {
  createReport,
  getReports,
  getMyReports,
  getNearbyReports,
  getReportById,
  updateReport,
  deleteReport
} = require("../controllers/reportController");
const { authenticate, optionalAuthenticate } = require("../middleware/authMiddleware");
const { upload, validateUploadedSignatures } = require("../middleware/uploadMiddleware");
const { reportCreationLimiter } = require("../middleware/rateLimitMiddleware");
const {
  validateCreateReport,
  validateNearbyQuery
} = require("../validators/reportValidator");

// Public / Citizen query endpoints (optional auth for admin projection)
router.get("/nearby", optionalAuthenticate, validateNearbyQuery, getNearbyReports);
router.get("/", optionalAuthenticate, getReports);

// Authenticated Citizen endpoints
router.get("/my", authenticate, getMyReports);
router.post(
  "/",
  authenticate,
  reportCreationLimiter,
  upload.array("media", 5),
  validateUploadedSignatures,
  validateCreateReport,
  createReport
);

// Individual report endpoints
router.get("/:id", optionalAuthenticate, getReportById);
router.patch("/:id", authenticate, updateReport);
router.delete("/:id", authenticate, deleteReport);

module.exports = router;
