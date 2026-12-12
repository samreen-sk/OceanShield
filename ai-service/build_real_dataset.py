import csv
import hashlib
import json
import os
import random
import re
import time
from io import BytesIO
from typing import Dict, List, Optional, Tuple

import requests
from PIL import Image, UnidentifiedImageError

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_ROOT = os.path.join(BASE_DIR, "data")
REAL_IMAGES_DIR = os.path.join(DATA_ROOT, "real_images")
HARD_NEGATIVES_DIR = os.path.join(DATA_ROOT, "hard_negatives")
METADATA_DIR = os.path.join(DATA_ROOT, "metadata")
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

TARGET_PER_CLASS = 30
TARGET_HARD_NEGATIVES = 24
MIN_WIDTH = 224
MIN_HEIGHT = 224

COMMONS_API = "https://commons.wikimedia.org/w/api.php"
USER_AGENT = "OceanShieldDatasetBuilder/1.0 (https://github.com/oceanshield; research-educational)"

ALLOWED_LICENSE_PATTERNS = [
    r"public domain",
    r"cc0",
    r"cc-by",
    r"cc by",
    r"pd-usgov",
    r"noaa",
    r"nasa",
    r"gfdl",
]

# Targeted search queries for genuine real-world photographs on Wikimedia Commons
CLASS_QUERIES: Dict[str, List[str]] = {
    "OIL_SPILL": [
        "oil spill ocean water NOAA",
        "oil slick sea surface tanker",
        "deepwater horizon oil spill sheen",
        "tar balls beach oil pollution",
    ],
    "PLASTIC_POLLUTION": [
        "plastic pollution beach marine debris",
        "ocean plastic waste bottles shoreline",
        "ghost fishing net beach debris",
        "marine litter plastic garbage coast",
    ],
    "DEAD_MARINE_LIFE": [
        "dead fish washed ashore beach",
        "fish kill shoreline mortality",
        "stranded dead whale beach",
        "dead sea turtle beach",
    ],
    "HARMFUL_ALGAL_BLOOM": [
        "harmful algal bloom ocean red tide",
        "algae bloom green water coast",
        "cyanobacteria bloom coastal water",
        "red tide sea water discoloration",
    ],
    "FLOOD_HIGH_WATER": [
        "coastal flooding high tide street",
        "storm surge flooding coastal road",
        "king tide flooding beach town",
        "seawater flooding coastal promenade",
    ],
    "CYCLONE_STORM": [
        "hurricane storm waves crashing seawall",
        "tropical cyclone ocean rough sea",
        "storm surge huge waves coast",
        "typhoon coastal storm waves",
    ],
    "SHIP_INCIDENT": [
        "grounded cargo ship beach coast",
        "shipwreck vessel aground sea",
        "sinking fishing boat coast guard",
        "ship fire smoke ocean vessel",
    ],
    "OTHER": [
        "coastal erosion collapsed seawall beach",
        "rip current warning beach sign ocean",
        "jellyfish swarm ocean water",
        "sea fog coastline waves",
    ],
}

HARD_NEGATIVE_QUERIES: List[str] = [
    "calm blue ocean water horizon",
    "clean sandy beach sunny day",
    "fishing boat calm sea harbour",
    "coastal rocks waves ocean",
]


def _clean_html(text: str) -> str:
    if not text:
        return ""
    text = re.sub(r"<[^>]+>", " ", text)
    return re.sub(r"\s+", " ", text).strip()[:300]


def _is_allowed_license(license_str: str) -> bool:
    if not license_str:
        return False
    low = license_str.lower()
    return any(re.search(pat, low) for pat in ALLOWED_LICENSE_PATTERNS)


def compute_dhash(img: Image.Image, hash_size: int = 8) -> int:
    """Compute 64-bit difference hash for near-duplicate detection."""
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


