import base64
import binascii
import io
import math
import os
from contextlib import asynccontextmanager
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse

import joblib
import numpy as np
import requests
import torch
import torch.nn as nn
import uvicorn
from fastapi import FastAPI, HTTPException
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel
from torchvision import models, transforms

HAZARD_CLASSES = [
    "OIL_SPILL",
    "PLASTIC_POLLUTION",
    "DEAD_MARINE_LIFE",
    "HARMFUL_ALGAL_BLOOM",
    "FLOOD_HIGH_WATER",
    "CYCLONE_STORM",
    "SHIP_INCIDENT",
    "OTHER",
]

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
TEXT_MODEL_PATH = os.path.join(BASE_DIR, "models", "text_classifier.joblib")
IMAGE_MODEL_PATH = os.path.join(BASE_DIR, "models", "image_classifier.pt")

TEXT_MODEL_VERSION = "text-tfidf-logreg-v2.0.0"
DEFAULT_IMAGE_MODEL_VERSION = "mobilenetv3-real-v1.0.0"
FUSION_VERSION = "multimodal-fusion-v2.0.0"
MAX_IMAGE_BYTES = 15 * 1024 * 1024

text_model = None
text_load_error: Optional[str] = None

image_model: Optional[nn.Module] = None
image_classes: List[str] = list(HAZARD_CLASSES)
image_preprocess = None
image_model_version: str = DEFAULT_IMAGE_MODEL_VERSION
image_conf_threshold: float = 0.42
image_entropy_threshold: float = 0.88
image_experimental: bool = True
image_load_error: Optional[str] = None


def _build_eval_preprocess():
    return transforms.Compose(
        [
            transforms.Resize(256, interpolation=transforms.InterpolationMode.BILINEAR),
            transforms.CenterCrop(224),
            transforms.ToTensor(),
            transforms.Normalize(mean=[0.485, 0.456, 0.406], std=[0.229, 0.224, 0.225]),
        ]
    )


def load_text_model():
    global text_model, text_load_error
    try:
        if not os.path.isfile(TEXT_MODEL_PATH):
            text_model = None
            text_load_error = f"Text model file not found at {TEXT_MODEL_PATH}"
            return
        text_model = joblib.load(TEXT_MODEL_PATH)
        text_load_error = None
    except Exception as exc:
        text_model = None
        text_load_error = f"Failed to load text model: {exc}"


def load_image_model():
    global image_model, image_classes, image_preprocess, image_model_version
    global image_conf_threshold, image_entropy_threshold, image_experimental, image_load_error

    try:
        if not os.path.isfile(IMAGE_MODEL_PATH):
            image_model = None
            image_load_error = f"Image model checkpoint not found at {IMAGE_MODEL_PATH}"
            return

        ckpt = torch.load(IMAGE_MODEL_PATH, map_location="cpu", weights_only=False)
        classes = ckpt.get("classes", HAZARD_CLASSES)
        arch = models.mobilenet_v3_small(weights=None)
        in_features = arch.classifier[-1].in_features
        arch.classifier[-1] = nn.Linear(in_features, len(classes))
        arch.load_state_dict(ckpt["state_dict"])
        arch.eval()

        image_model = arch
        image_classes = list(classes)
        image_preprocess = _build_eval_preprocess()
        image_model_version = ckpt.get("model_version", DEFAULT_IMAGE_MODEL_VERSION)
        image_conf_threshold = float(ckpt.get("confidence_threshold", 0.42))
        image_entropy_threshold = float(ckpt.get("max_entropy_ratio", 0.88))
        image_experimental = bool(ckpt.get("experimental", True))
        image_load_error = None
    except Exception as exc:
        image_model = None
        image_load_error = f"Failed to load image model: {exc}"


def load_models():
    load_text_model()
    load_image_model()


@asynccontextmanager
async def lifespan(app_instance: FastAPI):
    load_models()
    yield


app = FastAPI(
    title="OceanShield AI Inference Microservice",
    description="TF-IDF + LogisticRegression text classifier and MobileNetV3 real-image hazard classifier",
    version="2.1.0",
    lifespan=lifespan,
)


class TextPredictionRequest(BaseModel):
    text: str


class ImageItem(BaseModel):
    filename: Optional[str] = None
    url: Optional[str] = None
    contentBase64: Optional[str] = None


