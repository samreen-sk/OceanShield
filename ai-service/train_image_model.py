import csv
import json
import math
import os
import random
from collections import Counter
from typing import Dict, List, Tuple

import numpy as np
import torch
import torch.nn as nn
from PIL import Image
from sklearn.metrics import (
    accuracy_score,
    classification_report,
    confusion_matrix,
    f1_score,
    precision_score,
    recall_score,
)
from torch.utils.data import DataLoader, Dataset
from torchvision import models, transforms

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
SPLITS_DIR = os.path.join(DATA_DIR, "splits")
HARD_NEG_DIR = os.path.join(DATA_DIR, "hard_negatives")
MODELS_DIR = os.path.join(BASE_DIR, "models")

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

MODEL_VERSION = "mobilenetv3-real-v1.0.0"
CONFIDENCE_THRESHOLD = 0.42
MAX_ENTROPY_RATIO = 0.88


class HazardImageDataset(Dataset):
    def __init__(self, rows: List[Dict], class_to_idx: Dict[str, int], transform=None):
        self.rows = rows
        self.class_to_idx = class_to_idx
        self.transform = transform

    def __len__(self):
        return len(self.rows)

    def __getitem__(self, index: int):
        row = self.rows[index]
        img_path = os.path.join(BASE_DIR, row["relative_path"])
        with Image.open(img_path) as img:
            rgb = img.convert("RGB")
            if self.transform:
                tensor = self.transform(rgb)
            else:
                tensor = transforms.ToTensor()(rgb)
        label = self.class_to_idx[row["label"]]
        return tensor, label, row["relative_path"]


def load_split_csv(split_name: str) -> List[Dict]:
    csv_path = os.path.join(SPLITS_DIR, f"{split_name}.csv")
    if not os.path.isfile(csv_path):
        raise FileNotFoundError(f"Split file not found: {csv_path}. Run build_real_dataset.py first.")
    with open(csv_path, "r", encoding="utf-8") as f:
        return [r for r in csv.DictReader(f) if r.get("label") in HAZARD_CLASSES]


def build_model(num_classes: int = len(HAZARD_CLASSES), pretrained: bool = True) -> nn.Module:
    weights = models.MobileNet_V3_Small_Weights.DEFAULT if pretrained else None
    model = models.mobilenet_v3_small(weights=weights)

    # Freeze early feature extraction layers, fine-tune upper blocks + classifier head
    for idx, layer in enumerate(model.features):
        if idx < 6:
            for param in layer.parameters():
                param.requires_grad = False

    in_features = model.classifier[-1].in_features
    model.classifier[-1] = nn.Linear(in_features, num_classes)
    return model


def compute_entropy_ratio(probs: np.ndarray) -> float:
    eps = 1e-12
    p = np.clip(probs, eps, 1.0)
    ent = -float(np.sum(p * np.log(p)))
    max_ent = math.log(len(probs))
    return ent / max_ent if max_ent > 0 else 0.0


def evaluate_loader(model: nn.Module, loader: DataLoader, device: torch.device) -> Tuple[List[int], List[int], List[np.ndarray], List[str]]:
    model.eval()
    y_true, y_pred, all_probs, paths = [], [], [], []
    with torch.no_grad():
        for x, y, batch_paths in loader:
            x = x.to(device)
            logits = model(x)
            probs = np.asarray(
                torch.softmax(logits, dim=1).cpu().tolist(),
                dtype=np.float64,
            )
            preds = np.argmax(probs, axis=1)
            y_true.extend(y.numpy().tolist())
            y_pred.extend(preds.tolist())
            all_probs.extend(probs)
            paths.extend(list(batch_paths))
    return y_true, y_pred, all_probs, paths


def evaluate_hard_negatives(
    model: nn.Module,
    eval_transform,
    device: torch.device,
    conf_thresh: float,
    ent_thresh: float,
) -> Dict:
    if not os.path.isdir(HARD_NEG_DIR):
        return {"total": 0, "rejected_as_unknown_or_other": 0, "rejection_rate": None, "samples": []}

    files = [
        os.path.join(HARD_NEG_DIR, f)
        for f in sorted(os.listdir(HARD_NEG_DIR))
        if f.lower().endswith((".jpg", ".jpeg", ".png", ".webp"))
    ]
    if not files:
        return {"total": 0, "rejected_as_unknown_or_other": 0, "rejection_rate": None, "samples": []}

    model.eval()
    rejected = 0
    samples = []
    with torch.no_grad():
        for fpath in files:
            with Image.open(fpath) as img:
                rgb = img.convert("RGB")
                tensor = eval_transform(rgb).unsqueeze(0).to(device)
                probs = torch.softmax(model(tensor), dim=1).cpu().numpy()[0]
                best_idx = int(np.argmax(probs))
                conf = float(probs[best_idx])
                ent_ratio = compute_entropy_ratio(probs)
                is_unknown = conf < conf_thresh or ent_ratio > ent_thresh
                pred_label = "UNKNOWN" if is_unknown else HAZARD_CLASSES[best_idx]
                if is_unknown or pred_label == "OTHER":
                    rejected += 1
                if len(samples) < 10:
                    samples.append(
                        {
                            "file": os.path.basename(fpath),
                            "predicted": pred_label,
                            "confidence": round(conf, 4),
                            "entropy_ratio": round(ent_ratio, 4),
                            "is_unknown": is_unknown,
                        }
                    )

    return {
        "total": len(files),
        "rejected_as_unknown_or_other": rejected,
        "rejection_rate": round(rejected / len(files), 4),
        "samples": samples,
    }