def search_commons_images(query: str, limit: int = 25) -> List[Dict]:
    params = {
        "action": "query",
        "generator": "search",
        "gsrsearch": f"{query} filetype:bitmap",
        "gsrnamespace": 6,
        "gsrlimit": limit,
        "prop": "imageinfo",
        "iiprop": "url|size|mime|extmetadata",
        "iiurlwidth": 640,
        "format": "json",
    }
    resp = requests.get(
        COMMONS_API,
        params=params,
        headers={"User-Agent": USER_AGENT},
        timeout=15,
    )
    resp.raise_for_status()
    data = resp.json()
    pages = data.get("query", {}).get("pages", {})
    results = []
    for page in pages.values():
        infos = page.get("imageinfo", [])
        if not infos:
            continue
        info = infos[0]
        mime = info.get("mime", "")
        if mime not in ("image/jpeg", "image/png", "image/webp"):
            continue
        w = info.get("width", 0)
        h = info.get("height", 0)
        if w < MIN_WIDTH or h < MIN_HEIGHT:
            continue
        if max(w / max(h, 1), h / max(w, 1)) > 3.5:
            continue

        ext = info.get("extmetadata", {})
        license_name = _clean_html(ext.get("LicenseShortName", {}).get("value", ""))
        if not _is_allowed_license(license_name):
            continue

        artist = _clean_html(ext.get("Artist", {}).get("value", "")) or "Unknown"
        desc = _clean_html(ext.get("ImageDescription", {}).get("value", ""))
        title = page.get("title", "")
        download_url = info.get("thumburl") or info.get("url")
        source_page = info.get("descriptionurl") or info.get("url")

        results.append(
            {
                "title": title,
                "download_url": download_url,
                "original_url": info.get("url"),
                "source_page": source_page,
                "mime": mime,
                "license": license_name,
                "attribution": artist,
                "description": desc,
            }
        )
    return results


def download_and_verify_image(url: str) -> Optional[Tuple[bytes, Image.Image]]:
    resp = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=20)
    resp.raise_for_status()
    raw = resp.content
    if len(raw) < 2048:
        return None
    try:
        with Image.open(BytesIO(raw)) as img:
            img.verify()
        with Image.open(BytesIO(raw)) as img2:
            rgb = img2.convert("RGB")
            if rgb.width < MIN_WIDTH or rgb.height < MIN_HEIGHT:
                return None
            return raw, rgb
    except (UnidentifiedImageError, OSError):
        return None


def collect_category(
    label: str,
    queries: List[str],
    out_dir: str,
    target_count: int,
    seen_sha256: set,
    seen_dhashes: List[int],
    records: List[Dict],
    is_hard_negative: bool = False,
):
    os.makedirs(out_dir, exist_ok=True)
    existing = [f for f in os.listdir(out_dir) if f.lower().endswith((".jpg", ".jpeg", ".png", ".webp"))]
    count = len(existing)
    if count >= target_count:
        print(f"[{label}] Already has {count} images, skipping download.")
        return

    seen_urls = {r["source_url"] for r in records}

    for q in queries:
        if count >= target_count:
            break
        try:
            candidates = search_commons_images(q, limit=25)
        except Exception as exc:
            print(f"[{label}] Search failed for '{q}': {exc}")
            continue

        for cand in candidates:
            if count >= target_count:
                break
            if cand["original_url"] in seen_urls:
                continue

            try:
                res = download_and_verify_image(cand["download_url"])
                if res is None:
                    continue
                raw_bytes, rgb = res
                sha = hashlib.sha256(raw_bytes).hexdigest()
                if sha in seen_sha256:
                    continue

                dh = compute_dhash(rgb)
                if any(hamming_distance(dh, prev) <= 5 for prev in seen_dhashes):
                    continue

                ext = ".png" if cand["mime"] == "image/png" else ".jpg"
                fname = f"{label.lower()}_{count:03d}{ext}"
                fpath = os.path.join(out_dir, fname)
                with open(fpath, "wb") as f:
                    f.write(raw_bytes)

                seen_sha256.add(sha)
                seen_dhashes.append(dh)
                seen_urls.add(cand["original_url"])
                count += 1

                rel_path = os.path.relpath(fpath, BASE_DIR).replace("\\", "/")
                records.append(
                    {
                        "image_id": f"{label}_{count:03d}",
                        "relative_path": rel_path,
                        "label": label,
                        "is_hard_negative": str(is_hard_negative).lower(),
                        "source_dataset": "Wikimedia Commons",
                        "source_url": cand["original_url"],
                        "source_page": cand["source_page"],
                        "license": cand["license"],
                        "attribution": cand["attribution"],
                        "width": rgb.width,
                        "height": rgb.height,
                        "sha256": sha,
                        "dhash": f"{dh:016x}",
                        "query": q,
                    }
                )
                time.sleep(0.15)
            except Exception:
                continue

    print(f"[{label}] Collected {count}/{target_count} verified images.")


