const Report = require("../models/reportModel");
const { calculateDistanceMeters } = require("./geoUtils");
const { HAZARD_TYPES, REPORT_STATUS } = require("../config/constants");

/**
 * Documented duplicate detection & corroboration thresholds
 */
const DUPLICATE_THRESHOLDS = {
  MAX_DISTANCE_METERS: 2000,
  MAX_TIME_HOURS: 12,
  SUSPECTED_DUPLICATE_THRESHOLD: 0.70,
  CONFIRMED_DUPLICATE_THRESHOLD: 0.85,
  MIN_TEXT_SIMILARITY_FOR_DUPLICATE: 0.25,
  SAME_USER_RAPID_WINDOW_MINUTES: 60,
  MIN_CORROBORATION_SPATIAL_SCORE: 0.25,
  MIN_CORROBORATION_TEMPORAL_SCORE: 0.25,
  MIN_CORROBORATION_TEXT_OR_HAZARD: 0.60
};

/**
 * Compatible hazard groups (related phenomena that may describe the same physical event)
 */
const COMPATIBLE_HAZARD_PAIRS = [
  [HAZARD_TYPES.FLOOD_HIGH_WATER, HAZARD_TYPES.CYCLONE_STORM],
  [HAZARD_TYPES.OIL_SPILL, HAZARD_TYPES.SHIP_INCIDENT],
  [HAZARD_TYPES.DEAD_MARINE_LIFE, HAZARD_TYPES.HARMFUL_ALGAL_BLOOM],
  [HAZARD_TYPES.DEAD_MARINE_LIFE, HAZARD_TYPES.OIL_SPILL]
];

/**
 * Compute hazard category compatibility score [0.0, 0.6, 1.0]
 */
const getHazardCompatibility = (hazardA, hazardB) => {
  if (!hazardA || !hazardB) return 0;
  if (hazardA === hazardB) return 1.0;

  const isRelated = COMPATIBLE_HAZARD_PAIRS.some(
    ([a, b]) => (a === hazardA && b === hazardB) || (a === hazardB && b === hazardA)
  );
  return isRelated ? 0.6 : 0.0;
};

/**
 * Tokenize text into normalized unigrams
 */
const tokenize = (text = "") => {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);
};

/**
 * Compute TF-IDF cosine similarity between two strings across a corpus of documents
 * @param {string} textA
 * @param {string} textB
 * @param {Array<string>} [corpus] Optional additional documents for IDF calculation
 * @returns {number} Cosine similarity [0.0 to 1.0]
 */
