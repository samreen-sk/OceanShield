const path = require("path");
const crypto = require("crypto");
const Report = require("../models/reportModel");
const aiService = require("../services/aiService");
const { detectDuplicateReport } = require("../utils/duplicateDetector");
const {
  calculateConfidence,
  computeModalityAgreementScore
} = require("../utils/confidenceCalculator");
const incidentService = require("../services/incidentService");
const { uploadDir } = require("../middleware/uploadMiddleware");
const { REPORT_STATUS, AUDIT_ACTIONS } = require("../config/constants");

const MAX_PROCESSING_ATTEMPTS = 3;
const STALE_LOCK_MS = 2 * 60 * 1000;
const RETRY_DELAYS_MS = [5000, 20000, 60000];

let recoveryIntervalHandle = null;

/**
 * Atomically claim a report for processing in MongoDB so two workers cannot process it concurrently.
 */
const claimReportForProcessing = async (reportId) => {
  const lockId = crypto.randomUUID();
  const now = new Date();
  const staleLockCutoff = new Date(now.getTime() - STALE_LOCK_MS);

  return Report.findOneAndUpdate(
    {
      _id: reportId,
      status: { $in: [REPORT_STATUS.PROCESSING, REPORT_STATUS.PENDING, REPORT_STATUS.FAILED] },
      $or: [
        { processingLockId: null },
        { processingLockId: { $exists: false } },
        { processingLockedAt: { $lte: staleLockCutoff } }
      ]
    },
    {
      $set: {
        processingLockId: lockId,
        processingLockedAt: now,
        lastProcessingAttemptAt: now
      },
      $inc: { processingAttempts: 1 }
    },
    { new: true }
  );
};

/**
 * Release processing lock safely.
 */
const releaseProcessingLock = async (reportId, lockId) => {
  await Report.updateOne(
    { _id: reportId, processingLockId: lockId },
    { $set: { processingLockId: null, processingLockedAt: null } }
  ).catch(() => {});
};

/**
 * End-to-end background processing pipeline for a submitted or edited hazard report.
 * Preserves citizen-selected hazardType and never marks report as verified automatically.
 *
 * @param {string} reportId MongoDB ObjectId string
 */
