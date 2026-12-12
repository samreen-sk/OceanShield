const express = require("express");
const router = express.Router();
const { getHeatmapData, getMapMarkers } = require("../controllers/mapController");
const { mapLimiter } = require("../middleware/rateLimitMiddleware");

// Public map visualization endpoints with mapLimiter
router.get("/heatmap", mapLimiter, getHeatmapData);
router.get("/markers", mapLimiter, getMapMarkers);

module.exports = router;
