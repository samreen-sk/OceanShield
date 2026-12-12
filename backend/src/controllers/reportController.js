const mongoose = require("mongoose");
const Report = require("../models/reportModel");
const Incident = require("../models/incidentModel");
const asyncHandler = require("../utils/asyncHandler");
const { successResponse, errorResponse } = require("../utils/apiResponse");
const incidentService = require("../services/incidentService");
const {
  getFileUrl,
  cleanupUploadedFiles,
  removeStoredFile
} = require("../middleware/uploadMiddleware");
const { REPORT_STATUS, HAZARD_TYPES, ROLES, AUDIT_ACTIONS } = require("../config/constants");

/**
 * Submit a new Ocean Hazard Report
 * POST /api/v1/reports
 */
const createReport = asyncHandler(async (req, res) => {
  const { description, hazardType, locationAccuracy } = req.body;
  const [longitude, latitude] = req.parsedCoordinates;

  const mediaList = [];
  if (req.files && req.files.length > 0) {
    req.files.forEach((file) => {
      const isVideo = file.mimetype.startsWith("video/");
      mediaList.push({
        type: isVideo ? "video" : "image",
        url: getFileUrl(req, file.filename),
        filename: file.filename,
        mimeType: file.mimetype,
        sizeBytes: file.size
      });
    });
  }

  let newReport;
  try {
    newReport = await Report.create({
      userId: req.user._id,
      description: description.trim(),
      hazardType,
      media: mediaList,
      location: {
        type: "Point",
        coordinates: [longitude, latitude]
      },
      locationAccuracy: locationAccuracy ? parseFloat(locationAccuracy) : 10,
      status: REPORT_STATUS.PROCESSING
    });
  } catch (dbError) {
    // Prevent orphan files on disk if database persistence fails
    cleanupUploadedFiles(req.files);
    throw dbError;
  }

  if (global.recordAuditLog) {
    global.recordAuditLog({
      actorId: req.user._id,
      action: AUDIT_ACTIONS.REPORT_CREATED,
      entityType: "REPORT",
      entityId: newReport._id,
      metadata: { hazardType: newReport.hazardType, mediaCount: mediaList.length },
      req
    });
  }

  if (global.processReportPipeline) {
    setImmediate(() => {
      global.processReportPipeline(newReport._id).catch((err) => {
        console.error(
          `[Pipeline Error] Background processing failed for report ${newReport._id}:`,
          err.message
        );
      });
    });
  }

  return successResponse(
    res,
    "Report submitted successfully and is queued for verification",
    {
      reportId: newReport._id,
      status: newReport.status,
      hazardType: newReport.hazardType,
      reportedAt: newReport.reportedAt
    },
    201
  );
});

/**
 * Get all reports with filtering and pagination
 * GET /api/v1/reports
 */
