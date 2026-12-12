const Report = require("../models/reportModel");
const Incident = require("../models/incidentModel");
const User = require("../models/userModel");
const AuditLog = require("../models/auditLogModel");
const asyncHandler = require("../utils/asyncHandler");
const { successResponse } = require("../utils/apiResponse");
const { REPORT_STATUS, INCIDENT_STATUS, SEVERITY_LEVELS } = require("../config/constants");

/**
 * Get admin dashboard summary including awaiting-review incident count
 * GET /api/v1/admin/summary
 */
const getAdminSummary = asyncHandler(async (req, res) => {
  const [
    incidentsAwaitingReview,
    detectedCount,
    underReviewCount,
    inProgressCount,
    verifiedCount,
    resolvedCount,
    rejectedCount
  ] = await Promise.all([
    Incident.countDocuments({
      verificationStatus: "PENDING",
      status: { $ne: INCIDENT_STATUS.REJECTED }
    }),
    Incident.countDocuments({ status: INCIDENT_STATUS.DETECTED }),
    Incident.countDocuments({ status: INCIDENT_STATUS.UNDER_REVIEW }),
    Incident.countDocuments({ status: INCIDENT_STATUS.IN_PROGRESS }),
    Incident.countDocuments({ status: INCIDENT_STATUS.VERIFIED }),
    Incident.countDocuments({ status: INCIDENT_STATUS.RESOLVED }),
    Incident.countDocuments({ status: INCIDENT_STATUS.REJECTED })
  ]);

  return successResponse(res, "Admin summary retrieved successfully", {
    incidentsAwaitingReview,
    label: `Incidents (${incidentsAwaitingReview})`,
    incidentsByStatus: {
      DETECTED: detectedCount,
      UNDER_REVIEW: underReviewCount,
      IN_PROGRESS: inProgressCount,
      VERIFIED: verifiedCount,
      RESOLVED: resolvedCount,
      REJECTED: rejectedCount
    }
  });
});

/**
 * Get aggregated analytics for administrator dashboard
 * GET /api/v1/admin/analytics
 */
const getAdminAnalytics = asyncHandler(async (req, res) => {
  const [
    totalReports,
    totalIncidents,
    incidentsAwaitingReview,
    totalCitizens,
    pendingReports,
    verifiedIncidents,
    duplicateReports,
    rejectedReports,
    criticalIncidents,
    severityBreakdown,
    hazardBreakdown,
    recentReportsGrouped
  ] = await Promise.all([
    Report.countDocuments(),
    Incident.countDocuments(),
    Incident.countDocuments({
      verificationStatus: "PENDING",
      status: { $ne: INCIDENT_STATUS.REJECTED }
    }),
    User.countDocuments({ role: "CITIZEN" }),
    Report.countDocuments({ status: REPORT_STATUS.PENDING }),
    Incident.countDocuments({ verificationStatus: "VERIFIED" }),
    Report.countDocuments({ status: REPORT_STATUS.DUPLICATE }),
    Report.countDocuments({ status: REPORT_STATUS.REJECTED }),
    Incident.countDocuments({ severity: SEVERITY_LEVELS.CRITICAL }),

    Incident.aggregate([
      {
        $group: {
          _id: "$severity",
          count: { $sum: 1 }
        }
      }
    ]),

    Report.aggregate([
      {
        $group: {
          _id: "$hazardType",
          count: { $sum: 1 }
        }
      }
    ]),

    Report.aggregate([
      {
        $match: {
          reportedAt: {
            $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
          }
        }
      },
      {
        $group: {
          _id: {
            $dateToString: { format: "%Y-%m-%d", date: "$reportedAt" }
          },
          count: { $sum: 1 }
        }
      },
      { $sort: { _id: 1 } }
    ])
  ]);

  const severityDistribution = {
    LOW: 0,
    MEDIUM: 0,
    HIGH: 0,
    CRITICAL: 0
  };
  severityBreakdown.forEach((item) => {
    if (item._id) severityDistribution[item._id] = item.count;
  });

  const hazardDistribution = {};
  hazardBreakdown.forEach((item) => {
    if (item._id) hazardDistribution[item._id] = item.count;
  });

  const analyticsData = {
    overview: {
      totalReports,
      totalIncidents,
      incidentsAwaitingReview,
      totalCitizens,
      pendingReports,
      verifiedIncidents,
      duplicateReports,
      rejectedReports,
      criticalIncidents
    },
    severityDistribution,
    hazardDistribution,
    reportsTrendLast7Days: recentReportsGrouped.map((item) => ({
      date: item._id,
      count: item.count
    }))
  };

  return successResponse(res, "Admin analytics retrieved successfully", analyticsData);
});

/**
 * Get paginated audit logs for administrators
 * GET /api/v1/admin/audit-logs
 */
const getAuditLogs = asyncHandler(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 100);
  const skip = (page - 1) * limit;

  const query = {};
  if (req.query.action) query.action = req.query.action;
  if (req.query.entityType) query.entityType = req.query.entityType;
  if (req.query.entityId) query.entityId = req.query.entityId;

  const [logs, total] = await Promise.all([
    AuditLog.find(query)
      .sort({ timestamp: -1 })
      .skip(skip)
      .limit(limit)
      .populate("actorId", "name email role")
      .lean(),
    AuditLog.countDocuments(query)
  ]);

  return successResponse(res, "Audit logs retrieved successfully", {
    logs,
    pagination: {
      currentPage: page,
      totalPages: Math.ceil(total / limit),
      totalLogs: total,
      limit
    }
  });
});

module.exports = {
  getAdminSummary,
  getAdminAnalytics,
  getAuditLogs
};
