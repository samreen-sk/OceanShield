const Incident = require("../models/incidentModel");
const Report = require("../models/reportModel");
const env = require("../config/env");
const { calculateCentroid, calculateDistanceMeters } = require("../utils/geoUtils");
const { calculateConfidence } = require("../utils/confidenceCalculator");
const { calculateSeverityWithDetails } = require("../utils/severityCalculator");
const {
  computeTfidfCosineSimilarity,
  computeImagePredictionSimilarity,
  getHazardCompatibility
} = require("../utils/duplicateDetector");
const {
  HAZARD_TYPES,
  INCIDENT_STATUS,
  REPORT_STATUS,
  AUDIT_ACTIONS
} = require("../config/constants");

// In-process serialized lock per clustering key (supplemented by DB-level atomic updates)
const clusterLocks = new Map();

const withClusterLock = async (key, fn) => {
  const prev = clusterLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  clusterLocks.set(key, prev.then(() => current, () => current));

  try {
    await prev.catch(() => {});
    return await fn();
  } finally {
    release();
    if (clusterLocks.get(key) === current) {
      clusterLocks.delete(key);
    }
  }
};

/**
 * Compute max pairwise spatial spread (meters) among a list of [lon, lat] coordinates
 */
const computeSpatialSpreadMeters = (coords = []) => {
  if (!Array.isArray(coords) || coords.length < 2) return 0;
  let maxDist = 0;
  for (let i = 0; i < coords.length; i++) {
    for (let j = i + 1; j < coords.length; j++) {
      const d = calculateDistanceMeters(coords[i], coords[j]);
      if (d > maxDist) maxDist = d;
    }
  }
  return maxDist;
};

/**
 * Return all hazard types compatible with the given hazardType (including itself).
 */
const getCompatibleHazardTypes = (hazardType) => {
  return Object.values(HAZARD_TYPES).filter(
    (h) => getHazardCompatibility(hazardType, h) > 0
  );
};

/**
 * Map a hazard type to a coarse compatible-hazard lock group so concurrent reports
 * in adjacent spatial grid cells cannot race when matching/creating the same incident.
 */
const getHazardLockGroup = (hazardType) => {
  if ([HAZARD_TYPES.OIL_SPILL, HAZARD_TYPES.SHIP_INCIDENT, HAZARD_TYPES.DEAD_MARINE_LIFE, HAZARD_TYPES.HARMFUL_ALGAL_BLOOM].includes(hazardType)) {
    return "MARINE_SPILL_BIO_GROUP";
  }
  if ([HAZARD_TYPES.FLOOD_HIGH_WATER, HAZARD_TYPES.CYCLONE_STORM].includes(hazardType)) {
    return "WEATHER_FLOOD_GROUP";
  }
  return hazardType || "OTHER";
};

/**
 * Recalculate an incident's centroid, timestamps, sourceCount, aggregated confidence,
 * and severity from all of its active (non-REJECTED) linked reports.
 * Serialized per incidentId with bounded VersionError retry.
 * Deletes empty orphan incidents if 0 active reports remain.
 *
 * @param {string|ObjectId} incidentId
 * @returns {Promise<object|null>} Updated incident or null if deleted/missing
 */
