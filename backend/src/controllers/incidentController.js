const Incident = require("../models/incidentModel");
const Report = require("../models/reportModel");
const asyncHandler = require("../utils/asyncHandler");
const { successResponse, errorResponse } = require("../utils/apiResponse");
const { resolveIncidentTransition } = require("../validators/incidentValidator");
const { calculateSeverityWithDetails } = require("../utils/severityCalculator");
const {
  AUDIT_ACTIONS,
  HAZARD_TYPES,
  INCIDENT_STATUS,
  REPORT_STATUS,
  SEVERITY_LEVELS
} = require("../config/constants");

/**
 * Get all incidents with filters & pagination
 * GET /api/v1/incidents
 */
const getIncidents = asyncHandler(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const skip = (page - 1) * limit;

  const query = {};

  if (req.query.hazardType) {
    if (!Object.values(HAZARD_TYPES).includes(req.query.hazardType)) {
      return errorResponse(res, "Invalid hazardType filter value", 400);
    }
    query.hazardType = req.query.hazardType;
  }
  if (req.query.severity) {
    if (!Object.values(SEVERITY_LEVELS).includes(req.query.severity)) {
      return errorResponse(res, "Invalid severity filter value", 400);
    }
    query.severity = req.query.severity;
  }
  if (req.query.status) {
    if (!Object.values(INCIDENT_STATUS).includes(req.query.status)) {
      return errorResponse(res, "Invalid status filter value", 400);
    }
    query.status = req.query.status;
  }
  if (req.query.verificationStatus) {
    if (!["PENDING", "VERIFIED", "REJECTED"].includes(req.query.verificationStatus)) {
      return errorResponse(res, "Invalid verificationStatus filter value", 400);
    }
    query.verificationStatus = req.query.verificationStatus;
  }
  if (req.query.minConfidence) {
    const minConf = parseFloat(req.query.minConfidence);
    if (!isNaN(minConf)) {
      query.confidence = { $gte: minConf };
    }
  }

  if (req.query.startDate || req.query.endDate) {
    query.lastSeenAt = {};
    if (req.query.startDate) {
      const start = new Date(req.query.startDate);
      if (isNaN(start.getTime())) {
        return errorResponse(res, "Invalid startDate format", 400);
      }
      query.lastSeenAt.$gte = start;
    }
    if (req.query.endDate) {
      const end = new Date(req.query.endDate);
      if (isNaN(end.getTime())) {
        return errorResponse(res, "Invalid endDate format", 400);
      }
      query.lastSeenAt.$lte = end;
    }
    if (query.lastSeenAt.$gte && query.lastSeenAt.$lte && query.lastSeenAt.$gte > query.lastSeenAt.$lte) {
      return errorResponse(res, "startDate cannot be later than endDate", 400);
    }
  }

  const [incidents, total] = await Promise.all([
    Incident.find(query)
      .sort({ lastSeenAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate("verifiedBy", "name email")
      .lean(),
    Incident.countDocuments(query)
  ]);

  return successResponse(res, "Incidents retrieved successfully", {
    incidents,
    pagination: {
      currentPage: page,
      totalPages: Math.ceil(total / limit),
      totalIncidents: total,
      limit
    }
  });
});

/**
 * Get single incident by ID with associated reports
 * GET /api/v1/incidents/:id
 */
const getIncidentById = asyncHandler(async (req, res) => {
  const incident = await Incident.findById(req.params.id)
    .populate("verifiedBy", "name email")
    .populate({
      path: "reportIds",
      select: "hazardType description media location reportedAt status aiConfidence userId isDuplicateCandidate",
      populate: {
        path: "userId",
        select: "name"
      }
    });

  if (!incident) {
    return errorResponse(res, "Incident not found", 404);
  }

  return successResponse(res, "Incident details retrieved successfully", { incident });
});

/**
 * Update incident status / verification / severity (Admin only)
 * Enforces:
 * - PENDING verification -> DETECTED status
 * - VERIFIED verification -> UNDER_REVIEW or IN_PROGRESS (never auto-RESOLVED)
 * - REJECTED verification -> REJECTED status
 * - RESOLVED -> separate explicit action on an already verified incident
 * - Linked report statuses stay consistent
 * - Admin severity overrides are preserved
 *
 * PATCH /api/v1/incidents/:id/status
 */
const updateIncidentStatus = asyncHandler(async (req, res) => {
  const { status, verificationStatus, verificationNotes, severity } = req.body;
  const incident = await Incident.findById(req.params.id);

  if (!incident) {
    return errorResponse(res, "Incident not found", 404);
  }

  const previousState = {
    status: incident.status,
    verificationStatus: incident.verificationStatus,
    severity: incident.severity
  };

  const transition = resolveIncidentTransition(incident, { status, verificationStatus });
  if (!transition.valid) {
    return errorResponse(res, transition.error, 400);
  }

  incident.status = transition.nextStatus;
  incident.verificationStatus = transition.nextVerificationStatus;

  if (transition.setVerifiedMeta) {
    incident.verifiedBy = req.user._id;
    incident.verifiedAt = new Date();
  } else if (transition.clearVerifiedMeta) {
    incident.verifiedBy = null;
    incident.verifiedAt = null;
  }

  if (severity) {
    incident.severity = severity;
    incident.severityOverriddenByAdmin = true;
    incident.severityReason = `Overridden to ${severity} by admin ${req.user._id}`;
  } else if (
    !incident.severityOverriddenByAdmin &&
    incident.status === INCIDENT_STATUS.DETECTED &&
    previousState.status === INCIDENT_STATUS.REJECTED
  ) {
    const sev = calculateSeverityWithDetails({
      hazardType: incident.hazardType,
      confidence: incident.confidence,
      sourceCount: incident.sourceCount
    });
    incident.severity = sev.severity;
    incident.severityReason = sev.reason;
  }

  if (verificationNotes !== undefined) {
    incident.verificationNotes = verificationNotes;
  }

  await incident.save();

  // Synchronize linked report statuses consistently
  if (incident.status === INCIDENT_STATUS.REJECTED || incident.verificationStatus === "REJECTED") {
    await Report.updateMany(
      { _id: { $in: incident.reportIds }, status: { $ne: REPORT_STATUS.DUPLICATE } },
      { $set: { status: REPORT_STATUS.REJECTED } }
    );
  } else if (incident.status === INCIDENT_STATUS.RESOLVED) {
    await Report.updateMany(
      {
        _id: { $in: incident.reportIds },
        status: { $nin: [REPORT_STATUS.DUPLICATE, REPORT_STATUS.REJECTED] }
      },
      { $set: { status: REPORT_STATUS.RESOLVED } }
    );
  } else if (incident.verificationStatus === "VERIFIED") {
    await Report.updateMany(
      {
        _id: { $in: incident.reportIds },
        status: { $nin: [REPORT_STATUS.DUPLICATE, REPORT_STATUS.REJECTED, REPORT_STATUS.RESOLVED] }
      },
      { $set: { status: REPORT_STATUS.VERIFIED } }
    );
  } else if (incident.status === INCIDENT_STATUS.DETECTED && incident.verificationStatus === "PENDING") {
    await Report.updateMany(
      {
        _id: { $in: incident.reportIds },
        status: { $in: [REPORT_STATUS.VERIFIED, REPORT_STATUS.REJECTED] }
      },
      { $set: { status: REPORT_STATUS.PENDING } }
    );
  }

  if (global.recordAuditLog) {
    let auditAction = AUDIT_ACTIONS.INCIDENT_STATUS_CHANGED;
    if (verificationStatus === "VERIFIED") {
      auditAction = AUDIT_ACTIONS.ADMIN_VERIFIED_INCIDENT;
    } else if (verificationStatus === "REJECTED") {
      auditAction = AUDIT_ACTIONS.ADMIN_REJECTED_INCIDENT;
    } else if (severity && !status && !verificationStatus) {
      auditAction = AUDIT_ACTIONS.INCIDENT_SEVERITY_OVERRIDDEN;
    }

    global.recordAuditLog({
      actorId: req.user._id,
      action: auditAction,
      entityType: "INCIDENT",
      entityId: incident._id,
      metadata: {
        previousState,
        newState: {
          status: incident.status,
          verificationStatus: incident.verificationStatus,
          severity: incident.severity,
          severityOverriddenByAdmin: incident.severityOverriddenByAdmin
        }
      },
      req
    });
  }

  return successResponse(res, "Incident status updated successfully", { incident });
});

/**
 * Get all reports for a specific incident
 * GET /api/v1/incidents/:id/reports
 */
const getIncidentReports = asyncHandler(async (req, res) => {
  const reports = await Report.find({ incidentId: req.params.id })
    .populate("userId", "name")
    .sort({ reportedAt: -1 })
    .lean();

  return successResponse(res, "Incident reports retrieved successfully", {
    incidentId: req.params.id,
    count: reports.length,
    reports
  });
});

module.exports = {
  getIncidents,
  getIncidentById,
  updateIncidentStatus,
  getIncidentReports
};