const processReportPipeline = async (reportId) => {
  const report = await claimReportForProcessing(reportId);
  if (!report) {
    return null;
  }

  const lockId = report.processingLockId;

  try {
    // 1. Separate supported images from unsupported media (e.g. videos)
    const mediaList = Array.isArray(report.media) ? report.media : [];
    const imageItems = mediaList
      .filter((m) => m.type === "image")
      .map((m) => ({
        filename: m.filename,
        url: m.url,
        filePath: path.join(uploadDir, path.basename(m.filename))
      }));

    const unsupportedMedia = mediaList
      .filter((m) => m.type !== "image")
      .map((m) => ({
        filename: m.filename,
        mimeType: m.mimeType,
        reason: "Video/non-image analysis is not supported; media was stored without AI frame inspection."
      }));

    report.unsupportedMedia = unsupportedMedia;

    // 2. Multimodal AI Inference (sends all images via base64/URL)
    const aiResult = await aiService.getMultimodalPrediction(report.description, imageItems);

    report.predictedHazard = aiResult.hazard || null;
    report.aiConfidence = aiResult.confidence !== undefined ? aiResult.confidence : null;
    report.fusionConfidence = aiResult.fusionConfidence ?? aiResult.confidence ?? null;
    report.finalPrediction = aiResult.finalPrediction || {
      hazard: aiResult.hazard || null,
      confidence: aiResult.confidence ?? null,
      source: aiResult.modalityAgreement || "UNAVAILABLE"
    };
    report.modalityAgreement = aiResult.modalityAgreement || "UNAVAILABLE";
    report.textPrediction = aiResult.textPrediction || {};
    report.imagePrediction = aiResult.imagePrediction || {};
    report.imagePredictions = aiResult.imagePredictions || [];
    report.aiAvailable = Boolean(aiResult.aiAvailable);
    report.aiFallbackUsed = Boolean(aiResult.isFallback || !aiResult.aiAvailable);
    report.aiModelVersion = aiResult.modelVersion || {};

    // Preserve AI error if AI was unavailable (do NOT clear errors when AI failed)
    if (!aiResult.aiAvailable) {
      report.lastProcessingError = aiResult.error || "AI service unavailable during inference";
    } else {
      report.lastProcessingError = null;
    }

    // 3. Duplicate Detection (excludes REJECTED, distinguishes suspected vs confirmed)
    const duplicateAnalysis = await detectDuplicateReport(report);
    report.duplicateRisk = duplicateAnalysis.duplicateRisk;
    report.duplicateStatus = duplicateAnalysis.duplicateStatus;
    report.isDuplicateCandidate = duplicateAnalysis.isDuplicateCandidate;
    report.duplicateOf = duplicateAnalysis.duplicateOf;

    // 4. Category agreement & modality agreement signals
    let categoryAgreement = 0.5;
    if (report.predictedHazard) {
      categoryAgreement = report.predictedHazard === report.hazardType ? 1.0 : 0.35;
    }

    const modalityCheck = computeModalityAgreementScore(
      aiResult.textPrediction,
      aiResult.imagePrediction
    );

    const supportCount = duplicateAnalysis.independentSupportCount || 0;
    const spatialAgreement = supportCount > 0 ? Math.min(1, 0.55 + supportCount * 0.12) : 0.5;
    const temporalAgreement = supportCount > 0 ? Math.min(1, 0.55 + supportCount * 0.12) : 0.5;
    const sourceEvidence = Math.min(1, 0.4 + supportCount * 0.15);

    // 5. Explainable Confidence Fusion
    const fusionResult = calculateConfidence({
      text:
        aiResult.textPrediction && aiResult.textPrediction.confidence !== null
          ? aiResult.textPrediction.confidence
          : null,
      image:
        aiResult.imagePrediction &&
        !aiResult.imagePrediction.isUnknown &&
        aiResult.imagePrediction.confidence !== null
          ? aiResult.imagePrediction.confidence
          : null,
      modalityAgreement: modalityCheck.score,
      categoryAgreement,
      spatialAgreement,
      temporalAgreement,
      sourceEvidence,
      duplicateRisk: duplicateAnalysis.duplicateRisk
    });

    report.confidenceSignals = fusionResult.signals;
    report.confidenceExplanation = fusionResult.explanation;

    // 6. Determine post-processing status (saved with lock still held until clustering succeeds)
    const targetStatus =
      duplicateAnalysis.duplicateStatus === "CONFIRMED"
        ? REPORT_STATUS.DUPLICATE
        : REPORT_STATUS.PENDING;

    // If AI was unavailable and retries remain, schedule future AI re-enrichment
    if (!aiResult.aiAvailable && report.processingAttempts < MAX_PROCESSING_ATTEMPTS) {
      const delay = RETRY_DELAYS_MS[Math.min(report.processingAttempts - 1, RETRY_DELAYS_MS.length - 1)];
      report.nextRetryAt = new Date(Date.now() + delay);
    } else {
      report.nextRetryAt = null;
    }

    await report.save();

    // 7. Cluster Report to Incident (must succeed or throw to trigger retry/FAILED)
    const incident = await incidentService.clusterReportToIncident(report, duplicateAnalysis);

    // 8. Finalize status and release lock only after clustering succeeds
    await Report.updateOne(
      { _id: report._id, processingLockId: lockId },
      {
        $set: {
          status: targetStatus,
          processingCompletedAt: new Date(),
          processingLockId: null,
          processingLockedAt: null
        }
      }
    );
    report.status = targetStatus;

    if (global.recordAuditLog) {
      global.recordAuditLog({
        actorId: report.userId,
        action:
          report.status === REPORT_STATUS.DUPLICATE
            ? AUDIT_ACTIONS.REPORT_MARKED_DUPLICATE
            : AUDIT_ACTIONS.REPORT_UPDATED,
        entityType: "REPORT",
        entityId: report._id,
        metadata: {
          predictedHazard: report.predictedHazard,
          aiConfidence: report.aiConfidence,
          fusionConfidence: fusionResult.confidence,
          aiAvailable: report.aiAvailable,
          duplicateStatus: report.duplicateStatus,
          incidentId: incident ? incident._id : null
        }
      });
    }

    return { report, incident };
  } catch (error) {
    const attempts = report.processingAttempts || 1;
    const isTerminal = attempts >= MAX_PROCESSING_ATTEMPTS;

    const updateSet = {
      lastProcessingError: error.message,
      processingLockId: null,
      processingLockedAt: null,
      status: isTerminal ? REPORT_STATUS.FAILED : REPORT_STATUS.PROCESSING,
      nextRetryAt: isTerminal
        ? null
        : new Date(Date.now() + RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)])
    };

    await Report.updateOne({ _id: report._id, processingLockId: lockId }, { $set: updateSet }).catch(
      () => {}
    );

    if (isTerminal && global.recordAuditLog) {
      global.recordAuditLog({
        actorId: null,
        action: AUDIT_ACTIONS.REPORT_PROCESSING_FAILED,
        entityType: "REPORT",
        entityId: report._id,
        metadata: { error: error.message, attempts }
      });
    }

    console.error(`[Pipeline Error] Failed processing report ${reportId} (attempt ${attempts}):`, error.message);
    return null;
  } finally {
    await releaseProcessingLock(report._id, lockId);
  }
};