const computeTfidfCosineSimilarity = (textA = "", textB = "", corpus = []) => {
  const docs = [textA, textB, ...corpus].map(tokenize);
  const tokensA = docs[0];
  const tokensB = docs[1];

  if (tokensA.length === 0 || tokensB.length === 0) return 0;

  const numDocs = docs.length;
  const df = new Map();
  docs.forEach((tokens) => {
    const unique = new Set(tokens);
    unique.forEach((t) => df.set(t, (df.get(t) || 0) + 1));
  });

  const buildVector = (tokens) => {
    const tf = new Map();
    tokens.forEach((t) => tf.set(t, (tf.get(t) || 0) + 1));
    const vec = new Map();
    const len = tokens.length;
    tf.forEach((count, term) => {
      const idf = Math.log((numDocs + 1) / ((df.get(term) || 0) + 1)) + 1;
      vec.set(term, (count / len) * idf);
    });
    return vec;
  };

  const vecA = buildVector(tokensA);
  const vecB = buildVector(tokensB);

  let dot = 0;
  let normA = 0;
  let normB = 0;

  vecA.forEach((val, term) => {
    normA += val * val;
    if (vecB.has(term)) {
      dot += val * vecB.get(term);
    }
  });
  vecB.forEach((val) => {
    normB += val * val;
  });

  if (normA === 0 || normB === 0) return 0;
  return Math.min(1, Math.max(0, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
};

/**
 * Compute image probability distribution cosine similarity when both reports have reliable image predictions.
 */
const computeImagePredictionSimilarity = (imgA, imgB) => {
  if (
    !imgA ||
    !imgB ||
    !imgA.hazard ||
    !imgB.hazard ||
    imgA.isUnknown ||
    imgB.isUnknown ||
    (imgA.confidence || 0) < 0.45 ||
    (imgB.confidence || 0) < 0.45
  ) {
    return null;
  }

  const probsA = imgA.probabilities instanceof Map ? Object.fromEntries(imgA.probabilities) : imgA.probabilities || {};
  const probsB = imgB.probabilities instanceof Map ? Object.fromEntries(imgB.probabilities) : imgB.probabilities || {};
  const keys = new Set([...Object.keys(probsA), ...Object.keys(probsB)]);
  if (keys.size === 0) {
    return imgA.hazard === imgB.hazard ? 0.85 : 0.15;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const k of keys) {
    const va = Number(probsA[k]) || 0;
    const vb = Number(probsB[k]) || 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return null;
  return Math.min(1, Math.max(0, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
};

/**
 * Classify relationship between a new report and recent nearby reports into:
 * - CONFIRMED duplicate
 * - SUSPECTED duplicate
 * - INDEPENDENT_CORROBORATION (different user, sufficient event evidence, not a duplicate)
 * - UNRELATED (nearby but different event)
 */
const detectDuplicateReport = async (
  newReport,
  maxDistanceMeters = DUPLICATE_THRESHOLDS.MAX_DISTANCE_METERS,
  maxTimeHours = DUPLICATE_THRESHOLDS.MAX_TIME_HOURS
) => {
  const [lon, lat] = newReport.location.coordinates;
  const reportedAt = newReport.reportedAt ? new Date(newReport.reportedAt) : new Date();
  const timeThreshold = new Date(reportedAt.getTime() - maxTimeHours * 60 * 60 * 1000);
  const maxTimeUpper = new Date(reportedAt.getTime() + maxTimeHours * 60 * 60 * 1000);

  const candidates = await Report.find({
    _id: { $ne: newReport._id },
    status: { $ne: REPORT_STATUS.REJECTED },
    reportedAt: { $gte: timeThreshold, $lte: maxTimeUpper },
    location: {
      $near: {
        $geometry: {
          type: "Point",
          coordinates: [lon, lat]
        },
        $maxDistance: maxDistanceMeters
      }
    }
  })
    .limit(50)
    .lean();

  if (candidates.length === 0) {
    return {
      duplicateStatus: "NONE",
      isDuplicateCandidate: false,
      duplicateOf: null,
      duplicateIncidentId: null,
      duplicateRisk: 0,
      independentSupportCount: 0,
      corroboratingReportIds: [],
      bestMatch: null
    };
  }

  const corpus = candidates.map((c) => c.description || "");
  let highestDupScore = 0;
  let bestCandidate = null;
  let bestTextSim = 0;
  let bestImageSim = null;
  const corroboratingReportIds = [];
  const seenIndependentUsers = new Set();

  for (const candidate of candidates) {
    // Compare citizen hazardType OR AI predictedHazard for cross-category duplicate resilience
    const citizenCompat = getHazardCompatibility(newReport.hazardType, candidate.hazardType);
    const aiCompat =
      newReport.predictedHazard && candidate.predictedHazard
        ? getHazardCompatibility(newReport.predictedHazard, candidate.predictedHazard)
        : 0;
    const hazardCompat = Math.max(citizenCompat, aiCompat);

    // Unrelated hazard types at the same location are NOT duplicates and NOT corroboration
    if (hazardCompat === 0) {
      continue;
    }

    const distance = calculateDistanceMeters(
      newReport.location.coordinates,
      candidate.location.coordinates
    );
    const spatialScore = Math.max(0, 1 - distance / maxDistanceMeters);

    const candTime = new Date(candidate.reportedAt).getTime();
    const timeDiffMs = Math.abs(reportedAt.getTime() - candTime);
    const maxTimeMs = maxTimeHours * 60 * 60 * 1000;
    const temporalScore = Math.max(0, 1 - timeDiffMs / maxTimeMs);

    const textScore = computeTfidfCosineSimilarity(
      newReport.description,
      candidate.description,
      corpus
    );

    const imageSim = computeImagePredictionSimilarity(
      newReport.imagePrediction,
      candidate.imagePrediction
    );

    const isSameUser =
      Boolean(newReport.userId && candidate.userId) &&
      newReport.userId.toString() === candidate.userId.toString();

    const sameUserBoost =
      isSameUser && timeDiffMs <= DUPLICATE_THRESHOLDS.SAME_USER_RAPID_WINDOW_MINUTES * 60 * 1000
        ? 0.12
        : 0;

    // Duplicate score emphasizes textual + visual evidence + same-user rapid resubmit, not proximity alone
    let dupScore;
    if (imageSim !== null) {
      dupScore =
        spatialScore * 0.20 +
        temporalScore * 0.10 +
        textScore * 0.42 +
        imageSim * 0.13 +
        hazardCompat * 0.15 +
        sameUserBoost;
    } else {
      dupScore =
        spatialScore * 0.22 +
        temporalScore * 0.13 +
        textScore * 0.48 +
        hazardCompat * 0.17 +
        sameUserBoost;
    }
    dupScore = Math.min(1, dupScore);

    // Never classify as duplicate based solely on proximity
    const hasSufficientTextOrSameUser =
      textScore >= DUPLICATE_THRESHOLDS.MIN_TEXT_SIMILARITY_FOR_DUPLICATE ||
      (isSameUser && textScore >= 0.15 && spatialScore >= 0.85);

    const isDupForCandidate =
      dupScore >= DUPLICATE_THRESHOLDS.SUSPECTED_DUPLICATE_THRESHOLD && hasSufficientTextOrSameUser;

    if (dupScore > highestDupScore) {
      highestDupScore = dupScore;
      bestCandidate = candidate;
      bestTextSim = textScore;
      bestImageSim = imageSim;
    }

    // Independent corroboration:
    // - Must NOT be a duplicate of this candidate
    // - Candidate itself must NOT be a duplicate
    // - Must be from a different user
    // - Must have sufficient spatial + temporal + hazard compatibility (not just any nearby report)
    const isCandidateDuplicate =
      candidate.status === REPORT_STATUS.DUPLICATE ||
      candidate.duplicateStatus === "CONFIRMED" ||
      candidate.isDuplicateCandidate;

    const hasEventEvidence =
      spatialScore >= DUPLICATE_THRESHOLDS.MIN_CORROBORATION_SPATIAL_SCORE &&
      temporalScore >= DUPLICATE_THRESHOLDS.MIN_CORROBORATION_TEMPORAL_SCORE &&
      (hazardCompat >= 1.0 || (hazardCompat >= 0.6 && textScore >= 0.12));

    if (!isDupForCandidate && !isCandidateDuplicate && !isSameUser && hasEventEvidence) {
      const uid = candidate.userId ? candidate.userId.toString() : candidate._id.toString();
      if (!seenIndependentUsers.has(uid)) {
        seenIndependentUsers.add(uid);
        corroboratingReportIds.push(candidate._id);
      }
    }
  }

  const meetsDuplicateEvidence =
    bestTextSim >= DUPLICATE_THRESHOLDS.MIN_TEXT_SIMILARITY_FOR_DUPLICATE ||
    (bestCandidate &&
      newReport.userId &&
      bestCandidate.userId &&
      newReport.userId.toString() === bestCandidate.userId.toString() &&
      bestTextSim >= 0.15);

  let duplicateStatus = "NONE";
  if (
    meetsDuplicateEvidence &&
    highestDupScore >= DUPLICATE_THRESHOLDS.CONFIRMED_DUPLICATE_THRESHOLD
  ) {
    duplicateStatus = "CONFIRMED";
  } else if (
    meetsDuplicateEvidence &&
    highestDupScore >= DUPLICATE_THRESHOLDS.SUSPECTED_DUPLICATE_THRESHOLD
  ) {
    duplicateStatus = "SUSPECTED";
  }

  const isDuplicateCandidate = duplicateStatus !== "NONE";
  // Resolve root original report if bestCandidate itself points to an earlier duplicateOf
  const resolvedOriginalId =
    isDuplicateCandidate && bestCandidate
      ? bestCandidate.duplicateOf || bestCandidate._id
      : null;

  return {
    duplicateStatus,
    isDuplicateCandidate,
    duplicateOf: resolvedOriginalId,
    duplicateIncidentId: isDuplicateCandidate && bestCandidate ? bestCandidate.incidentId || null : null,
    duplicateRisk: parseFloat(highestDupScore.toFixed(2)),
    independentSupportCount: corroboratingReportIds.length,
    corroboratingReportIds,
    bestMatch: bestCandidate
      ? {
          id: bestCandidate._id,
          score: parseFloat(highestDupScore.toFixed(2)),
          textSimilarity: parseFloat(bestTextSim.toFixed(2)),
          imageSimilarity: bestImageSim !== null ? parseFloat(bestImageSim.toFixed(2)) : null
        }
      : null
  };
};

module.exports = {
  detectDuplicateReport,
  computeTfidfCosineSimilarity,
  computeImagePredictionSimilarity,
  getHazardCompatibility,
  DUPLICATE_THRESHOLDS
};
