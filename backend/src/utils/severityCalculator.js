const { HAZARD_TYPES, SEVERITY_LEVELS } = require("../config/constants");

/**
 * Baseline risk weight by hazard type
 */
const HAZARD_BASE_SEVERITY = {
  [HAZARD_TYPES.CYCLONE_STORM]: 3.5,
  [HAZARD_TYPES.OIL_SPILL]: 3.2,
  [HAZARD_TYPES.FLOOD_HIGH_WATER]: 3.0,
  [HAZARD_TYPES.SHIP_INCIDENT]: 2.8,
  [HAZARD_TYPES.HARMFUL_ALGAL_BLOOM]: 2.5,
  [HAZARD_TYPES.DEAD_MARINE_LIFE]: 2.2,
  [HAZARD_TYPES.PLASTIC_POLLUTION]: 1.8,
  [HAZARD_TYPES.OTHER]: 1.5
};

/**
 * Rule-based severity thresholds
 */
const SEVERITY_THRESHOLDS = {
  CRITICAL: 4.8,
  HIGH: 3.4,
  MEDIUM: 2.2
};

/**
 * Compute rule-based triage severity level and human-readable explanation.
 * Depends on hazard type risk weight, independent report corroboration (never duplicates),
 * spatial spread, incident duration, available media evidence, and confidence.
 *
 * @param {object} params
 * @returns {{ severity: string, score: number, reason: string }}
 */
const calculateSeverityWithDetails = ({
  hazardType = HAZARD_TYPES.OTHER,
  confidence = 0.5,
  sourceCount = 1,
  spatialSpreadMeters = 0,
  durationHours = 0,
  evidenceCount = 0
} = {}) => {
  const baseWeight = HAZARD_BASE_SEVERITY[hazardType] || 1.5;

  // Independent corroboration bonus (capped at +2.0 for 6+ independent sources)
  const effectiveSources = Math.max(1, Number(sourceCount) || 1);
  const corroborationBonus = Math.min(2.0, (effectiveSources - 1) * 0.4);

  // Spatial spread bonus (wider affected coastline increases urgency)
  let spreadBonus = 0;
  if (spatialSpreadMeters >= 2500) {
    spreadBonus = 0.5;
  } else if (spatialSpreadMeters >= 1000) {
    spreadBonus = 0.35;
  }

  // Persistence / duration bonus (ongoing multi-hour incident)
  let durationBonus = 0;
  if (durationHours >= 12) {
    durationBonus = 0.35;
  } else if (durationHours >= 3) {
    durationBonus = 0.2;
  }

  // Visual/media evidence bonus (capped at +0.25)
  const evidenceBonus = evidenceCount > 0 ? Math.min(0.25, evidenceCount * 0.1) : 0;

  // Confidence modulates within [0.70, 1.05] so confidence alone never dictates severity
  const boundedConf = Math.max(0, Math.min(1, Number.isFinite(confidence) ? confidence : 0.5));
  const confidenceFactor = 0.70 + 0.35 * boundedConf;

  const totalScore = parseFloat(
    ((baseWeight + corroborationBonus + spreadBonus + durationBonus + evidenceBonus) * confidenceFactor).toFixed(3)
  );

  let severity = SEVERITY_LEVELS.LOW;
  if (totalScore >= SEVERITY_THRESHOLDS.CRITICAL) {
    severity = SEVERITY_LEVELS.CRITICAL;
  } else if (totalScore >= SEVERITY_THRESHOLDS.HIGH) {
    severity = SEVERITY_LEVELS.HIGH;
  } else if (totalScore >= SEVERITY_THRESHOLDS.MEDIUM) {
    severity = SEVERITY_LEVELS.MEDIUM;
  }

  const reason = `Severity ${severity} (score ${totalScore}): hazardBase=${baseWeight}, independentSources=${effectiveSources}(+${corroborationBonus.toFixed(2)}), spread=${Math.round(spatialSpreadMeters)}m(+${spreadBonus.toFixed(2)}), duration=${durationHours.toFixed(1)}h(+${durationBonus.toFixed(2)}), evidence=${evidenceCount}(+${evidenceBonus.toFixed(2)}), confFactor=${confidenceFactor.toFixed(2)}.`;

  return { severity, score: totalScore, reason };
};

/**
 * Backward-compatible helper returning only the severity enum string.
 */
const calculateSeverity = (params = {}) => {
  return calculateSeverityWithDetails(params).severity;
};

module.exports = {
  calculateSeverity,
  calculateSeverityWithDetails,
  HAZARD_BASE_SEVERITY,
  SEVERITY_THRESHOLDS
};
