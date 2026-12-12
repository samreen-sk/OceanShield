const { HAZARD_TYPES } = require("../config/constants");
const { errorResponse } = require("../utils/apiResponse");
const { cleanupUploadedFiles } = require("../middleware/uploadMiddleware");

/**
 * Strict finite numeric parser: rejects malformed strings like "13.05abc", arrays, booleans, or empty strings.
 */
const parseStrictFiniteNumber = (value) => {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : NaN;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || !/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return NaN;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
};

/**
 * Validate incoming report creation payload.
 * Cleans up any uploaded files if validation fails to prevent orphan media on disk.
 */
const validateCreateReport = (req, res, next) => {
  const { description, hazardType, latitude, longitude, locationAccuracy } = req.body;
  const errors = [];

  if (!description || typeof description !== "string" || description.trim().length < 5) {
    errors.push({
      field: "description",
      message: "Description must be at least 5 characters long"
    });
  } else if (description.trim().length > 2000) {
    errors.push({
      field: "description",
      message: "Description cannot exceed 2000 characters"
    });
  }

  if (!hazardType || !Object.values(HAZARD_TYPES).includes(hazardType)) {
    errors.push({
      field: "hazardType",
      message: `Invalid hazardType. Supported values: ${Object.values(HAZARD_TYPES).join(", ")}`
    });
  }

  const lat = parseStrictFiniteNumber(latitude);
  if (isNaN(lat) || lat < -90 || lat > 90) {
    errors.push({
      field: "latitude",
      message: "Latitude must be a valid finite number between -90 and 90"
    });
  }

  const lng = parseStrictFiniteNumber(longitude);
  if (isNaN(lng) || lng < -180 || lng > 180) {
    errors.push({
      field: "longitude",
      message: "Longitude must be a valid finite number between -180 and 180"
    });
  }

  if (locationAccuracy !== undefined && locationAccuracy !== "") {
    const acc = parseStrictFiniteNumber(locationAccuracy);
    if (isNaN(acc) || acc < 0 || acc > 50000) {
      errors.push({
        field: "locationAccuracy",
        message: "locationAccuracy must be a finite number between 0 and 50000 meters"
      });
    }
  }

  if (errors.length > 0) {
    cleanupUploadedFiles(req.files);
    return errorResponse(res, "Validation failed", 400, errors);
  }

  req.parsedCoordinates = [lng, lat]; // GeoJSON [longitude, latitude]
  next();
};

/**
 * Validate nearby query parameters
 */
const validateNearbyQuery = (req, res, next) => {
  const { lat, lng, radius } = req.query;
  const errors = [];

  const latitude = parseStrictFiniteNumber(lat);
  const longitude = parseStrictFiniteNumber(lng);
  const radiusMeters = radius !== undefined && radius !== "" ? parseStrictFiniteNumber(radius) : 5000;

  if (isNaN(latitude) || latitude < -90 || latitude > 90) {
    errors.push({ field: "lat", message: "Parameter 'lat' must be a valid number between -90 and 90" });
  }

  if (isNaN(longitude) || longitude < -180 || longitude > 180) {
    errors.push({ field: "lng", message: "Parameter 'lng' must be a valid number between -180 and 180" });
  }

  if (isNaN(radiusMeters) || radiusMeters <= 0 || radiusMeters > 500000) {
    errors.push({
      field: "radius",
      message: "Parameter 'radius' must be a positive number up to 500,000 meters"
    });
  }

  if (errors.length > 0) {
    return errorResponse(res, "Invalid query parameters for nearby search", 400, errors);
  }

  req.nearbyParams = {
    latitude,
    longitude,
    radiusMeters
  };

  next();
};

module.exports = {
  validateCreateReport,
  validateNearbyQuery,
  parseStrictFiniteNumber
};
