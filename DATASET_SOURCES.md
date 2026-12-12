# OceanShield — Public Dataset Sources & Synthetic Data Documentation

**Last Verified / Retrieved Date:** 2026-12-11

---

## 1. Publicly Accessible & Legally Reusable Environmental Datasets

### 1.1 NOAA Office of Response and Restoration (OR&R) — IncidentNews Raw Data
- **Source URL:** https://incidentnews.noaa.gov/raw/index
- **License:** U.S. Federal Government Public Domain (no copyright restrictions).
- **Attribution:** National Oceanic and Atmospheric Administration (NOAA) / Office of Response and Restoration (OR&R).
- **Content:** Machine-readable CSV archives of historical oil and chemical spill responses, coordinates, and incident narratives.
- **Limitations:** Primarily U.S. coastal incidents; responder-oriented technical language rather than citizen-submitted descriptions.

### 1.2 OpenStreetMap (Overpass API) — Coastal Location Coordinates
- **Source URL:** https://overpass-turbo.eu/ (OpenStreetMap Overpass API)
- **License:** Open Database License (ODbL).
- **Attribution:** © OpenStreetMap contributors.
- **Content:** Verified geographic coordinates for Chennai coastal areas used in synthetic demo seeding:
  - **Marina Beach:** `13.0500° N, 80.2824° E`
  - **Besant Nagar / Elliot's Beach:** `13.0002° N, 80.2720° E`
  - **Ennore:** `13.2115° N, 80.3252° E`
  - **Mahabalipuram:** `12.6260° N, 80.1927° E`
- **Limitations:** Coordinate centroids represent general coastal landmarks; citizen GPS reports include realistic spatial jitter and accuracy metadata.

### 1.3 Zenodo Open-License Marine Pollution Image Datasets (Cataloged for Future Fine-Tuning)
- **Oil Spill Segmentation (Gulf of Mexico):** `https://zenodo.org` (DOI: `10.5281/zenodo.4672426`) — **CC BY 4.0**
- **Ocean Plastic Waste Detection Dataset:** `https://zenodo.org` (DOI: `10.5281/zenodo.15116216`) — **CC BY 4.0**
- **MADOS (Marine Debris and Oil Spill Dataset) & LADOS (Aerial Oil Spill Dataset):** Hosted on Zenodo (`https://zenodo.org`).
- **Download Status & Limitations:** Multi-gigabyte Zenodo satellite/UAV archives were **not** downloaded into the repository during this backend build due to size/bandwidth constraints and domain mismatch (top-down Sentinel-1/2 SAR and UAV imagery vs. ground-level smartphone citizen photos). This limitation is explicitly documented rather than fabricated.

### 1.4 Copernicus Marine Service (CMEMS) & NASA Earthdata
- **Copernicus Marine Service:** https://marine.copernicus.eu/ — EU Copernicus Open Data Policy (free registration & attribution required).
- **NASA Earthdata:** https://www.earthdata.nasa.gov/ — U.S. Federal Open Data / Public Domain (free Earthdata Login & attribution required).

---

## 2. MVP Training & Demo Datasets Created Locally

### 2.1 Text Classification Dataset (`ai-service/train_text_model.py`)
- **Size:** 240 curated coastal hazard descriptions (30 samples × 8 classes).
- **Split:** 192 train / 48 stratified test (`random_state=42`).
- **Limitations:** Curated English domain corpus; real-world multilingual coastal citizen phrasing will require continuous collection and retraining.

### 2.2 Image Classification Dataset (`ai-service/train_image_model.py`)
- **Size:** 240 locally generated 224×224 RGB PNG images (60 samples × 4 classes: `OIL_SPILL`, `PLASTIC_POLLUTION`, `DEAD_MARINE_LIFE`, `OTHER`).
- **Split:** 192 train / 48 stratified test (`random_state=42`).
- **Limitations:** Because real-world Zenodo photographic archives were not downloaded locally, the MVP MobileNetV3 transfer-learning head was trained on locally generated pixel-level visual patterns. Real-world smartphone photography requires fine-tuning on labeled field photos before production deployment.

### 2.3 Synthetic Chennai Coastal Seed (`backend/src/utils/seedData.js`)
- **Batch ID:** `chennai-coastal-demo-v1` (`isSynthetic: true` on all seeded reports and incidents).
- **Safeguards:** Idempotent; never deletes real user data or drops collections; requires `ALLOW_DEMO_SEED=true` and non-production `NODE_ENV`.
