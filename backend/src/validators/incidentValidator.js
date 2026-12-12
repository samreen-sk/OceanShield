const { INCIDENT_STATUS, SEVERITY_LEVELS } = require("../config/constants");
const { errorResponse } = require("../utils/apiResponse");

/**
 * Central state-transition resolver for Incident operational status & verificationStatus.
 * Guarantees no inconsistent combinations and ensures verifiedBy/verifiedAt are only set
 * when an incident is genuinely VERIFIED.
 *
 * @param {object} currentIncident Existing Incident document
 * @param {object} payload { status?, verificationStatus? }
 * @returns {{ valid: boolean, error?: string, nextStatus?: string, nextVerificationStatus?: string, setVerifiedMeta?: boolean, clearVerifiedMeta?: boolean }}
 */
const resolveIncidentTransition = (currentIncident, { status, verificationStatus } = {}) => {
  const curStatus = currentIncident.status;
  const curVerif = currentIncident.verificationStatus;

  // Cannot verify and resolve in the exact same step
  if (verificationStatus === "VERIFIED" && status === INCIDENT_STATUS.RESOLVED) {
    return {
      valid: false,
      error:
        "Verified incidents cannot be automatically marked RESOLVED. Verify first (UNDER_REVIEW/IN_PROGRESS), then resolve as a separate action."
    };
  }

  // Resolving requires the incident to already be VERIFIED
  if (status === INCIDENT_STATUS.RESOLVED && curVerif !== "VERIFIED") {
    return {
      valid: false,
      error: "Only a VERIFIED incident can be transitioned to RESOLVED"
    };
  }

  // Case 1: verificationStatus explicitly provided
  if (verificationStatus) {
    if (verificationStatus === "PENDING") {
      if (status && status !== INCIDENT_STATUS.DETECTED) {
        return {
          valid: false,
          error: "A PENDING verification incident must have operational status DETECTED"
        };
      }
      return {
        valid: true,
        nextStatus: INCIDENT_STATUS.DETECTED,
        nextVerificationStatus: "PENDING",
        clearVerifiedMeta: true
      };
    }

    if (verificationStatus === "REJECTED") {
      if (status && status !== INCIDENT_STATUS.REJECTED) {
        return {
          valid: false,
          error: "A REJECTED verification incident must have operational status REJECTED"
        };
      }
      return {
        valid: true,
        nextStatus: INCIDENT_STATUS.REJECTED,
        nextVerificationStatus: "REJECTED",
        clearVerifiedMeta: true
      };
    }

    if (verificationStatus === "VERIFIED") {
      if (status === INCIDENT_STATUS.DETECTED || status === INCIDENT_STATUS.REJECTED) {
        return {
          valid: false,
          error: `Verified incident cannot have status '${status}'`
        };
      }
      const allowedVerifiedStatuses = [
        INCIDENT_STATUS.UNDER_REVIEW,
        INCIDENT_STATUS.IN_PROGRESS,
        INCIDENT_STATUS.VERIFIED
      ];
      const nextStatus =
        status && allowedVerifiedStatuses.includes(status)
          ? status
          : INCIDENT_STATUS.UNDER_REVIEW;

      return {
        valid: true,
        nextStatus,
        nextVerificationStatus: "VERIFIED",
        setVerifiedMeta: true
      };
    }
  }

  // Case 2: Only operational status provided (keep verificationStatus consistent)
  if (status) {
    if (status === INCIDENT_STATUS.REJECTED) {
      return {
        valid: true,
        nextStatus: INCIDENT_STATUS.REJECTED,
        nextVerificationStatus: "REJECTED",
        clearVerifiedMeta: true
      };
    }

    if (status === INCIDENT_STATUS.DETECTED) {
      return {
        valid: true,
        nextStatus: INCIDENT_STATUS.DETECTED,
        nextVerificationStatus: "PENDING",
        clearVerifiedMeta: true
      };
    }

    if (
      [
        INCIDENT_STATUS.UNDER_REVIEW,
        INCIDENT_STATUS.IN_PROGRESS,
        INCIDENT_STATUS.VERIFIED,
        INCIDENT_STATUS.RESOLVED
      ].includes(status)
    ) {
      if (curVerif !== "VERIFIED") {
        return {
          valid: false,
          error: `Cannot transition to '${status}' while verificationStatus is '${curVerif}'. Verify the incident first.`
        };
      }
      return {
        valid: true,
        nextStatus: status,
        nextVerificationStatus: curVerif
      };
    }
  }

  // Case 3: Neither status nor verificationStatus changed (e.g. severity override only)
  return {
    valid: true,
    nextStatus: curStatus,
    nextVerificationStatus: curVerif
  };
};

/**
 * Validate incident status / verification / severity update payload
 */
const validateIncidentStatusUpdate = (req, res, next) => {
  const { status, verificationStatus, severity } = req.body;
  const errors = [];

  if (status && !Object.values(INCIDENT_STATUS).includes(status)) {
    errors.push({
      field: "status",
      message: `Invalid status. Permitted: ${Object.values(INCIDENT_STATUS).join(", ")}`
    });
  }

  if (verificationStatus && !["PENDING", "VERIFIED", "REJECTED"].includes(verificationStatus)) {
    errors.push({
      field: "verificationStatus",
      message: "verificationStatus must be PENDING, VERIFIED, or REJECTED"
    });
  }

  if (severity && !Object.values(SEVERITY_LEVELS).includes(severity)) {
    errors.push({
      field: "severity",
      message: `Invalid severity. Permitted: ${Object.values(SEVERITY_LEVELS).join(", ")}`
    });
  }

  if (!status && !verificationStatus && !severity) {
    errors.push({
      field: "general",
      message: "At least one field (status, verificationStatus, or severity) must be provided for update"
    });
  }

  if (errors.length > 0) {
    return errorResponse(res, "Validation failed", 400, errors);
  }

  next();
};

module.exports = {
  validateIncidentStatusUpdate,
  resolveIncidentTransition
};
