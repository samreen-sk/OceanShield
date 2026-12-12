# OceanShield Backend Audit Report

**Audit Date:** 2026-12-11  
**Scope:** `backend/src`, `backend/tests`, `backend/package.json`, `ai-service/`

---

## 1. Confirmed Bugs & Security Findings (Pre-Fix)

| # | Area | Finding | Root Cause | Severity |
|---|---|---|---|---|
| 1 | Config / Secrets | `src/config/env.js` called `dotenv.config()` twice and logged `ENV PATH`, `ENV LOADED`, `MONGO_URI EXISTS`, and `MONGO_URI PREFIX` on every import; `.env` contained weak/default `JWT_SECRET` & `JWT_REFRESH_SECRET`. | Debug logging left in `env.js` and default dev secrets in `.env`. | High |
| 2 | Authentication | `POST /api/v1/auth/refresh` had no token persistence, rotation, or reuse detection; `POST /api/v1/auth/logout` was a no-op. | Stateless JWT refresh tokens were never stored or revoked. | High |
| 3 | Authorization / Privacy | `GET /api/v1/reports` and `GET /api/v1/reports/:id` lacked `optionalAuthenticate`, and `PATCH /api/v1/reports/:id` allowed citizens to edit `description` after `VERIFIED`/`REJECTED`/`RESOLVED`. | Missing auth middleware on read routes and missing status lock in `updateReport`. | Medium |
| 4 | File Upload | `uploadMiddleware.js` trusted client `file.mimetype` without magic-byte verification, and `reportValidator.js` / `reportController.js` left orphan files in `uploads/` on validation or DB failure. | No magic-byte header check and no cleanup hook on error paths. | High |
| 5 | AI Text & Image | `ai-service/app.py` used hardcoded keyword `if/elif` matching for text and URL substring matching (`"oil" in lower_url`) for images. | Placeholder MVP heuristics instead of trained ML models. | Critical |
| 6 | Duplicate Detection | `duplicateDetector.js` used Jaccard word overlap, did not exclude `REJECTED` reports, and `incidentService.js` inflated `incident.sourceCount` with duplicate reports. | `sourceCount = incident.reportIds.length` counted duplicates and lacked concurrency locking. | High |
| 7 | Confidence | `confidenceCalculator.js` penalized text-only reports by multiplying `weights.image * 0`; `aiProcessingJob.js` hardcoded `spatialAgreement: 0.70` and `temporalAgreement: 0.70`. | Missing weight renormalization for absent modalities. | Medium |
| 8 | Incident Workflow | `incidentController.js` did not enforce verification-to-status transitions, did not sync linked `Report` statuses, and `incidentService.js` overwrote admin severity overrides on new reports. | Missing `severityOverriddenByAdmin` flag and status transition rules. | Medium |
| 9 | Input / Proxy / Audit | `app.js` lacked `trust proxy` and NoSQL `$`/`.` key sanitization; `auditLogger.js` trusted raw `x-forwarded-for`. | Missing Express proxy & sanitization middleware. | Medium |
| 10 | Seed Script | `seedData.js` unconditionally ran `deleteMany({})` on `User`, `Report`, `Incident`, and `SocialEvidence`. | Non-idempotent destructive seeding without demo-DB safeguard. | High |

---

## 2. Removed Modules (Per Project Scope)

- **Notifications & Email:** Removed `notificationModel.js`, `notificationController.js`, `notificationRoutes.js`, `notificationService.js`, `notificationJob.js`, `scripts/createTestHighIncident.js`, and SMTP env vars. Replaced with `GET /api/v1/admin/summary` querying MongoDB `Incident` directly for awaiting-review counts.
- **Social Media:** Removed `socialEvidenceModel.js`, `socialEvidenceService.js`, `socialAnalyticsJob.js`, and `Incident.socialEvidenceCount`.
- **Docker & Unused Redis Config:** Removed `docker-compose.yml`, `backend/Dockerfile`, `ai-service/Dockerfile`, and `REDIS_URL`.