const recalculateIncidentStats = async (incidentId) => {
  if (!incidentId) return null;
  const incKey = `incident:${incidentId.toString()}`;

  return withClusterLock(incKey, async () => {
    const MAX_VERSION_RETRIES = 3;
    for (let attempt = 1; attempt <= MAX_VERSION_RETRIES; attempt++) {
      try {
        const incident = await Incident.findById(incidentId);
        if (!incident) return null;

        const activeReports = await Report.find({
          incidentId: incident._id,
          status: { $ne: REPORT_STATUS.REJECTED }
        })
          .select(
            "location reportedAt status duplicateStatus isDuplicateCandidate media textPrediction imagePrediction confidenceSignals duplicateRisk userId"
          )
          .lean();

        if (activeReports.length === 0) {
          await Incident.deleteOne({ _id: incident._id });
          return null;
        }

        incident.reportIds = activeReports.map((r) => r._id);

        const independentReports = activeReports.filter(
          (r) =>
            r.status !== REPORT_STATUS.DUPLICATE &&
            r.duplicateStatus !== "CONFIRMED" &&
            !r.isDuplicateCandidate
        );

        const basisReports = independentReports.length > 0 ? independentReports : activeReports;
        const coordsForCentroid = basisReports.map((r) => r.location.coordinates);
        incident.centroid = {
          type: "Point",
          coordinates: calculateCentroid(coordsForCentroid)
        };

        const timestamps = activeReports
          .map((r) => (r.reportedAt ? new Date(r.reportedAt).getTime() : Date.now()))
          .sort((a, b) => a - b);
        incident.firstSeenAt = new Date(timestamps[0]);
        incident.lastSeenAt = new Date(timestamps[timestamps.length - 1]);

        const indepTimestamps = basisReports
          .map((r) => (r.reportedAt ? new Date(r.reportedAt).getTime() : Date.now()))
          .sort((a, b) => a - b);
        const durationHours =
          indepTimestamps.length > 1
            ? (indepTimestamps[indepTimestamps.length - 1] - indepTimestamps[0]) / (1000 * 60 * 60)
            : 0;

        // Duplicate reports never inflate independent sourceCount
        const distinctUsers = new Set(
          independentReports.map((r) => (r.userId ? r.userId.toString() : r._id.toString()))
        );
        incident.sourceCount = Math.max(1, distinctUsers.size || independentReports.length);

        const spatialSpreadMeters = computeSpatialSpreadMeters(coordsForCentroid);

        // Aggregate AI & category signals across all basis reports (not just newest report)
        const textConfs = basisReports
          .map((r) => r.textPrediction?.confidence)
          .filter((v) => typeof v === "number" && Number.isFinite(v));
        const imageConfs = basisReports
          .filter((r) => r.imagePrediction && !r.imagePrediction.isUnknown)
          .map((r) => r.imagePrediction?.confidence)
          .filter((v) => typeof v === "number" && Number.isFinite(v));

        const avg = (arr) =>
          arr.length > 0 ? arr.reduce((sum, x) => sum + x, 0) / arr.length : null;

        const avgText = avg(textConfs);
        const avgImage = avg(imageConfs);

        const modalityScores = basisReports
          .map((r) => r.confidenceSignals?.modalityAgreement)
          .filter((v) => typeof v === "number" && Number.isFinite(v));
        const avgModality = avg(modalityScores);

        const categoryScores = basisReports
          .map((r) => r.confidenceSignals?.categoryAgreement)
          .filter((v) => typeof v === "number" && Number.isFinite(v));
        const avgCategory = avg(categoryScores) ?? 0.5;

        // Actual spatial agreement from pairwise spread (closer independent reports -> higher agreement)
        const spatialAgreement =
          incident.sourceCount > 1
            ? Math.max(0.35, Math.min(1.0, 1 - spatialSpreadMeters / 6000))
            : 0.5;

        // Actual temporal agreement from independent report time span
        const temporalAgreement =
          incident.sourceCount > 1
            ? Math.max(0.35, Math.min(1.0, 1 - durationHours / 24))
            : 0.5;

        const sourceEvidence = Math.min(1.0, 0.35 + incident.sourceCount * 0.15);

        // Use average duplicateRisk of independent reports so duplicates don't penalize corroborated events
        const avgDupRisk =
          avg(
            basisReports
              .map((r) => r.duplicateRisk)
              .filter((v) => typeof v === "number" && Number.isFinite(v))
          ) ?? 0;

        const fusion = calculateConfidence({
          text: avgText,
          image: avgImage,
          modalityAgreement: avgModality,
          categoryAgreement: avgCategory,
          spatialAgreement,
          temporalAgreement,
          sourceEvidence,
          duplicateRisk: avgDupRisk
        });

        incident.confidence = fusion.confidence;
        incident.confidenceSignals = fusion.signals;
        incident.confidenceExplanation = fusion.explanation;

        const evidenceCount = activeReports.reduce(
          (sum, r) => sum + (Array.isArray(r.media) ? r.media.length : 0),
          0
        );

        if (!incident.severityOverriddenByAdmin) {
          const sevDetails = calculateSeverityWithDetails({
            hazardType: incident.hazardType,
            confidence: incident.confidence,
            sourceCount: incident.sourceCount,
            spatialSpreadMeters,
            durationHours,
            evidenceCount
          });
          incident.severity = sevDetails.severity;
          incident.severityReason = sevDetails.reason;
        }

        await incident.save();
        return incident;
      } catch (err) {
        if (err && err.name === "VersionError" && attempt < MAX_VERSION_RETRIES) {
          continue;
        }
        throw err;
      }
    }
    return null;
  });
};

/**
 * Evaluate whether a candidate incident genuinely represents the same physical event as the report.
 */
