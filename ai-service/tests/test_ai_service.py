import base64
import csv
import os
import sys

import numpy as np
import pytest
from fastapi import HTTPException

AI_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if AI_DIR not in sys.path:
    sys.path.insert(0, AI_DIR)

import app as ai_app  # noqa: E402


def _load_real_sample_b64(label: str) -> str:
    splits_csv = os.path.join(AI_DIR, "data", "splits", "test.csv")
    with open(splits_csv, "r", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            if row["label"] == label:
                img_path = os.path.join(AI_DIR, row["relative_path"])
                with open(img_path, "rb") as img_f:
                    return base64.b64encode(img_f.read()).decode("ascii")
    raise FileNotFoundError(f"No test image found for {label}")


@pytest.fixture(autouse=True)
def ensure_models_loaded():
    ai_app.load_models()
    yield
    ai_app.load_models()


def test_1_model_loading_and_health():
    res = ai_app.health_check()
    assert res["status"] == "healthy"
    assert res["models"]["textClassifierLoaded"] is True
    assert res["models"]["imageClassifierLoaded"] is True


def test_2_text_prediction():
    req = ai_app.TextPredictionRequest(text="Thick black crude oil slick floating along the shoreline")
    res = ai_app.predict_text(req)
    assert res["success"] is True
    assert res["prediction"]["hazard"] == "OIL_SPILL"
    assert 0.0 <= res["prediction"]["confidence"] <= 1.0


def test_3_image_prediction_with_real_photo():
    b64 = _load_real_sample_b64("OIL_SPILL")
    req = ai_app.ImagePredictionRequest(imageBase64=b64)
    res = ai_app.predict_image(req)
    assert res["success"] is True
    assert "probabilities" in res["prediction"]
    assert len(res["prediction"]["probabilities"]) == 8


def test_4_all_eight_class_mappings():
    expected = {
        "OIL_SPILL",
        "PLASTIC_POLLUTION",
        "DEAD_MARINE_LIFE",
        "HARMFUL_ALGAL_BLOOM",
        "FLOOD_HIGH_WATER",
        "CYCLONE_STORM",
        "SHIP_INCIDENT",
        "OTHER",
    }
    assert set(ai_app.HAZARD_CLASSES) == expected
    assert set(ai_app.text_model.classes_) == expected
    assert set(ai_app.image_classes) == expected


def test_5_invalid_image_input():
    with pytest.raises(HTTPException) as exc1:
        ai_app.predict_image(ai_app.ImagePredictionRequest())
    assert exc1.value.status_code == 400

    with pytest.raises(HTTPException) as exc2:
        ai_app.predict_image(ai_app.ImagePredictionRequest(imageBase64="not_valid_base64!!!"))
    assert exc2.value.status_code == 400

    with pytest.raises(HTTPException) as exc3:
        ai_app.predict_image(ai_app.ImagePredictionRequest(imageUrl="ftp://example.com/a.jpg"))
    assert exc3.value.status_code == 400


def test_6_corrupted_image():
    bad_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\ncorrupted_bytes_here").decode("ascii")
    with pytest.raises(HTTPException) as exc:
        ai_app.predict_image(ai_app.ImagePredictionRequest(imageBase64=bad_b64))
    assert exc.value.status_code == 400


def test_7_unsupported_format():
    svg_b64 = base64.b64encode(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>").decode("ascii")
    with pytest.raises(HTTPException) as exc:
        ai_app.predict_image(ai_app.ImagePredictionRequest(imageBase64=svg_b64))
    assert exc.value.status_code == 400


def test_8_low_confidence_unknown_rejection():
    # Force high confidence threshold to verify OOD/unknown rejection logic
    orig_thresh = ai_app.image_conf_threshold
    try:
        ai_app.image_conf_threshold = 0.9999
        b64 = _load_real_sample_b64("OTHER")
        res = ai_app.predict_image(ai_app.ImagePredictionRequest(imageBase64=b64))
        assert res["prediction"]["isUnknown"] is True
        assert res["prediction"]["hazard"] is None
    finally:
        ai_app.image_conf_threshold = orig_thresh


def test_9_hard_negative_images_inference():
    hard_dir = os.path.join(AI_DIR, "data", "hard_negatives")
    files = sorted(os.listdir(hard_dir))[:5]
    assert len(files) > 0
    for fname in files:
        with open(os.path.join(hard_dir, fname), "rb") as f:
            b64 = base64.b64encode(f.read()).decode("ascii")
        res = ai_app.predict_image(ai_app.ImagePredictionRequest(imageBase64=b64))
        assert res["success"] is True
        assert "isUnknown" in res["prediction"]


def test_10_multimodal_inference_text_only_and_disagreement():
    # Text-only
    res_text = ai_app.predict_multimodal(
        ai_app.MultimodalPredictionRequest(text="Severe cyclonic winds and storm surge hitting coast")
    )
    assert res_text["prediction"]["modalityAgreement"] == "TEXT_ONLY"
    assert res_text["prediction"]["hazard"] == "CYCLONE_STORM"

    # Multimodal with image
    b64 = _load_real_sample_b64("OIL_SPILL")
    res_mm = ai_app.predict_multimodal(
        ai_app.MultimodalPredictionRequest(
            text="Hundreds of plastic bottles piled along the shoreline",
            images=[ai_app.ImageItem(filename="test.jpg", contentBase64=b64)],
        )
    )
    assert res_mm["success"] is True
    assert res_mm["prediction"]["modalityAgreement"] in ("AGREE", "DISAGREE", "TEXT_ONLY")
    assert len(res_mm["prediction"]["imagePredictions"]) == 1


def test_11_and_12_missing_model_files_and_unavailable_responses(monkeypatch):
    # Disable text model only -> image still works, text returns 503
    monkeypatch.setattr(ai_app, "TEXT_MODEL_PATH", os.path.join(AI_DIR, "models", "missing_text.joblib"))
    ai_app.load_text_model()
    assert ai_app.text_model is None
    with pytest.raises(HTTPException) as exc_text:
        ai_app.predict_text(ai_app.TextPredictionRequest(text="oil spill"))
    assert exc_text.value.status_code == 503

    b64 = _load_real_sample_b64("OIL_SPILL")
    img_res = ai_app.predict_image(ai_app.ImagePredictionRequest(imageBase64=b64))
    assert img_res["success"] is True

    # Disable image model too -> multimodal returns 503
    monkeypatch.setattr(ai_app, "IMAGE_MODEL_PATH", os.path.join(AI_DIR, "models", "missing_img.pt"))
    ai_app.load_image_model()
    assert ai_app.image_model is None
    with pytest.raises(HTTPException) as exc_mm:
        ai_app.predict_multimodal(
            ai_app.MultimodalPredictionRequest(
                text="oil spill",
                images=[ai_app.ImageItem(filename="a.jpg", contentBase64=b64)],
            )
        )
    assert exc_mm.value.status_code == 503


def test_13_multiple_image_processing_with_partial_error():
    b64_1 = _load_real_sample_b64("OIL_SPILL")
    b64_2 = _load_real_sample_b64("SHIP_INCIDENT")
    bad_b64 = base64.b64encode(b"invalid_image").decode("ascii")

    res = ai_app.predict_multimodal(
        ai_app.MultimodalPredictionRequest(
            text="Oil slick leaking from grounded ship near harbour",
            images=[
                ai_app.ImageItem(filename="img1.jpg", contentBase64=b64_1),
                ai_app.ImageItem(filename="img2.jpg", contentBase64=b64_2),
                ai_app.ImageItem(filename="bad.jpg", contentBase64=bad_b64),
            ],
        )
    )
    preds = res["prediction"]["imagePredictions"]
    assert len(preds) == 3
    assert preds[0]["error"] is None
    assert preds[1]["error"] is None
    assert preds[2]["error"] is not None
