const Incident = require("../models/incidentModel");
const asyncHandler = require("../utils/asyncHandler");
const { successResponse, errorResponse } = require("../utils/apiResponse");
const {
  INCIDENT_STATUS,
  SEVERITY_LEVELS,
  HAZARD_TYPES
} = require("../config/constants");

/**
 * Explainable severity weight to numeric base intensity mapping
 */
const SEVERITY_INTENSITY_WEIGHTS = {
  [SEVERITY_LEVELS.LOW]: 0.30,
  [SEVERITY_LEVELS.MEDIUM]: 0.55,
  [SEVERITY_LEVELS.HIGH]: 0.80,
  [SEVERITY_LEVELS.CRITICAL]: 1.00
};

/**
 * Validate and build shared MongoDB filter query for map endpoints, always excluding rejected incidents.
 * Returns { error: string | null, query: object }.
 */
const validateAndBuildMapQuery = (queryParams = {}) => {
  const query = {
    verificationStatus: { $ne: "REJECTED" }
  };

  if (queryParams.status && Object.values(INCIDENT_STATUS).includes(queryParams.status)) {
    if (queryParams.status === INCIDENT_STATUS.REJECTED) {
      // Never expose rejected incidents on public map endpoints
      query.status = { $in: [] };
    } else {
      query.status = queryParams.status;
    }
  } else {
    query.status = { $nin: [INCIDENT_STATUS.REJECTED, INCIDENT_STATUS.RESOLVED] };
  }

  if (queryParams.hazardType && Object.values(HAZARD_TYPES).includes(queryParams.hazardType)) {
    query.hazardType = queryParams.hazardType;
  }

  if (queryParams.severity && Object.values(SEVERITY_LEVELS).includes(queryParams.severity)) {
    query.severity = queryParams.severity;
  }

  let parsedStart = null;
  let parsedEnd = null;

  if (queryParams.startDate !== undefined && queryParams.startDate !== "") {
    parsedStart = new Date(queryParams.startDate);
    if (isNaN(parsedStart.getTime())) {
      return { error: "Invalid startDate format", query: null };
    }
  }

  if (queryParams.endDate !== undefined && queryParams.endDate !== "") {
    parsedEnd = new Date(queryParams.endDate);
    if (isNaN(parsedEnd.getTime())) {
      return { error: "Invalid endDate format", query: null };
    }
  }

  if (parsedStart && parsedEnd && parsedStart > parsedEnd) {
    return { error: "startDate cannot be later than endDate", query: null };
  }

  if (parsedStart || parsedEnd) {
    query.lastSeenAt = {};
    if (parsedStart) query.lastSeenAt.$gte = parsedStart;
    if (parsedEnd) query.lastSeenAt.$lte = parsedEnd;
  }

  return { error: null, query };
};

/**
 * Backward-compatible wrapper returning the MongoDB query object.
 */
const buildMapIncidentQuery = (queryParams = {}) => {
  const { error, query } = validateAndBuildMapQuery(queryParams);
  if (error) {
    const err = new Error(error);
    err.statusCode = 400;
    throw err;
  }
  return query;
};

/**
 * Get heatmap data points formatted for Leaflet.heat
 * Supports filters: hazardType, severity, status, startDate, endDate
 * GET /api/v1/map/heatmap
 */
const getHeatmapData = asyncHandler(async (req, res) => {
  const { error, query } = validateAndBuildMapQuery(req.query);
  if (error) {
    return errorResponse(res, error, 400);
  }

  const incidents = await Incident.find(query)
    .select("centroid severity hazardType confidence sourceCount status lastSeenAt")
    .lean();

  const points = incidents.map((incident) => {
    const [lng, lat] = incident.centroid.coordinates;
    const baseWeight = SEVERITY_INTENSITY_WEIGHTS[incident.severity] || 0.5;
    const confFactor = 0.5 + 0.5 * Math.max(0, Math.min(1, incident.confidence || 0.5));
    const sourceBoost = Math.min(1.3, 1 + Math.max(0, (incident.sourceCount || 1) - 1) * 0.08);
    const intensity = Math.max(0.1, Math.min(1.0, baseWeight * confFactor * sourceBoost));

    return {
      lat,
      lng,
      intensity: parseFloat(intensity.toFixed(2)),
      hazardType: incident.hazardType,
      severity: incident.severity,
      status: incident.status,
      sourceCount: incident.sourceCount || 1,
      incidentId: incident._id
    };
  });

  return successResponse(res, "Heatmap data retrieved successfully", {
    pointCount: points.length,
    points
  });
});

/**
 * Get incident map markers with coordinates, hazard type, severity, and status
 * GET /api/v1/map/markers
 */
const getMapMarkers = asyncHandler(async (req, res) => {
  const { error, query } = validateAndBuildMapQuery(req.query);
  if (error) {
    return errorResponse(res, error, 400);
  }

  const incidents = await Incident.find(query)
    .select(
      "centroid hazardType severity status verificationStatus confidence sourceCount firstSeenAt lastSeenAt"
    )
    .sort({ lastSeenAt: -1 })
    .lean();

  const markers = incidents.map((incident) => {
    const [longitude, latitude] = incident.centroid.coordinates;
    return {
      incidentId: incident._id,
      latitude,
      longitude,
      hazardType: incident.hazardType,
      severity: incident.severity,
      status: incident.status,
      verificationStatus: incident.verificationStatus,
      confidence: incident.confidence,
      sourceCount: incident.sourceCount || 1,
      firstSeenAt: incident.firstSeenAt,
      lastSeenAt: incident.lastSeenAt
    };
  });

  return successResponse(res, "Map markers retrieved successfully", {
    markerCount: markers.length,
    markers
  });
});

module.exports = {
  getHeatmapData,
  getMapMarkers,
  buildMapIncidentQuery,
  validateAndBuildMapQuery
};