const scoreIncidentMatch = async (report, incident, radiusMeters, timeWindowMs) => {
  const hazardCompat = getHazardCompatibility(report.hazardType, incident.hazardType);
  if (hazardCompat === 0) return { matches: false, score: 0 };

  const distance = calculateDistanceMeters(
    report.location.coordinates,
    incident.centroid.coordinates
  );
  if (distance > radiusMeters) return { matches: false, score: 0 };

  const reportedAtMs = (report.reportedAt ? new Date(report.reportedAt) : new Date()).getTime();
  const firstMs = new Date(incident.firstSeenAt).getTime();
  const lastMs = new Date(incident.lastSeenAt).getTime();

  // Check if report falls within [firstSeenAt - window, lastSeenAt + window]
  if (reportedAtMs < firstMs - timeWindowMs || reportedAtMs > lastMs + timeWindowMs) {
    return { matches: false, score: 0 };
  }

  const timeDiffMs =
    reportedAtMs < firstMs
      ? firstMs - reportedAtMs
      : reportedAtMs > lastMs
        ? reportedAtMs - lastMs
        : 0;

  const spatialScore = Math.max(0, 1 - distance / radiusMeters);
  const temporalScore = Math.max(0, 1 - timeDiffMs / timeWindowMs);

  // Fetch recent reports on this incident to compare text/image evidence
  const incReports = await Report.find({
    _id: { $in: (incident.reportIds || []).slice(-10) },
    status: { $ne: REPORT_STATUS.REJECTED }
  })
    .select("description imagePrediction")
    .lean();

  let bestTextSim = 0;
  let bestImageSim = 0;
  for (const ir of incReports) {
    const tSim = computeTfidfCosineSimilarity(report.description, ir.description || "");
    if (tSim > bestTextSim) bestTextSim = tSim;
    const iSim = computeImagePredictionSimilarity(report.imagePrediction, ir.imagePrediction);
    if (iSim !== null && iSim > bestImageSim) bestImageSim = iSim;
  }

  const isExactHazard = hazardCompat === 1.0;

  // Prevent merging two unrelated events that merely share a 5km/24h bucket:
  // Exact hazard requires either tight space+time (<=1500m & <=6h) OR textual/visual evidence
  if (isExactHazard) {
    const tightSpaceTime = distance <= 1500 && timeDiffMs <= 6 * 60 * 60 * 1000;
    const hasContentEvidence = bestTextSim >= 0.12 || bestImageSim >= 0.65;
    if (!tightSpaceTime && !hasContentEvidence) {
      return { matches: false, score: 0 };
    }
  } else {
    // Cross-category compatible hazards (e.g. OIL_SPILL + SHIP_INCIDENT) require tighter evidence
    const tightCrossSpaceTime = distance <= 800 && timeDiffMs <= 6 * 60 * 60 * 1000;
    const withinCrossWindow = distance <= 2500 && timeDiffMs <= 8 * 60 * 60 * 1000;
    const hasStrongContent = bestTextSim >= 0.12 || bestImageSim >= 0.70;
    if (!withinCrossWindow || (!tightCrossSpaceTime && !hasStrongContent)) {
      return { matches: false, score: 0 };
    }
  }

  const score =
    spatialScore * 0.35 +
    temporalScore * 0.25 +
    hazardCompat * 0.20 +
    Math.max(bestTextSim, bestImageSim * 0.5) * 0.20;

  return { matches: true, score };
};

/**
 * Cluster a processed report into an existing incident or spawn a new incident.
 * Handles confirmed/suspected duplicates explicitly and uses DB-level atomic linking.
 *
 * @param {object} report Processed report document
 * @param {object} [duplicateInfo] Output from detectDuplicateReport
 * @returns {Promise<object|null>} Associated incident or null
 */
