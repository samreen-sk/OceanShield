const Feedback = require("../models/feedbackModel");
const Report = require("../models/reportModel");
const Incident = require("../models/incidentModel");
const asyncHandler = require("../utils/asyncHandler");
const { successResponse, errorResponse } = require("../utils/apiResponse");
const { AUDIT_ACTIONS, ROLES } = require("../config/constants");

/**
 * Submit feedback on a report or incident
 * POST /api/v1/feedback
 */
const submitFeedback = asyncHandler(async (req, res) => {
  const { reportId, incidentId, type, comment } = req.body;

  if (!comment || typeof comment !== "string" || comment.trim().length === 0) {
    return errorResponse(res, "Comment is required for submitting feedback", 400);
  }

  if (!reportId && !incidentId) {
    return errorResponse(res, "Either reportId or incidentId must be specified", 400);
  }

  if (reportId) {
    const exists = await Report.exists({ _id: reportId });
    if (!exists) {
      return errorResponse(res, "Referenced report not found", 404);
    }
  }

  if (incidentId) {
    const exists = await Incident.exists({ _id: incidentId });
    if (!exists) {
      return errorResponse(res, "Referenced incident not found", 404);
    }
  }

  const feedback = await Feedback.create({
    reportId: reportId || null,
    incidentId: incidentId || null,
    userId: req.user._id,
    type: type || "CORRECTION",
    comment: comment.trim()
  });

  if (global.recordAuditLog) {
    global.recordAuditLog({
      actorId: req.user._id,
      action: AUDIT_ACTIONS.FEEDBACK_SUBMITTED,
      entityType: "FEEDBACK",
      entityId: feedback._id,
      metadata: { reportId, incidentId, type: feedback.type },
      req
    });
  }

  return successResponse(
    res,
    "Feedback submitted successfully. Thank you for contributing to hazard intelligence.",
    { feedback },
    201
  );
});

/**
 * Retrieve feedback entries (Admins see all; Citizens see their own)
 * GET /api/v1/feedback
 */
const getFeedback = asyncHandler(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const skip = (page - 1) * limit;

  const query = {};
  if (req.user.role !== ROLES.ADMIN) {
    query.userId = req.user._id;
  }
  if (req.query.reportId) query.reportId = req.query.reportId;
  if (req.query.incidentId) query.incidentId = req.query.incidentId;
  if (req.query.type) query.type = req.query.type;

  const [feedback, total] = await Promise.all([
    Feedback.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate("userId", "name role")
      .lean(),
    Feedback.countDocuments(query)
  ]);

  return successResponse(res, "Feedback retrieved successfully", {
    feedback,
    pagination: {
      currentPage: page,
      totalPages: Math.ceil(total / limit),
      totalItems: total,
      limit
    }
  });
});

module.exports = {
  submitFeedback,
  getFeedback
};