class ImagePredictionRequest(BaseModel):
    imageUrl: Optional[str] = None
    imagePath: Optional[str] = None
    imageBase64: Optional[str] = None


class MultimodalPredictionRequest(BaseModel):
    text: str
    imageUrl: Optional[str] = None
    imagePath: Optional[str] = None
    imageBase64: Optional[str] = None
    images: Optional[List[ImageItem]] = None


class PredictionResponse(BaseModel):
    success: bool
    modelVersion: Optional[Dict] = None
    prediction: Dict


def _decode_image_bytes(raw_bytes: bytes) -> Image.Image:
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Image payload is empty")
    if len(raw_bytes) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=400, detail="Image exceeds 15MB maximum allowed size")
    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            img.verify()
        with Image.open(io.BytesIO(raw_bytes)) as img2:
            return img2.convert("RGB")
    except (UnidentifiedImageError, OSError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid or corrupted image data: {exc}")


def _load_image_from_request(
    image_url: Optional[str] = None,
    image_path: Optional[str] = None,
    image_base64: Optional[str] = None,
) -> Image.Image:
    # 1. Prefer direct base64 bytes (works across containers/machines without shared disk)
    if image_base64:
        try:
            payload = image_base64.split(",", 1)[-1] if "," in image_base64 else image_base64
            raw = base64.b64decode(payload, validate=True)
            return _decode_image_bytes(raw)
        except (binascii.Error, ValueError) as exc:
            raise HTTPException(status_code=400, detail=f"Invalid base64 image payload: {exc}")

    # 2. Local file path (optional local dev shortcut)
    if image_path:
        if not os.path.isfile(image_path):
            raise HTTPException(status_code=400, detail="Provided imagePath does not exist")
        with open(image_path, "rb") as f:
            return _decode_image_bytes(f.read())

    # 3. HTTP/HTTPS URL
    if image_url:
        parsed = urlparse(image_url)
        if parsed.scheme not in ("http", "https"):
            raise HTTPException(status_code=400, detail="imageUrl must use http or https scheme")
        try:
            resp = requests.get(image_url, timeout=6)
            resp.raise_for_status()
            return _decode_image_bytes(resp.content)
        except requests.RequestException as exc:
            raise HTTPException(status_code=400, detail=f"Unable to fetch imageUrl: {exc}")

    raise HTTPException(status_code=400, detail="One of imageBase64, imagePath, or imageUrl is required")


def _as_float(val: Any, default: float = 0.0) -> float:
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return float(val)
    return default


def _compute_entropy_ratio(probs: np.ndarray) -> float:
    p = np.clip(probs, 1e-12, 1.0)
    ent = -float(np.sum(p * np.log(p)))
    max_ent = math.log(len(probs))
    return ent / max_ent if max_ent > 0 else 0.0


def _infer_single_image(rgb_image: Image.Image) -> Dict:
    if image_model is None or image_preprocess is None:
        raise HTTPException(status_code=503, detail=image_load_error or "Image classifier unavailable")

    with torch.no_grad():
        tensor = image_preprocess(rgb_image).unsqueeze(0)
        logits = image_model(tensor)
        probs_arr = np.asarray(
            torch.softmax(logits, dim=1).squeeze(0).cpu().tolist(),
            dtype=np.float64,
        )

    probabilities = {cls: round(float(p), 4) for cls, p in zip(image_classes, probs_arr)}
    best_idx = int(np.argmax(probs_arr))
    best_hazard = image_classes[best_idx]
    confidence = round(float(probs_arr[best_idx]), 4)
    entropy_ratio = round(_compute_entropy_ratio(probs_arr), 4)

    is_unknown = confidence < image_conf_threshold or entropy_ratio > image_entropy_threshold

    return {
        "hazard": None if is_unknown else best_hazard,
        "rawTopHazard": best_hazard,
        "confidence": confidence,
        "entropyRatio": entropy_ratio,
        "isUnknown": is_unknown,
        "experimental": image_experimental,
        "probabilities": probabilities,
        "modelVersion": image_model_version,
    }


def _aggregate_image_predictions(per_image_results: List[Dict]) -> Optional[Dict]:
    valid = [r for r in per_image_results if not r.get("error") and r.get("hazard") and not r.get("isUnknown")]
    if not valid:
        # Return first non-error result (e.g. unknown) if any existed, else first error
        non_err = [r for r in per_image_results if not r.get("error")]
        return non_err[0] if non_err else (per_image_results[0] if per_image_results else None)

    # Confidence-weighted voting across images so one noisy image does not dominate
    vote_scores: Dict[str, float] = {}
    for item in valid:
        h = item["hazard"]
        vote_scores[h] = vote_scores.get(h, 0.0) + float(item["confidence"])

    winning_hazard = max(vote_scores, key=lambda k: vote_scores[k])
    matching = [item for item in valid if item["hazard"] == winning_hazard]
    avg_conf = sum(float(m["confidence"]) for m in matching) / len(matching)

    # Penalize aggregated confidence if multiple images disagree on hazard class
    agreement_ratio = len(matching) / len(valid)
    final_img_conf = round(min(0.99, avg_conf * (0.7 + 0.3 * agreement_ratio)), 4)

    # Average probability map across valid images
    avg_probs: Dict[str, float] = {}
    for cls in image_classes:
        avg_probs[cls] = round(
            sum(float(v["probabilities"].get(cls, 0.0)) for v in valid) / len(valid), 4
        )

    return {
        "hazard": winning_hazard,
        "confidence": final_img_conf,
        "isUnknown": False,
        "imageCountAnalyzed": len(valid),
        "agreementRatio": round(agreement_ratio, 4),
        "probabilities": avg_probs,
        "modelVersion": image_model_version,
    }


@app.get("/health")
def health_check():
    text_ok = text_model is not None
    img_ok = image_model is not None and image_preprocess is not None

    if text_ok and img_ok:
        overall = "healthy"
    elif text_ok or img_ok:
        overall = "degraded"
    else:
        overall = "unavailable"

    return {
        "status": overall,
        "service": "oceanshield-ai-service",
        "version": "2.1.0",
        "models": {
            "textClassifierLoaded": text_ok,
            "textModelVersion": TEXT_MODEL_VERSION if text_ok else None,
            "textLoadError": text_load_error,
            "imageClassifierLoaded": img_ok,
            "imageModelVersion": image_model_version if img_ok else None,
            "imageExperimental": image_experimental if img_ok else None,
            "imageLoadError": image_load_error,
        },
    }


@app.post("/predict/text", response_model=PredictionResponse)
def predict_text(req: TextPredictionRequest):
    if not req.text or len(req.text.strip()) == 0:
        raise HTTPException(status_code=400, detail="Text field cannot be empty")

    if text_model is None:
        load_text_model()
    if text_model is None:
        raise HTTPException(status_code=503, detail=text_load_error or "Text classifier unavailable")

    probs_arr = text_model.predict_proba([req.text.strip()])[0]
    classes = list(text_model.classes_)
    probabilities = {cls: round(float(p), 4) for cls, p in zip(classes, probs_arr)}
    best_idx = int(np.argmax(probs_arr))
    best_hazard = classes[best_idx]
    confidence = round(float(probs_arr[best_idx]), 4)

    return {
        "success": True,
        "modelVersion": {"text": TEXT_MODEL_VERSION},
        "prediction": {
            "hazard": best_hazard,
            "confidence": confidence,
            "probabilities": probabilities,
            "modelVersion": TEXT_MODEL_VERSION,
        },
    }


@app.post("/predict/image", response_model=PredictionResponse)
def predict_image(req: ImagePredictionRequest):
    if image_model is None or image_preprocess is None:
        load_image_model()
    if image_model is None or image_preprocess is None:
        raise HTTPException(status_code=503, detail=image_load_error or "Image classifier unavailable")

    rgb_image = _load_image_from_request(req.imageUrl, req.imagePath, req.imageBase64)
    pred = _infer_single_image(rgb_image)

    return {
        "success": True,
        "modelVersion": {"image": image_model_version},
        "prediction": pred,
    }


@app.post("/predict/multimodal", response_model=PredictionResponse)
def predict_multimodal(req: MultimodalPredictionRequest):
    if not req.text or len(req.text.strip()) == 0:
        raise HTTPException(status_code=400, detail="Text field cannot be empty")

    text_pred: Dict[str, Any] = {}
    text_ok = False
    try:
        text_res = predict_text(TextPredictionRequest(text=req.text))
        text_pred = text_res["prediction"]
        text_ok = True
    except HTTPException as exc:
        text_pred = {"hazard": None, "confidence": None, "probabilities": {}, "isFallback": True, "error": exc.detail}

    # Gather all requested images (supports multi-image list OR legacy single fields)
    items_to_process: List[ImageItem] = []
    if req.images:
        items_to_process.extend(req.images)
    elif req.imageBase64 or req.imagePath or req.imageUrl:
        items_to_process.append(
            ImageItem(filename="primary", url=req.imageUrl, contentBase64=req.imageBase64)
        )

    image_predictions: List[Dict] = []
    if items_to_process:
        if image_model is None or image_preprocess is None:
            load_image_model()

        for idx, item in enumerate(items_to_process):
            fname = item.filename or f"image_{idx}"
            if image_model is None or image_preprocess is None:
                image_predictions.append(
                    {
                        "filename": fname,
                        "url": item.url,
                        "hazard": None,
                        "confidence": None,
                        "isUnknown": False,
                        "probabilities": {},
                        "error": image_load_error or "Image classifier unavailable",
                    }
                )
                continue

            try:
                rgb = _load_image_from_request(
                    image_url=item.url,
                    image_path=req.imagePath if idx == 0 and not item.contentBase64 else None,
                    image_base64=item.contentBase64,
                )
                single_pred = _infer_single_image(rgb)
                image_predictions.append({"filename": fname, "url": item.url, **single_pred, "error": None})
            except HTTPException as exc:
                image_predictions.append(
                    {
                        "filename": fname,
                        "url": item.url,
                        "hazard": None,
                        "confidence": None,
                        "isUnknown": False,
                        "probabilities": {},
                        "error": exc.detail,
                    }
                )

    aggregated_image = _aggregate_image_predictions(image_predictions) if image_predictions else None
    img_ok = bool(
        aggregated_image is not None
        and not aggregated_image.get("error")
        and aggregated_image.get("hazard")
        and not aggregated_image.get("isUnknown")
    )

    if not text_ok and not img_ok:
        raise HTTPException(status_code=503, detail="Both text and image AI models are unavailable")

    chosen_hazard = None
    combined_conf = None
    modality_agreement = "UNAVAILABLE"
    requires_human_review = False

    if text_ok and img_ok and aggregated_image is not None:
        t_conf = _as_float(text_pred.get("confidence"))
        i_conf = _as_float(aggregated_image.get("confidence"))
        if text_pred["hazard"] == aggregated_image["hazard"]:
            modality_agreement = "AGREE"
            chosen_hazard = text_pred["hazard"]
            combined_conf = min(0.99, round(t_conf * 0.55 + i_conf * 0.45 + 0.05, 4))
        else:
            modality_agreement = "DISAGREE"
            requires_human_review = True
            # Evaluate stronger modality instead of blindly ignoring image
            if i_conf >= t_conf + 0.15:
                chosen_hazard = aggregated_image["hazard"]
                combined_conf = round(max(0.15, i_conf * 0.75), 4)
            else:
                chosen_hazard = text_pred["hazard"]
                # Weak-confidence disagreement reduces confidence less than strong-confidence disagreement
                penalty = 0.85 if (t_conf < 0.5 or i_conf < 0.5) else 0.72
                combined_conf = round(max(0.15, t_conf * penalty), 4)
    elif text_ok:
        modality_agreement = "TEXT_ONLY"
        chosen_hazard = text_pred["hazard"]
        combined_conf = text_pred["confidence"]
    elif img_ok and aggregated_image is not None:
        modality_agreement = "IMAGE_ONLY"
        chosen_hazard = aggregated_image["hazard"]
        combined_conf = aggregated_image["confidence"]

    versions = {
        "text": TEXT_MODEL_VERSION if text_ok else None,
        "image": image_model_version if image_model is not None else None,
        "fusion": FUSION_VERSION,
    }

    return {
        "success": True,
        "modelVersion": versions,
        "prediction": {
            "hazard": chosen_hazard,
            "confidence": combined_conf,
            "fusionConfidence": combined_conf,
            "finalPrediction": {
                "hazard": chosen_hazard,
                "confidence": combined_conf,
                "source": modality_agreement,
            },
            "modalityAgreement": modality_agreement,
            "requiresHumanReview": requires_human_review,
            "textPrediction": text_pred,
            "imagePrediction": aggregated_image,
            "imagePredictions": image_predictions,
            "modelVersion": versions,
            "aiAvailable": True,
        },
    }


if __name__ == "__main__":
    uvicorn.run("app:app", host="0.0.0.0", port=8000, reload=True)