def train_and_evaluate(epochs: int = 12, batch_size: int = 16, seed: int = 42) -> Dict:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)

    train_rows = load_split_csv("train")
    val_rows = load_split_csv("validation")
    test_rows = load_split_csv("test")

    class_to_idx = {c: i for i, c in enumerate(HAZARD_CLASSES)}
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

    # ImageNet mean/std normalization
    mean = [0.485, 0.456, 0.406]
    std = [0.229, 0.224, 0.225]

    train_transform = transforms.Compose(
        [
            transforms.RandomResizedCrop(224, scale=(0.75, 1.0)),
            transforms.RandomHorizontalFlip(p=0.5),
            transforms.ColorJitter(brightness=0.2, contrast=0.2, saturation=0.2, hue=0.05),
            transforms.ToTensor(),
            transforms.Normalize(mean=mean, std=std),
        ]
    )
    eval_transform = models.MobileNet_V3_Small_Weights.DEFAULT.transforms()

    train_ds = HazardImageDataset(train_rows, class_to_idx, transform=train_transform)
    val_ds = HazardImageDataset(val_rows, class_to_idx, transform=eval_transform)
    test_ds = HazardImageDataset(test_rows, class_to_idx, transform=eval_transform)

    train_loader = DataLoader(train_ds, batch_size=batch_size, shuffle=True)
    val_loader = DataLoader(val_ds, batch_size=batch_size, shuffle=False)
    test_loader = DataLoader(test_ds, batch_size=batch_size, shuffle=False)

    # Class balancing weights
    counts = Counter(r["label"] for r in train_rows)
    total_train = len(train_rows)
    class_weights = torch.tensor(
        [total_train / (len(HAZARD_CLASSES) * max(1, counts.get(c, 1))) for c in HAZARD_CLASSES],
        dtype=torch.float32,
        device=device,
    )

    model = build_model(num_classes=len(HAZARD_CLASSES), pretrained=True).to(device)
    criterion = nn.CrossEntropyLoss(weight=class_weights)

    backbone_params = [p for n, p in model.named_parameters() if p.requires_grad and "classifier" not in n]
    head_params = [p for n, p in model.named_parameters() if p.requires_grad and "classifier" in n]
    optimizer = torch.optim.AdamW(
        [
            {"params": backbone_params, "lr": 1e-4},
            {"params": head_params, "lr": 5e-4},
        ],
        weight_decay=1e-4,
    )
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=epochs)

    best_val_f1 = -1.0
    best_state = None

    for epoch in range(1, epochs + 1):
        model.train()
        running_loss = 0.0
        for x, y, _ in train_loader:
            x, y = x.to(device), y.to(device)
            optimizer.zero_grad()
            logits = model(x)
            loss = criterion(logits, y)
            loss.backward()
            optimizer.step()
            running_loss += loss.item() * x.size(0)
        scheduler.step()

        vy_true, vy_pred, _, _ = evaluate_loader(model, val_loader, device)
        val_f1 = float(f1_score(vy_true, vy_pred, average="macro", zero_division=0))
        val_acc = float(accuracy_score(vy_true, vy_pred))
        print(
            f"Epoch {epoch:02d}/{epochs} | train_loss={running_loss / max(1, len(train_ds)):.4f} "
            f"| val_acc={val_acc:.4f} | val_macro_f1={val_f1:.4f}"
        )
        if val_f1 >= best_val_f1:
            best_val_f1 = val_f1
            best_state = {k: v.cpu().clone() for k, v in model.state_dict().items()}

    if best_state is not None:
        model.load_state_dict(best_state)

    # Final evaluation on held-out real-world test split
    ty_true, ty_pred, test_probs, test_paths = evaluate_loader(model, test_loader, device)

    acc = float(accuracy_score(ty_true, ty_pred))
    prec_macro = float(precision_score(ty_true, ty_pred, average="macro", zero_division=0))
    rec_macro = float(recall_score(ty_true, ty_pred, average="macro", zero_division=0))
    f1_macro = float(f1_score(ty_true, ty_pred, average="macro", zero_division=0))
    label_indices = list(range(len(HAZARD_CLASSES)))
    cm = confusion_matrix(ty_true, ty_pred, labels=label_indices).tolist()
    report = classification_report(
        ty_true, ty_pred, labels=label_indices, target_names=HAZARD_CLASSES, output_dict=True, zero_division=0
    )

    max_confs = [float(np.max(p)) for p in test_probs]
    conf_dist = {
        "mean": round(float(np.mean(max_confs)), 4) if max_confs else 0,
        "min": round(float(np.min(max_confs)), 4) if max_confs else 0,
        "p25": round(float(np.percentile(max_confs, 25)), 4) if max_confs else 0,
        "median": round(float(np.median(max_confs)), 4) if max_confs else 0,
        "p75": round(float(np.percentile(max_confs, 75)), 4) if max_confs else 0,
        "max": round(float(np.max(max_confs)), 4) if max_confs else 0,
    }

    correct_examples, incorrect_examples = [], []
    for yt, yp, probs, pth in zip(ty_true, ty_pred, test_probs, test_paths):
        entry = {
            "path": pth,
            "true_label": HAZARD_CLASSES[yt],
            "predicted_label": HAZARD_CLASSES[yp],
            "confidence": round(float(np.max(probs)), 4),
        }
        if yt == yp and len(correct_examples) < 5:
            correct_examples.append(entry)
        elif yt != yp and len(incorrect_examples) < 5:
            incorrect_examples.append(entry)

    hard_neg_eval = evaluate_hard_negatives(
        model, eval_transform, device, CONFIDENCE_THRESHOLD, MAX_ENTROPY_RATIO
    )

    total_counts = Counter(r["label"] for r in (train_rows + val_rows + test_rows))
    classes_needing_more_data = [c for c in HAZARD_CLASSES if total_counts.get(c, 0) < 100]
    experimental = len(classes_needing_more_data) > 0

    os.makedirs(MODELS_DIR, exist_ok=True)
    ckpt_path = os.path.join(MODELS_DIR, "image_classifier.pt")
    metrics_path = os.path.join(MODELS_DIR, "image_metrics.json")

    torch.save(
        {
            "model_version": MODEL_VERSION,
            "architecture": "mobilenet_v3_small",
            "classes": HAZARD_CLASSES,
            "confidence_threshold": CONFIDENCE_THRESHOLD,
            "max_entropy_ratio": MAX_ENTROPY_RATIO,
            "experimental": experimental,
            "state_dict": {k: v.cpu() for k, v in model.state_dict().items()},
        },
        ckpt_path,
    )

    metrics = {
        "model": "MobileNetV3-Small (fine-tuned upper blocks + 8-class linear head)",
        "model_version": MODEL_VERSION,
        "experimental": experimental,
        "classes_needing_more_data": classes_needing_more_data,
        "dataset_note": "Trained and evaluated on genuine real-world photographs from Wikimedia Commons (data/real_images). No synthetic drawings.",
        "device": str(device),
        "epochs": epochs,
        "train_samples": len(train_rows),
        "validation_samples": len(val_rows),
        "test_samples": len(test_rows),
        "classes": HAZARD_CLASSES,
        "accuracy": round(acc, 4),
        "precision_macro": round(prec_macro, 4),
        "recall_macro": round(rec_macro, 4),
        "f1_macro": round(f1_macro, 4),
        "best_validation_macro_f1": round(best_val_f1, 4),
        "confidence_distribution": conf_dist,
        "hard_negative_evaluation": hard_neg_eval,
        "confusion_matrix": cm,
        "per_class": {
            cls: {
                "precision": round(report[cls]["precision"], 4),
                "recall": round(report[cls]["recall"], 4),
                "f1": round(report[cls]["f1-score"], 4),
                "support": int(report[cls]["support"]),
            }
            for cls in HAZARD_CLASSES
        },
        "sample_predictions": {
            "correct": correct_examples,
            "incorrect": incorrect_examples,
        },
    }

    with open(metrics_path, "w", encoding="utf-8") as f:
        json.dump(metrics, f, indent=2)

    print(f"Saved real-image MobileNetV3 model to {ckpt_path}")
    print(f"Test Accuracy: {metrics['accuracy']} | Test Macro-F1: {metrics['f1_macro']}")
    return metrics


if __name__ == "__main__":
    train_and_evaluate()
