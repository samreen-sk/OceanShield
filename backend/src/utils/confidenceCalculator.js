/**
 * OceanShield Explainable Confidence Fusion Engine
 *
 * Combines available evidence signals and renormalizes weights when optional
 * modalities (such as image classification or text/image agreement) are absent.
 *
 * NOTE: This is a heuristic triage score, NOT a calibrated probability.
 * Confidence never verifies an incident by itself.
 */

const BASE_WEIGHTS = {
  text: 0.22,
  image: 0.20,
  modalityAgreement: 0.13,
  categoryAgreement: 0.12,
  spatialAgreement: 0.12,
  temporalAgreement: 0.09,
  sourceEvidence: 0.12,
  duplicateRisk: 0.20
};

const clamp01 = (val) => Math.max(0, Math.min(1, Number.isFinite(val) ? val : 0));

/**
 * Compute modality agreement score between text and image predictions.
 * Low-confidence or unknown predictions are NOT treated as strong disagreement.
 */
const computeModalityAgreementScore = (textPred, imagePred) => {
  const hasText = Boolean(textPred && textPred.hazard && textPred.confidence !== null && textPred.confidence !== undefined);
  const hasImage = Boolean(
    imagePred &&
      imagePred.hazard &&
      !imagePred.isUnknown &&
      imagePred.confidence !== null &&
      imagePred.confidence !== undefined
  );

  if (!hasText && !hasImage) {
    return { score: null, status: "UNAVAILABLE" };
  }
  if (hasText && !hasImage) {
    return { score: null, status: "TEXT_ONLY" };
  }
  if (!hasText && hasImage) {
    return { score: null, status: "IMAGE_ONLY" };
  }

  const tConf = clamp01(textPred.confidence);
  const iConf = clamp01(imagePred.confidence);

  if (textPred.hazard === imagePred.hazard) {
    // Agreement scaled by minimum confidence of both modalities
    const agreementScore = Math.min(1, 0.7 + 0.3 * Math.min(tConf, iConf));
    return { score: parseFloat(agreementScore.toFixed(2)), status: "AGREE" };
  }

  // Disagreement: if either modality has low confidence (< 0.50), treat as weak/ambiguous disagreement
  if (tConf < 0.5 || iConf < 0.5) {
    return { score: 0.45, status: "DISAGREE" };
  }

  // Both modalities are confident and disagree -> stronger disagreement signal
  return { score: 0.2, status: "DISAGREE" };
};

/**
 * Calculate multi-signal fusion confidence with weight renormalization for missing modalities
 * @param {object} signals Input signal scores [0 to 1]
 * @param {object} [customWeights] Optional weight overrides
 * @returns {object} { confidence, signals, weightsUsed, explanation }
 */
const calculateConfidence = (signals = {}, customWeights = {}) => {
  const weights = { ...BASE_WEIGHTS, ...customWeights };

  const hasText = signals.text !== null && signals.text !== undefined;
  const hasImage = signals.image !== null && signals.image !== undefined;
  const hasModalityAgreement =
    signals.modalityAgreement !== null && signals.modalityAgreement !== undefined;

  const textScore = hasText ? clamp01(signals.text) : 0;
  const imageScore = hasImage ? clamp01(signals.image) : 0;
  const modalityScore = hasModalityAgreement ? clamp01(signals.modalityAgreement) : 0.5;
  const categoryScore = clamp01(
    signals.categoryAgreement !== undefined ? signals.categoryAgreement : 0.5
  );
  const spatialScore = clamp01(
    signals.spatialAgreement !== undefined ? signals.spatialAgreement : 0.5
  );
  const temporalScore = clamp01(
    signals.temporalAgreement !== undefined ? signals.temporalAgreement : 0.5
  );
  const sourceScore = clamp01(
    signals.sourceEvidence !== undefined ? signals.sourceEvidence : 0.4
  );
  const duplicateRiskScore = clamp01(signals.duplicateRisk || 0);

  const activePositive = {
    text: hasText ? weights.text : 0,
    image: hasImage ? weights.image : 0,
    modalityAgreement: hasModalityAgreement ? weights.modalityAgreement : 0,
    categoryAgreement: weights.categoryAgreement,
    spatialAgreement: weights.spatialAgreement,
    temporalAgreement: weights.temporalAgreement,
    sourceEvidence: weights.sourceEvidence
  };

  const positiveWeightSum = Object.values(activePositive).reduce((acc, w) => acc + w, 0) || 1;
  const normalizedWeights = {};
  for (const [k, w] of Object.entries(activePositive)) {
    normalizedWeights[k] = w / positiveWeightSum;
  }

  const positiveContribution =
    normalizedWeights.text * textScore +
    normalizedWeights.image * imageScore +
    normalizedWeights.modalityAgreement * modalityScore +
    normalizedWeights.categoryAgreement * categoryScore +
    normalizedWeights.spatialAgreement * spatialScore +
    normalizedWeights.temporalAgreement * temporalScore +
    normalizedWeights.sourceEvidence * sourceScore;

  const penalty = weights.duplicateRisk * duplicateRiskScore;
  const finalConfidence = Math.max(0.1, Math.min(0.99, positiveContribution - penalty));

  const roundedConfidence = parseFloat(finalConfidence.toFixed(2));
  const activeModalities = [
    hasText ? `text(${textScore.toFixed(2)})` : "text(n/a)",
    hasImage ? `image(${imageScore.toFixed(2)})` : "image(not_provided_renormalized)",
    hasModalityAgreement ? `modality(${modalityScore.toFixed(2)})` : "modality(n/a)",
    `category(${categoryScore.toFixed(2)})`,
    `spatial(${spatialScore.toFixed(2)})`,
    `temporal(${temporalScore.toFixed(2)})`,
    `support(${sourceScore.toFixed(2)})`,
    `dupPenalty(-${penalty.toFixed(2)})`
  ];

  const explanation = `Heuristic triage score ${roundedConfidence.toFixed(2)} from ${activeModalities.join(", ")}.`;

  return {
    confidence: roundedConfidence,
    signals: {
      text: parseFloat(textScore.toFixed(2)),
      image: parseFloat(imageScore.toFixed(2)),
      modalityAgreement: parseFloat(modalityScore.toFixed(2)),
      categoryAgreement: parseFloat(categoryScore.toFixed(2)),
      spatialAgreement: parseFloat(spatialScore.toFixed(2)),
      temporalAgreement: parseFloat(temporalScore.toFixed(2)),
      sourceEvidence: parseFloat(sourceScore.toFixed(2)),
      duplicateRisk: parseFloat(duplicateRiskScore.toFixed(2))
    },
    weightsUsed: normalizedWeights,
    explanation
  };
};

module.exports = {
  calculateConfidence,
  computeModalityAgreementScore,
  BASE_WEIGHTS
};
