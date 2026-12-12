import csv
import hashlib
import json
import os
import sys
from collections import Counter
from typing import Dict, List

from PIL import Image, UnidentifiedImageError

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_ROOT = os.path.join(BASE_DIR, "data")
METADATA_CSV = os.path.join(DATA_ROOT, "metadata", "image_sources.csv")
SPLITS_DIR = os.path.join(DATA_ROOT, "splits")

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

ALLOWED_FORMATS = {"JPEG", "PNG", "WEBP"}
MIN_DIM = 224


def compute_dhash(img: Image.Image, hash_size: int = 8) -> int:
    gray = img.convert("L").resize((hash_size + 1, hash_size), Image.Resampling.LANCZOS)
    pixels = list(gray.getdata())
    diff = 0
    bit = 0
    for row in range(hash_size):
        row_start = row * (hash_size + 1)
        for col in range(hash_size):
            if pixels[row_start + col] > pixels[row_start + col + 1]:
                diff |= 1 << bit
            bit += 1
    return diff


def hamming_distance(h1: int, h2: int) -> int:
    return (h1 ^ h2).bit_count()


def validate_dataset() -> Dict:
    if not os.path.isfile(METADATA_CSV):
        raise FileNotFoundError(f"Missing metadata CSV: {METADATA_CSV}")

    with open(METADATA_CSV, "r", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))

    errors: List[str] = []
    class_counts = Counter()
    sha_to_paths: Dict[str, List[str]] = {}
    dhash_records: List[tuple] = []
    format_counts = Counter()

    for row in rows:
        rel_path = row.get("relative_path", "").strip()
        label = row.get("label", "").strip()
        source_url = row.get("source_url", "").strip()
        license_val = row.get("license", "").strip()

        if not rel_path or not label or not source_url or not license_val:
            errors.append(f"Invalid metadata row (missing required fields): {row}")
            continue

        full_path = os.path.join(BASE_DIR, rel_path)
        if not os.path.isfile(full_path):
            errors.append(f"Missing image file: {rel_path}")
            continue

        class_counts[label] += 1

        with open(full_path, "rb") as img_f:
            sha = hashlib.sha256(img_f.read()).hexdigest()
        sha_to_paths.setdefault(sha, []).append(rel_path)

        try:
            with Image.open(full_path) as img:
                fmt = img.format
                format_counts[fmt] += 1
                if fmt not in ALLOWED_FORMATS:
                    errors.append(f"Unsupported format {fmt} at {rel_path}")
                img.verify()
            with Image.open(full_path) as img2:
                rgb = img2.convert("RGB")
                if rgb.width < MIN_DIM or rgb.height < MIN_DIM:
                    errors.append(f"Image too small ({rgb.width}x{rgb.height}): {rel_path}")
                dh = compute_dhash(rgb)
                dhash_records.append((rel_path, label, dh))
        except (UnidentifiedImageError, OSError) as exc:
            errors.append(f"Corrupted/unreadable image {rel_path}: {exc}")

    # Check missing classes (never silently skip)
    missing_classes = [c for c in HAZARD_CLASSES if class_counts.get(c, 0) == 0]
    if missing_classes:
        errors.append(f"Missing hazard classes with 0 images: {missing_classes}")

    # Exact duplicates
    exact_duplicates = [paths for paths in sha_to_paths.values() if len(paths) > 1]
    if exact_duplicates:
        errors.append(f"Exact duplicate images found: {exact_duplicates}")

    # Near-duplicates
    near_duplicates = []
    for i in range(len(dhash_records)):
        for j in range(i + 1, len(dhash_records)):
            if hamming_distance(dhash_records[i][2], dhash_records[j][2]) <= 5:
                near_duplicates.append((dhash_records[i][0], dhash_records[j][0]))
    if near_duplicates:
        errors.append(f"Near-duplicate images found (dHash <= 5): {near_duplicates}")

    # Split leakage check
    split_shas: Dict[str, set] = {}
    split_dhashes: Dict[str, List[tuple]] = {}
    for split_name in ("train", "validation", "test"):
        split_csv = os.path.join(SPLITS_DIR, f"{split_name}.csv")
        if not os.path.isfile(split_csv):
            errors.append(f"Missing split file: {split_csv}")
            continue
        with open(split_csv, "r", encoding="utf-8") as f:
            s_rows = list(csv.DictReader(f))
        split_shas[split_name] = {r["sha256"] for r in s_rows}
        split_dhashes[split_name] = [(r["relative_path"], int(r["dhash"], 16)) for r in s_rows]

    split_names = list(split_shas.keys())
    for i in range(len(split_names)):
        for j in range(i + 1, len(split_names)):
            s1, s2 = split_names[i], split_names[j]
            overlap = split_shas[s1].intersection(split_shas[s2])
            if overlap:
                errors.append(f"SHA-256 leakage between {s1} and {s2}: {len(overlap)} files")
            for p1, d1 in split_dhashes[s1]:
                for p2, d2 in split_dhashes[s2]:
                    if hamming_distance(d1, d2) <= 5:
                        errors.append(f"Near-duplicate leakage between {s1} ({p1}) and {s2} ({p2})")

    report = {
        "valid": len(errors) == 0,
        "total_images": len(rows),
        "class_counts": dict(class_counts),
        "missing_classes": missing_classes,
        "format_counts": dict(format_counts),
        "exact_duplicate_groups": len(exact_duplicates),
        "near_duplicate_pairs": len(near_duplicates),
        "errors": errors,
    }
    return report


if __name__ == "__main__":
    result = validate_dataset()
    print(json.dumps(result, indent=2))
    if not result["valid"]:
        sys.exit(1)