const clusterReportToIncident = async (report, duplicateInfo = null) => {
  // Serialize by compatible hazard group so reports across spatial grid boundaries cannot race
  const [lon, lat] = report.location.coordinates;
  const clusterKey = `cluster:${getHazardLockGroup(report.hazardType)}`;

  return withClusterLock(clusterKey, async () => {
    // 1. If duplicate of an existing report, link to the original report's incident
    if (report.isDuplicateCandidate && report.duplicateOf) {
      const original = await Report.findById(report.duplicateOf)
        .select("incidentId")
        .lean();

      const targetIncidentId =
        original?.incidentId || duplicateInfo?.duplicateIncidentId || null;

      if (targetIncidentId) {
        const existingInc = await Incident.findOneAndUpdate(
          {
            _id: targetIncidentId,
            status: { $nin: [INCIDENT_STATUS.RESOLVED, INCIDENT_STATUS.REJECTED] }
          },
          { $addToSet: { reportIds: report._id } },
          { new: true }
        );

        if (existingInc) {
          report.incidentId = existingInc._id;
          await report.save();
          return await recalculateIncidentStats(existingInc._id);
        }
      }

      // Confirmed duplicate whose original has no active incident: do NOT spawn a new incident
      if (report.duplicateStatus === "CONFIRMED" || report.status === REPORT_STATUS.DUPLICATE) {
        report.incidentId = null;
        await report.save();
        return null;
      }
    }

    // 2. Search nearby active incidents with compatible hazard types
    const radiusMeters = env.INCIDENT_CLUSTER_RADIUS_METERS;
    const timeWindowMs = env.INCIDENT_CLUSTER_TIME_MINUTES * 60 * 1000;
    const reportedAt = report.reportedAt ? new Date(report.reportedAt) : new Date();
    const minWindow = new Date(reportedAt.getTime() - timeWindowMs);
    const maxWindow = new Date(reportedAt.getTime() + timeWindowMs);
    const compatibleHazards = getCompatibleHazardTypes(report.hazardType);

    const candidateIncidents = await Incident.find({
      hazardType: { $in: compatibleHazards },
      status: { $nin: [INCIDENT_STATUS.RESOLVED, INCIDENT_STATUS.REJECTED] },
      lastSeenAt: { $gte: minWindow },
      firstSeenAt: { $lte: maxWindow },
      centroid: {
        $near: {
          $geometry: {
            type: "Point",
            coordinates: [lon, lat]
          },
          $maxDistance: radiusMeters
        }
      }
    }).limit(10);

    let bestIncident = null;
    let bestScore = -1;

    for (const candidate of candidateIncidents) {
      const evaluation = await scoreIncidentMatch(report, candidate, radiusMeters, timeWindowMs);
      if (evaluation.matches && evaluation.score > bestScore) {
        bestScore = evaluation.score;
        bestIncident = candidate;
      }
    }

    if (bestIncident) {
      await Incident.updateOne(
        { _id: bestIncident._id },
        { $addToSet: { reportIds: report._id } }
      );
      report.incidentId = bestIncident._id;
      await report.save();
      return await recalculateIncidentStats(bestIncident._id);
    }

    // 3. Create new incident
    const initialFusion = calculateConfidence({
      text: report.textPrediction?.confidence ?? null,
      image:
        report.imagePrediction && !report.imagePrediction.isUnknown
          ? report.imagePrediction.confidence ?? null
          : null,
      modalityAgreement: report.confidenceSignals?.modalityAgreement ?? null,
      categoryAgreement: report.confidenceSignals?.categoryAgreement ?? 0.5,
      spatialAgreement: 0.5,
      temporalAgreement: 0.5,
      sourceEvidence: 0.5,
      duplicateRisk: report.duplicateRisk || 0
    });

    const evidenceCount = Array.isArray(report.media) ? report.media.length : 0;
    const initialSeverityDetails = calculateSeverityWithDetails({
      hazardType: report.hazardType,
      confidence: initialFusion.confidence,
      sourceCount: 1,
      spatialSpreadMeters: 0,
      durationHours: 0,
      evidenceCount
    });

    const incident = await Incident.create({
      hazardType: report.hazardType,
      centroid: {
        type: "Point",
        coordinates: [lon, lat]
      },
      severity: initialSeverityDetails.severity,
      severityReason: initialSeverityDetails.reason,
      confidence: initialFusion.confidence,
      confidenceSignals: initialFusion.signals,
      confidenceExplanation: initialFusion.explanation,
      reportIds: [report._id],
      status: INCIDENT_STATUS.DETECTED,
      verificationStatus: "PENDING",
      firstSeenAt: reportedAt,
      lastSeenAt: reportedAt,
      sourceCount: 1,
      isSynthetic: Boolean(report.isSynthetic),
      seedBatchId: report.seedBatchId || null
    });

    if (global.recordAuditLog) {
      global.recordAuditLog({
        actorId: null,
        action: AUDIT_ACTIONS.INCIDENT_CREATED,
        entityType: "INCIDENT",
        entityId: incident._id,
        metadata: { hazardType: incident.hazardType, severity: incident.severity }
      });
    }

    report.incidentId = incident._id;
    await report.save();
    return incident;
  });
};

module.exports = {
  clusterReportToIncident,
  recalculateIncidentStats,
  computeSpatialSpreadMeters,
  getCompatibleHazardTypes
};