const getReports = asyncHandler(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const skip = (page - 1) * limit;

  const query = {};

  if (req.query.hazardType && Object.values(HAZARD_TYPES).includes(req.query.hazardType)) {
    query.hazardType = req.query.hazardType;
  }
  if (req.query.status && Object.values(REPORT_STATUS).includes(req.query.status)) {
    query.status = req.query.status;
  }
  if (req.query.incidentId && typeof req.query.incidentId === "string") {
    if (!mongoose.Types.ObjectId.isValid(req.query.incidentId)) {
      return errorResponse(res, "Invalid incidentId format", 400);
    }
    query.incidentId = req.query.incidentId;
  }

  const isElevated = req.user && req.user.role === ROLES.ADMIN;
  const userProjection = isElevated ? "name email" : "name";

  const [reports, total] = await Promise.all([
    Report.find(query)
      .sort({ reportedAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate("userId", userProjection)
      .lean(),
    Report.countDocuments(query)
  ]);

  return successResponse(res, "Reports retrieved successfully", {
    reports,
    pagination: {
      currentPage: page,
      totalPages: Math.ceil(total / limit),
      totalReports: total,
      limit
    }
  });
});

/**
 * Get current user's submitted reports
 * GET /api/v1/reports/my
 */
const getMyReports = asyncHandler(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
  const skip = (page - 1) * limit;

  const query = { userId: req.user._id };

  const [reports, total] = await Promise.all([
    Report.find(query)
      .sort({ reportedAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Report.countDocuments(query)
  ]);

  return successResponse(res, "My reports retrieved successfully", {
    reports,
    pagination: {
      currentPage: page,
      totalPages: Math.ceil(total / limit),
      totalReports: total,
      limit
    }
  });
});

/**
 * Get nearby reports using 2dsphere geospatial search
 * GET /api/v1/reports/nearby?lat=...&lng=...&radius=...
 */
const getNearbyReports = asyncHandler(async (req, res) => {
  const { latitude, longitude, radiusMeters } = req.nearbyParams;

  const nearbyReports = await Report.find({
    status: { $ne: REPORT_STATUS.REJECTED },
    location: {
      $near: {
        $geometry: {
          type: "Point",
          coordinates: [longitude, latitude]
        },
        $maxDistance: radiusMeters
      }
    }
  })
    .limit(100)
    .populate("userId", "name")
    .lean();

  return successResponse(res, "Nearby reports retrieved successfully", {
    center: { latitude, longitude },
    radiusMeters,
    count: nearbyReports.length,
    reports: nearbyReports
  });
});

/**
 * Get single report by ID
 * GET /api/v1/reports/:id
 */
const getReportById = asyncHandler(async (req, res) => {
  const isElevated = req.user && req.user.role === ROLES.ADMIN;
  const userProjection = isElevated ? "name email" : "name";

  const report = await Report.findById(req.params.id)
    .populate("userId", userProjection)
    .populate("incidentId", "severity status centroid hazardType verificationStatus");

  if (!report) {
    return errorResponse(res, "Report not found", 404);
  }

  return successResponse(res, "Report details retrieved successfully", { report });
});

/**
 * Update report status or attributes (Owner while pending/failed, or Admin).
 * Editing description or hazardType invalidates stale AI predictions and triggers reprocessing.
 * Prevents edits while report is actively PROCESSING.
 * PATCH /api/v1/reports/:id
 */
const updateReport = asyncHandler(async (req, res) => {
  const report = await Report.findById(req.params.id);

  if (!report) {
    return errorResponse(res, "Report not found", 404);
  }

  const isOwner = req.user._id.toString() === report.userId.toString();
  const isAdmin = req.user.role === ROLES.ADMIN;

  if (!isOwner && !isAdmin) {
    return errorResponse(res, "Unauthorized to edit this report", 403);
  }

  // Prevent race condition while a worker is actively running the pipeline on this report
  if (report.status === REPORT_STATUS.PROCESSING && report.processingLockId) {
    return errorResponse(
      res,
      "Report is currently being processed. Please try again in a few moments.",
      409
    );
  }

  const { description, status, hazardType } = req.body;

  if (!isAdmin) {
    if (status || hazardType) {
      return errorResponse(
        res,
        "Only administrators can update report status or hazard classification",
        403
      );
    }

    if (![REPORT_STATUS.PENDING, REPORT_STATUS.FAILED].includes(report.status)) {
      return errorResponse(
        res,
        `Report cannot be edited once its status is '${report.status}'`,
        403
      );
    }
  }

  let needsReprocessing = false;
  const previousIncidentId = report.incidentId ? report.incidentId.toString() : null;
  const previousStatus = report.status;

  if (description !== undefined) {
    if (typeof description !== "string" || description.trim().length < 5 || description.trim().length > 2000) {
      return errorResponse(res, "Description must be between 5 and 2000 characters", 400);
    }
    const trimmed = description.trim();
    if (trimmed !== report.description) {
      report.description = trimmed;
      needsReprocessing = true;
    }
  }

  if (hazardType !== undefined && isAdmin) {
    if (!Object.values(HAZARD_TYPES).includes(hazardType)) {
      return errorResponse(res, "Invalid hazardType value", 400);
    }
    if (hazardType !== report.hazardType) {
      report.hazardType = hazardType;
      needsReprocessing = true;
    }
  }

  if (status !== undefined && isAdmin) {
    if (!Object.values(REPORT_STATUS).includes(status)) {
      return errorResponse(res, "Invalid report status value", 400);
    }
    report.status = status;
    if (status === REPORT_STATUS.DUPLICATE) {
      report.duplicateStatus = "CONFIRMED";
      report.isDuplicateCandidate = true;
    } else if ([REPORT_STATUS.PENDING, REPORT_STATUS.VERIFIED].includes(status) && previousStatus === REPORT_STATUS.DUPLICATE) {
      report.duplicateStatus = "NONE";
      report.isDuplicateCandidate = false;
      report.duplicateOf = null;
    }
  }

  if (needsReprocessing && report.status !== REPORT_STATUS.REJECTED) {
    // Invalidate stale AI predictions, duplicate analysis, and incident association
    report.predictedHazard = null;
    report.aiConfidence = null;
    report.fusionConfidence = null;
    report.finalPrediction = { hazard: null, confidence: null, source: null };
    report.modalityAgreement = null;
    report.textPrediction = {};
    report.imagePrediction = {};
    report.imagePredictions = [];
    report.aiAvailable = false;
    report.aiFallbackUsed = false;
    report.duplicateRisk = 0;
    report.duplicateStatus = "NONE";
    report.isDuplicateCandidate = false;
    report.duplicateOf = null;
    report.confidenceSignals = {
      text: 0,
      image: 0,
      modalityAgreement: 0.5,
      categoryAgreement: 0,
      spatialAgreement: 0,
      temporalAgreement: 0,
      sourceEvidence: 0,
      duplicateRisk: 0
    };
    report.confidenceExplanation = "";
    report.processingAttempts = 0;
    report.lastProcessingError = null;
    report.nextRetryAt = null;
    report.processingCompletedAt = null;
    report.incidentId = null;
    report.status = REPORT_STATUS.PROCESSING;
  }

  await report.save();

  const statusChangedAffectingIncident =
    status !== undefined &&
    status !== previousStatus &&
    [REPORT_STATUS.REJECTED, REPORT_STATUS.DUPLICATE, REPORT_STATUS.PENDING, REPORT_STATUS.VERIFIED].includes(status);

  if ((needsReprocessing || report.status === REPORT_STATUS.REJECTED) && previousIncidentId) {
    await Incident.updateOne(
      { _id: previousIncidentId },
      { $pull: { reportIds: report._id } }
    );
    await incidentService.recalculateIncidentStats(previousIncidentId);
  } else if (
    !needsReprocessing &&
    previousStatus === REPORT_STATUS.DUPLICATE &&
    [REPORT_STATUS.PENDING, REPORT_STATUS.VERIFIED].includes(report.status) &&
    !previousIncidentId
  ) {
    // Restoring an unlinked DUPLICATE report -> cluster into matching incident or create one
    try {
      await incidentService.clusterReportToIncident(report);
    } catch (clusterErr) {
      report.lastProcessingError = clusterErr.message;
      await report.save().catch(() => {});
      return errorResponse(
        res,
        `Report restored to ${report.status}, but incident association failed: ${clusterErr.message}`,
        500
      );
    }
  } else if (statusChangedAffectingIncident && previousIncidentId) {
    await incidentService.recalculateIncidentStats(previousIncidentId);
  }

  if (needsReprocessing && report.status === REPORT_STATUS.PROCESSING && global.processReportPipeline) {
    setImmediate(() => {
      global.processReportPipeline(report._id).catch((err) => {
        console.error(`[Pipeline Error] Reprocessing failed for report ${report._id}:`, err.message);
      });
    });
  }

  if (global.recordAuditLog) {
    global.recordAuditLog({
      actorId: req.user._id,
      action: needsReprocessing
        ? AUDIT_ACTIONS.REPORT_REPROCESSED
        : status
          ? AUDIT_ACTIONS.REPORT_STATUS_CHANGED
          : AUDIT_ACTIONS.REPORT_UPDATED,
      entityType: "REPORT",
      entityId: report._id,
      metadata: { status: report.status, hazardType: report.hazardType, needsReprocessing },
      req
    });
  }

  return successResponse(res, "Report updated successfully", { report });
});

/**
 * Delete a report and clean up uploaded media files (Owner while pending/failed, or Admin).
 * Recalculates affected incident statistics and removes empty orphan incidents.
 * DELETE /api/v1/reports/:id
 */
const deleteReport = asyncHandler(async (req, res) => {
  const report = await Report.findById(req.params.id);

  if (!report) {
    return errorResponse(res, "Report not found", 404);
  }

  const isOwner = req.user._id.toString() === report.userId.toString();
  const isAdmin = req.user.role === ROLES.ADMIN;

  if (!isOwner && !isAdmin) {
    return errorResponse(res, "Unauthorized to delete this report", 403);
  }

  if (report.status === REPORT_STATUS.PROCESSING && report.processingLockId) {
    return errorResponse(
      res,
      "Report is currently being processed. Please try again in a few moments.",
      409
    );
  }

  if (!isAdmin && ![REPORT_STATUS.PENDING, REPORT_STATUS.FAILED].includes(report.status)) {
    return errorResponse(
      res,
      `Report cannot be deleted once its status is '${report.status}'`,
      403
    );
  }

  if (Array.isArray(report.media)) {
    report.media.forEach((item) => removeStoredFile(item.filename));
  }

  const affectedIncidentId = report.incidentId ? report.incidentId.toString() : null;
  await report.deleteOne();

  if (affectedIncidentId) {
    await Incident.updateOne(
      { _id: affectedIncidentId },
      { $pull: { reportIds: report._id } }
    );
    await incidentService.recalculateIncidentStats(affectedIncidentId);
  }

  return successResponse(res, "Report and associated media deleted successfully");
});

module.exports = {
  createReport,
  getReports,
  getMyReports,
  getNearbyReports,
  getReportById,
  updateReport,
  deleteReport
};
