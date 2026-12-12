const express = require("express");
const router = express.Router();
const { submitFeedback, getFeedback } = require("../controllers/feedbackController");
const { authenticate } = require("../middleware/authMiddleware");
const { feedbackLimiter } = require("../middleware/rateLimitMiddleware");

// Protected feedback endpoints
router.get("/", authenticate, getFeedback);
router.post("/", authenticate, feedbackLimiter, submitFeedback);

module.exports = router;
