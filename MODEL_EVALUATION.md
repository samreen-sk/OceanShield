# OceanShield AI Model Evaluation Report

**Evaluation Date:** 2026-12-11  
**Note:** All metrics below are actual, unfabricated measurements from held-out stratified 20% test splits (`random_state=42`).

---

## 1. Text Hazard Classifier (`ai-service/train_text_model.py`)

- **Architecture:** `FeatureUnion` (`TfidfVectorizer` word 1–2 n-grams + `TfidfVectorizer` `char_wb` 3–5 n-grams, `sublinear_tf=True`) + `LogisticRegression(C=5.0, class_weight="balanced")`
- **Dataset:** 240 curated coastal hazard descriptions (30 per class × 8 classes; 192 train / 48 test)

### Overall Held-Out Test Metrics
- **Accuracy:** `0.7083` (70.83%)
- **Macro Precision:** `0.7614`
- **Macro Recall:** `0.7083`
- **Macro F1:** `0.6849`

### Per-Class Performance (`support = 6` per class)

| Class | Precision | Recall | F1-Score |
|---|---|---|---|
| `OIL_SPILL` | 0.5556 | 0.8333 | 0.6667 |
| `PLASTIC_POLLUTION` | 0.7143 | 0.8333 | 0.7692 |
| `DEAD_MARINE_LIFE` | 0.8333 | 0.8333 | 0.8333 |
| `FLOOD_HIGH_WATER` | 0.6667 | 1.0000 | 0.8000 |
| `CYCLONE_STORM` | 1.0000 | 0.8333 | 0.9091 |
| `HARMFUL_ALGAL_BLOOM` | 0.7500 | 0.5000 | 0.6000 |
| `SHIP_INCIDENT` | 0.5714 | 0.6667 | 0.6154 |
| `OTHER` | 1.0000 | 0.1667 | 0.2857 |

### Confusion Matrix (Rows = Actual, Cols = Predicted; Order = `HAZARD_CLASSES`)
```text
[[5, 0, 0, 0, 0, 1, 0, 0],   # OIL_SPILL
 [0, 5, 0, 0, 0, 0, 1, 0],   # PLASTIC_POLLUTION
 [0, 0, 5, 0, 0, 0, 1, 0],   # DEAD_MARINE_LIFE
 [0, 0, 0, 6, 0, 0, 0, 0],   # FLOOD_HIGH_WATER
 [0, 0, 0, 1, 5, 0, 0, 0],   # CYCLONE_STORM
 [2, 0, 1, 0, 0, 3, 0, 0],   # HARMFUL_ALGAL_BLOOM
 [2, 0, 0, 0, 0, 0, 4, 0],   # SHIP_INCIDENT
 [0, 2, 0, 2, 0, 0, 1, 1]]   # OTHER
```

### Limitations
- `OTHER` has low recall (`0.1667`) because diverse miscellaneous hazards share vocabulary with specific classes (`PLASTIC_POLLUTION`, `FLOOD_HIGH_WATER`, `SHIP_INCIDENT`). Expanding real citizen-reported training samples will improve generalization.

---

## 2. Image Hazard Classifier (`ai-service/train_image_model.py`)

- **Architecture:** Pretrained `MobileNetV3-Small` (`MobileNet_V3_Small_Weights.DEFAULT`, frozen 576-dim feature extractor) + `LogisticRegression(C=1.0, class_weight="balanced")`
- **Classes:** `OIL_SPILL`, `PLASTIC_POLLUTION`, `DEAD_MARINE_LIFE`, `OTHER`
- **Dataset:** 240 locally generated 224×224 RGB PNG images (60 per class; 192 train / 48 test)

### Overall Held-Out Test Metrics
- **Accuracy:** `1.0000`
- **Macro Precision:** `1.0000`
- **Macro Recall:** `1.0000`
- **Macro F1:** `1.0000`

### Confusion Matrix (Rows = Actual, Cols = Predicted)
```text
[[12,  0,  0,  0],  # OIL_SPILL
 [ 0, 12,  0,  0],  # PLASTIC_POLLUTION
 [ 0,  0, 12,  0],  # DEAD_MARINE_LIFE
 [ 0,  0,  0, 12]]  # OTHER
```

### Important Limitation
- The `1.0000` score reflects separation on the locally generated 240-image pixel dataset and **does not** represent real-world coastal photography accuracy. Fine-tuning on real-world labeled marine hazard photographs (e.g., MADOS/LADOS or field citizen photos) is required before relying on vision scores in production.