def build_splits(records: List[Dict], seed: int = 42):
    os.makedirs(SPLITS_DIR, exist_ok=True)
    hazard_records = [r for r in records if r["is_hard_negative"] == "false"]

    by_class: Dict[str, List[Dict]] = {c: [] for c in HAZARD_CLASSES}
    for r in hazard_records:
        if r["label"] in by_class:
            by_class[r["label"]].append(r)

    rng = random.Random(seed)
    train_rows, val_rows, test_rows = [], [], []

    for cls, items in by_class.items():
        rng.shuffle(items)
        n = len(items)
        if n < 5:
            train_rows.extend(items)
            continue
        n_test = max(2, round(n * 0.2))
        n_val = max(2, round(n * 0.15))
        if n_test + n_val >= n:
            n_test = 1
            n_val = 1
        test_rows.extend(items[:n_test])
        val_rows.extend(items[n_test : n_test + n_val])
        train_rows.extend(items[n_test + n_val :])

    fieldnames = ["image_id", "relative_path", "label", "source_url", "license", "sha256", "dhash"]
    for split_name, rows in [("train", train_rows), ("validation", val_rows), ("test", test_rows)]:
        out_csv = os.path.join(SPLITS_DIR, f"{split_name}.csv")
        with open(out_csv, "w", newline="", encoding="utf-8") as f:
            writer = csv.DictWriter(f, fieldnames=fieldnames)
            writer.writeheader()
            for r in rows:
                writer.writerow({k: r[k] for k in fieldnames})

    return len(train_rows), len(val_rows), len(test_rows)


def main():
    os.makedirs(REAL_IMAGES_DIR, exist_ok=True)
    os.makedirs(HARD_NEGATIVES_DIR, exist_ok=True)
    os.makedirs(METADATA_DIR, exist_ok=True)
    os.makedirs(SPLITS_DIR, exist_ok=True)

    seen_sha256 = set()
    seen_dhashes: List[int] = []
    records: List[Dict] = []

    for cls in HAZARD_CLASSES:
        cls_dir = os.path.join(REAL_IMAGES_DIR, cls)
        collect_category(
            label=cls,
            queries=CLASS_QUERIES[cls],
            out_dir=cls_dir,
            target_count=TARGET_PER_CLASS,
            seen_sha256=seen_sha256,
            seen_dhashes=seen_dhashes,
            records=records,
            is_hard_negative=False,
        )

    collect_category(
        label="HARD_NEGATIVE",
        queries=HARD_NEGATIVE_QUERIES,
        out_dir=HARD_NEGATIVES_DIR,
        target_count=TARGET_HARD_NEGATIVES,
        seen_sha256=seen_sha256,
        seen_dhashes=seen_dhashes,
        records=records,
        is_hard_negative=True,
    )

    sources_csv = os.path.join(METADATA_DIR, "image_sources.csv")
    if records:
        fieldnames = list(records[0].keys())
        with open(sources_csv, "w", newline="", encoding="utf-8") as f:
            writer = csv.DictWriter(f, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(records)

    n_train, n_val, n_test = build_splits(records, seed=42)

    counts_per_class = {
        cls: sum(1 for r in records if r["label"] == cls) for cls in HAZARD_CLASSES
    }
    hard_neg_count = sum(1 for r in records if r["is_hard_negative"] == "true")

    summary = {
        "source": "Wikimedia Commons (CC0 / Public Domain / CC-BY / CC-BY-SA / USGov / NOAA / NASA)",
        "total_hazard_images": sum(counts_per_class.values()),
        "hard_negative_images": hard_neg_count,
        "counts_per_class": counts_per_class,
        "splits": {
            "train": n_train,
            "validation": n_val,
            "test": n_test,
        },
    }
    with open(os.path.join(METADATA_DIR, "dataset_summary.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2)

    print("Dataset build complete:", json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
