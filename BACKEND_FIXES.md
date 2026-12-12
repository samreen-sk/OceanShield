# OceanShield Backend Fixes & Changes

**Date:** 2026-12-11

---

## Summary of Implemented Fixes by File

### Security, Config & Architecture
- **`backend/src/config/env.js` & `backend/.env.example`**: Removed duplicate `dotenv.config()` and `MONGO_URI PREFIX` console logs; removed SMTP/Redis variables; added `MONGO_URI_TEST` and `ALLOW_DEMO_SEED`; added production startup rejection for weak/default JWT secrets (`< 32` chars).
- **`backend/src/config/constants.js`**: Removed notification constants; added `USER_LOGGED_OUT`, `TOKEN_REFRESHED`, `TOKEN_REUSE_DETECTED`, `INCIDENT_SEVERITY_OVERRIDDEN`, `REPORT_RECOVERY_RETRIED`.
- **`backend/src/app.js`**: Removed notification routes; added `app.set("trust proxy", 1)`; added recursive NoSQL operator sanitization middleware stripping `$` and `.` keys from `req.body`, `req.query`, `req.params`.
- **`backend/src/utils/auditLogger.js` & `backend/src/models/auditLogModel.js`**: Added `extractSanitizedIp` using `req.ip` and IPv4-mapped IPv6 stripping; removed `"NOTIFICATION"` from `entityType`.

### Authentication & RBAC
- **`backend/src/models/userModel.js`**: Added `refreshTokens` subdocument array (`tokenHash`, `familyId`, `expiresAt`, `createdAt`, `select: false`).
- **`backend/src/utils/generateToken.js`**: Added `jti`, `familyId`, and SHA-256 `hashToken()` helper.
- **`backend/src/controllers/authController.js`**: Implemented refresh-token rotation, token-family reuse detection (invalidating the family on replay), and `POST /api/v1/auth/logout` revocation.
- **`backend/src/middleware/authMiddleware.js`**: Added `optionalAuthenticate` for public/admin dual-projection endpoints.

### Reports, Uploads & MongoDB
- **`backend/src/middleware/uploadMiddleware.js`**: Added magic-byte signature validation (`hasValidMagicBytes`, `validateUploadedSignatures`) for JPEG, PNG, WEBP, MP4, and WEBM, plus `cleanupUploadedFiles` and `removeStoredFile`.
- **`backend/src/validators/reportValidator.js`**: Added orphan file cleanup on validation failure.
- **`backend/src/controllers/reportController.js` & `backend/src/routes/reportRoutes.js`**: Added DB-failure upload cleanup, owner edit-status lock (`PENDING`/`PROCESSING` only), `DELETE /api/v1/reports/:id` with media cleanup, and `optionalAuthenticate` on read routes.
- **`backend/src/config/db.js`**: Added `ensureGeospatialIndexes()` to synchronize `2dsphere` indexes on `Report` and `Incident`.

### Genuine AI Classification
- **`ai-service/train_text_model.py`**: Trained `TfidfVectorizer` (word 1–2 n-grams + char_wb 3–5 n-grams) + `LogisticRegression` across all 8 hazard classes.
- **`ai-service/train_image_model.py`**: Trained `MobileNetV3-Small` (ImageNet pretrained frozen backbone) + `LogisticRegression` head across `OIL_SPILL`, `PLASTIC_POLLUTION`, `DEAD_MARINE_LIFE`, `OTHER` using actual RGB pixels.
- **`ai-service/app.py`**: Replaced keyword/URL heuristics with real loaded `.joblib` + PyTorch MobileNetV3 inference; validates image bytes with Pillow (`400` on invalid/corrupted images).
- **`backend/src/services/aiService.js`**: Removed keyword fallback classifier; passes local `imagePath` + `imageUrl` and gracefully handles AI service unavailability without fabricating predictions.

### Duplicate Detection, Confidence, Severity & Incidents
- **`backend/src/utils/duplicateDetector.js`**: Replaced Jaccard overlap with TF-IDF cosine similarity (`computeTfidfCosineSimilarity`), hazard category compatibility (`getHazardCompatibility`), `REJECTED` report exclusion, and separate `independentSupportCount`.
- **`backend/src/utils/confidenceCalculator.js`**: Implemented weight renormalization when image evidence is absent and generated `explanation` strings.
- **`backend/src/utils/severityCalculator.js`**: Removed `socialCount`; implemented rule-based severity using hazard base weight, independent `sourceCount`, spatial spread, and bounded confidence factor.
- **`backend/src/services/incidentService.js`**: Added per-hazard clustering mutex (`withClusterLock`), excluded duplicate reports from `sourceCount`, and preserved `severityOverriddenByAdmin`.
- **`backend/src/controllers/incidentController.js`**: Enforced `PENDING→DETECTED`, `VERIFIED→UNDER_REVIEW/IN_PROGRESS`, `REJECTED→REJECTED`, separate `RESOLVED` step, linked `Report` status sync, and admin severity override audit logging.
- **`backend/src/jobs/aiProcessingJob.js`**: Connected local `imagePath`, computed category/spatial/temporal agreement signals, and added `recoverStuckProcessingReports()`.

### Admin Summary, Map APIs & Synthetic Seeding
- **`backend/src/controllers/adminController.js` & `backend/src/routes/adminRoutes.js`**: Added `GET /api/v1/admin/summary` returning `incidentsAwaitingReview` directly from MongoDB `Incident` collection (`label: "Incidents (N)"`).
- **`backend/src/controllers/mapController.js` & `backend/src/routes/mapRoutes.js`**: Added `hazardType`, `severity`, `status`, `startDate`, `endDate` filters to `GET /api/v1/map/heatmap`, excluded rejected incidents, and added `GET /api/v1/map/markers`.
- **`backend/src/utils/seedData.js`**: Replaced destructive seeder with idempotent Chennai coastal seeder (`chennai-coastal-demo-v1`, `isSynthetic: true`, `ALLOW_DEMO_SEED` safeguard).
