# OceanShield Backend Test Results

**Execution Date:** 2026-12-11  
**Test Environment:** Isolated `oceanshield_test` MongoDB (`mongodb://localhost:27017/oceanshield_test`) + Live Python FastAPI AI Microservice (`http://127.0.0.1:8000`)

---

## 1. Automated Test Suite Results (`npm test`)

Command executed: `jest --runInBand --detectOpenHandles`

| Suite | Tests | Passed | Failed | Duration |
|---|---|---|---|---|
| `tests/integration.test.js` | 14 | 14 | 0 | ~4.2s |
| `tests/api.test.js` | 13 | 13 | 0 | ~1.9s |
| **Total** | **27** | **27** | **0** | **6.16s** |

### Verified Scenarios
- **Authentication & Tokens:** Citizen registration, role-escalation prevention, duplicate email rejection (`409`), invalid password rejection (`401`), refresh-token rotation, refresh-token reuse detection & family invalidation (`401`), logout revocation (`401` on subsequent refresh).
- **RBAC & Privacy:** Unauthenticated rejection (`401`), Citizen accessing `/api/v1/admin/analytics` (`403`), public report responses masking reporter `email`.
- **Report Uploads & Validation:** `2dsphere` index presence on `Report` and `Incident`, invalid GPS rejection (`400`) with orphan file cleanup, spoofed PNG magic-byte rejection (`400`) with file deletion, valid PNG upload + GeoJSON `[lng, lat]` persistence, cross-user edit rejection (`403`).
- **AI & Processing Pipeline:** Live Node → FastAPI `/predict/multimodal` & `/predict/text` calls; TF-IDF cosine similarity; weight-renormalized confidence without image penalty; duplicate detection excluding `sourceCount` inflation; independent corroboration incrementing `sourceCount`; recovery of reports stuck in `PROCESSING`.
- **Incident Management & Admin Summary:** `GET /api/v1/admin/summary` (`incidentsAwaitingReview: 1`, `"Incidents (1)"`), rejection of simultaneous `VERIFIED + RESOLVED` (`400`), `VERIFIED -> UNDER_REVIEW` transition, admin severity override preservation, separate `RESOLVED` transition.
- **Map & Seeding:** Filtered `GET /api/v1/map/heatmap` & `GET /api/v1/map/markers`, idempotent Chennai coastal seed (`8` reports, `4` incidents, `isSynthetic: true`) preserving existing real users.

---

## 2. Python AI Microservice Direct Verification

- **`train_text_model.py`**: `PASSED` — Trained TF-IDF + LogisticRegression on 240 samples; saved `models/text_classifier.joblib` and `models/text_metrics.json`.
- **`train_image_model.py`**: `PASSED` — Trained MobileNetV3-Small + LogisticRegression head on 240 RGB PNG images; saved `models/image_classifier_head.joblib` and `models/image_metrics.json`.
- **Direct FastAPI Endpoint Checks (`app.py`)**: `PASSED` — `/health` (`textClassifierLoaded: True`, `imageClassifierLoaded: True`), `/predict/text` (`OIL_SPILL`, `0.8695`), `/predict/image` (`OIL_SPILL`, `0.9923`), `/predict/multimodal` (`PLASTIC_POLLUTION`, `0.99`), invalid image file rejected with HTTP `400`.