/**
 * Recover reports stuck in PROCESSING, failed retryable jobs, or AI-fallback reports once AI recovers.
 * @param {number} maxAgeMinutes Minimum age in minutes before retrying stuck PROCESSING reports
 */
const recoverStuckProcessingReports = async (maxAgeMinutes = 2) => {
  const now = new Date();
  const cutoff = new Date(now.getTime() - maxAgeMinutes * 60 * 1000);

  const stuckReports = await Report.find({
    processingAttempts: { $lt: MAX_PROCESSING_ATTEMPTS },
    $or: [
      {
        status: REPORT_STATUS.PROCESSING,
        $or: [{ nextRetryAt: { $lte: now } }, { updatedAt: { $lte: cutoff } }]
      },
      {
        status: REPORT_STATUS.PENDING,
        incidentId: null,
        updatedAt: { $lte: cutoff }
      }
    ]
  })
    .limit(20)
    .select("_id");

  // Also re-enrich AI-fallback reports if AI service is currently healthy
  let fallbackReports = [];
  const pendingFallbackCount = await Report.countDocuments({
    status: REPORT_STATUS.PENDING,
    aiFallbackUsed: true,
    nextRetryAt: { $lte: now },
    processingAttempts: { $lt: MAX_PROCESSING_ATTEMPTS }
  });

  if (pendingFallbackCount > 0) {
    const aiHealth = await aiService.checkAiHealth();
    if (aiHealth.reachable && aiHealth.status === "healthy") {
      fallbackReports = await Report.find({
        status: REPORT_STATUS.PENDING,
        aiFallbackUsed: true,
        nextRetryAt: { $lte: now },
        processingAttempts: { $lt: MAX_PROCESSING_ATTEMPTS }
      })
        .limit(10)
        .select("_id");
    }
  }

  const seen = new Set();
  const toRecover = [...stuckReports, ...fallbackReports].filter((doc) => {
    const idStr = doc._id.toString();
    if (seen.has(idStr)) return false;
    seen.add(idStr);
    return true;
  });

  const recoveredIds = [];
  for (const doc of toRecover) {
    await processReportPipeline(doc._id);
    recoveredIds.push(doc._id);
    if (global.recordAuditLog) {
      global.recordAuditLog({
        actorId: null,
        action: AUDIT_ACTIONS.REPORT_RECOVERY_RETRIED,
        entityType: "REPORT",
        entityId: doc._id,
        metadata: { reason: "scheduled_or_manual_recovery" }
      });
    }
  }
  return recoveredIds;
};

/**
 * Start periodic MongoDB-backed recovery scheduler (safe for server restarts).
 */
const startProcessingScheduler = (intervalMs = 30000) => {
  if (recoveryIntervalHandle) return recoveryIntervalHandle;
  recoveryIntervalHandle = setInterval(() => {
    recoverStuckProcessingReports(2).catch((err) => {
      console.error("[Recovery Scheduler Error]", err.message);
    });
  }, intervalMs);
  if (typeof recoveryIntervalHandle.unref === "function") {
    recoveryIntervalHandle.unref();
  }
  return recoveryIntervalHandle;
};

const stopProcessingScheduler = () => {
  if (recoveryIntervalHandle) {
    clearInterval(recoveryIntervalHandle);
    recoveryIntervalHandle = null;
  }
};

global.processReportPipeline = processReportPipeline;

module.exports = {
  processReportPipeline,
  recoverStuckProcessingReports,
  startProcessingScheduler,
  stopProcessingScheduler,
  MAX_PROCESSING_ATTEMPTS
};
