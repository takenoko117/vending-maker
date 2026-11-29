#!/usr/bin/env python3
"""
Fetch real single-bottle/single-can studio product images for all 48 drinks
in data/vending_drinks.db, remove pure-white studio backgrounds cleanly with
anti-aliased flood-fill alpha matting, normalize dimensions, update SQLite DB,
and generate visual QA contact sheets.
"""

import collections
import io
import json
import math
import re
import sqlite3
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = ROOT / "data" / "vending_drinks.db"
OUT_DIR = ROOT / "public" / "images" / "drinks"
RAW_DIR = ROOT / "data" / "raw_cache"
QA_DIR = ROOT / "data" / "qa"

OUT_DIR.mkdir(parents=True, exist_ok=True)
RAW_DIR.mkdir(parents=True, exist_ok=True)
QA_DIR.mkdir(parents=True, exist_ok=True)

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    "Accept-Language": "ja,en-US;q=0.9,en;q=0.8",
}

# Preferred merchants that use clean manufacturer single-bottle studio photos
PREFERRED_STORE_TOKENS = [
    "rd-lohaco",
    "lohaco",
    "tanomail",
    "matsukiyo",
    "sundrug",
    "tsuruha",
    "yodobashi",
    "biccamera",
    "misonoya",
    "nakae",
    "sake",
    "drink",
    "felicity",
]

# Expected height/width aspect ratio range by container_type
CONTAINER_ASPECT = {
    "pet_tall": (2.3, 3.8, 3.1),     # min, max, ideal
    "pet_std": (2.1, 3.6, 2.9),
    "pet_small": (1.8, 3.0, 2.3),
    "bottle_can": (1.9, 3.2, 2.6),
    "can_tall": (1.9, 3.0, 2.4),
    "can_slim": (2.0, 3.3, 2.6),
    "can_short": (1.45, 2.35, 1.9),
    "mini_bottle": (1.9, 3.2, 2.5),
}


def fetch_bytes(url: str, timeout: int = 12) -> bytes | None:
    try:
        req = urllib.request.Request(url, headers=HEADERS)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()
    except Exception:
        return None


def search_yahoo_candidates(query: str, max_candidates: int = 18) -> list[str]:
    """Search Yahoo Shopping Japan and return prioritized high-res image URLs."""
    urls = []
    seen = set()
    # Try single-item query first, then plain query
    queries = [f"{query} 1本", query]
    for q in queries:
        enc = urllib.parse.quote(q)
        page_url = f"https://shopping.yahoo.co.jp/search?p={enc}"
        raw = fetch_bytes(page_url, timeout=15)
        if not raw:
            continue
        html = raw.decode("utf-8", errors="ignore")
        # Extract item-shopping.c.yimg.jp/i/{size}/{shop_item}
        found = re.findall(r"https://item-shopping\.c\.yimg\.jp/i/[a-z]/([a-zA-Z0-9_\-]+)", html)
        for token in found:
            if token in seen:
                continue
            seen.add(token)
            # Upgrade to /i/n/ (600x600 high-res)
            urls.append((token, f"https://item-shopping.c.yimg.jp/i/n/{token}"))
        if len(urls) >= max_candidates * 2:
            break

    def store_priority(item):
        token, _ = item
        low = token.lower()
        for idx, pref in enumerate(PREFERRED_STORE_TOKENS):
            if pref in low:
                return idx
        return 100

    urls.sort(key=store_priority)
    return [u for _, u in urls[:max_candidates]]


def remove_white_bg_and_score(img_bytes: bytes, container_type: str):
    """
    Analyze candidate image, flood-fill remove studio white background,
    return (score, processed_rgba_pil_image, metrics_dict).
    Higher score = cleaner single-bottle studio shot with zero banners.
    """
    try:
        im = Image.open(io.BytesIO(img_bytes)).convert("RGBA")
    except Exception:
        return -999, None, {"err": "decode"}

    w, h = im.size
    if w < 180 or h < 180:
        return -999, None, {"err": "too_small"}

    px = im.load()

    def is_bg_color(r, g, b, tol=24):
        # Pure/near-white studio backdrop (allow very slight neutral gray shadow)
        return r >= 255 - tol and g >= 255 - tol and b >= 255 - tol and (max(r, g, b) - min(r, g, b)) <= 16

    # Check border whiteness ratio (rejects promotional frames / text banners on edges!)
    border_total = 0
    border_white = 0
    for x in range(0, w, 2):
        for y in (0, 2, h - 3, h - 1):
            r, g, b, _ = px[x, y]
            border_total += 1
            if is_bg_color(r, g, b, tol=22):
                border_white += 1
    for y in range(0, h, 2):
        for x in (0, 2, w - 3, w - 1):
            r, g, b, _ = px[x, y]
            border_total += 1
            if is_bg_color(r, g, b, tol=22):
                border_white += 1

    border_ratio = border_white / max(1, border_total)
    if border_ratio < 0.88:
        return -500 + border_ratio * 100, None, {"err": "noisy_border", "border_ratio": round(border_ratio, 3)}

    # Check corners explicitly
    corners_white = sum(
        1 for cx, cy in ((2, 2), (w - 3, 2), (2, h - 3), (w - 3, h - 3))
        if is_bg_color(*px[cx, cy][:3], tol=20)
    )
    if corners_white < 4:
        return -400, None, {"err": "nonwhite_corner"}

    # Flood-fill background from all white border pixels
    visited = bytearray(w * h)
    bg_mask = bytearray(w * h)
    q = collections.deque()

    def try_seed(x, y):
        idx = y * w + x
        if visited[idx]:
            return
        r, g, b, _ = px[x, y]
        if is_bg_color(r, g, b, tol=24):
            visited[idx] = 1
            bg_mask[idx] = 1
            q.append((x, y))

    for x in range(w):
        try_seed(x, 0)
        try_seed(x, h - 1)
    for y in range(h):
        try_seed(0, y)
        try_seed(w - 1, y)

    while q:
        x, y = q.popleft()
        for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
            if 0 <= nx < w and 0 <= ny < h:
                nidx = ny * w + nx
                if not visited[nidx]:
                    r, g, b, _ = px[nx, ny]
                    if is_bg_color(r, g, b, tol=26):
                        visited[nidx] = 1
                        bg_mask[nidx] = 1
                        q.append((nx, ny))

    # Find foreground bounding box & check for stray corner text/badges
    min_x, min_y, max_x, max_y = w, h, -1, -1
    fg_count = 0
    row_widths = []
    for y in range(h):
        r_min, r_max = w, -1
        row_off = y * w
        for x in range(w):
            if not bg_mask[row_off + x]:
                fg_count += 1
                if x < r_min:
                    r_min = x
                if x > r_max:
                    r_max = x
        if r_max >= r_min:
            if y < min_y:
                min_y = y
            if y > max_y:
                max_y = y
            if r_min < min_x:
                min_x = r_min
            if r_max > max_x:
                max_x = r_max
            row_widths.append(r_max - r_min + 1)

    if fg_count < 1500 or max_x <= min_x or max_y <= min_y:
        return -300, None, {"err": "empty_fg"}

    bw = max_x - min_x + 1
    bh = max_y - min_y + 1
    aspect = bh / max(1, bw)
    fill_ratio = fg_count / (bw * bh)

    # Reject text/badge overlays near top-left or top-right inside bbox
    # Check horizontal center symmetry: a single upright bottle is well-centered & solid!
    cx_sum = 0
    cx_n = 0
    # Sample rows in middle 50% of bottle
    mid_y0 = min_y + int(bh * 0.25)
    mid_y1 = min_y + int(bh * 0.85)
    mid_gaps = 0
    mid_rows = 0
    for y in range(mid_y0, mid_y1, 3):
        mid_rows += 1
        row_off = y * w
        in_fg = False
        segments = 0
        for x in range(min_x, max_x + 1):
            is_fg = not bg_mask[row_off + x]
            if is_fg and not in_fg:
                segments += 1
                in_fg = True
            elif not is_fg:
                in_fg = False
            if is_fg:
                cx_sum += (x - min_x)
                cx_n += 1
        if segments > 1:
            mid_gaps += 1

    # Multiple horizontal segments means multiple bottles side-by-side or floating badges!
    multi_seg_ratio = mid_gaps / max(1, mid_rows)
    if multi_seg_ratio > 0.22:
        return -200, None, {"err": "multi_object", "multi_seg": round(multi_seg_ratio, 3)}

    min_a, max_a, ideal_a = CONTAINER_ASPECT.get(container_type, (1.7, 3.6, 2.7))
    if aspect < min_a * 0.82 or aspect > max_a * 1.18:
        return -100 - abs(aspect - ideal_a) * 30, None, {
            "err": "bad_aspect",
            "aspect": round(aspect, 2),
            "bw": bw,
            "bh": bh,
        }

    # Check fill ratio (single bottle fills ~70-95% of its bbox; a bottle + floating corner text fills <62%)
    if fill_ratio < 0.60:
        return -150, None, {"err": "sparse_bbox", "fill": round(fill_ratio, 3), "aspect": round(aspect, 2)}

    # Build clean anti-aliased alpha mask
    alpha_img = Image.new("L", (w, h), 255)
    apx = alpha_img.load()
    for y in range(h):
        row_off = y * w
        for x in range(w):
            if bg_mask[row_off + x]:
                apx[x, y] = 0
            else:
                # Soft feather for pixels immediately adjacent to background if very bright
                r, g, b, _ = px[x, y]
                lum = (r + g + b) / 3.0
                sat = max(r, g, b) - min(r, g, b)
                if lum > 228 and sat < 18:
                    # Check if touches bg
                    touches = False
                    for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                        if 0 <= nx < w and 0 <= ny < h and bg_mask[ny * w + nx]:
                            touches = True
                            break
                    if touches:
                        apx[x, y] = max(0, min(255, int((250 - lum) * 9)))

    # Slight 0.6px blur on alpha edge for crisp anti-aliasing against dark/lit vending interior
    alpha_soft = alpha_img.filter(ImageFilter.GaussianBlur(radius=0.6))
    # Keep interior solid
    spx = alpha_soft.load()
    for y in range(h):
        row_off = y * w
        for x in range(w):
            if not bg_mask[row_off + x] and apx[x, y] == 255:
                # only soften immediate 1px boundary
                if spx[x, y] < 240:
                    apx[x, y] = spx[x, y]
            elif bg_mask[row_off + x]:
                apx[x, y] = 0

    im.putalpha(alpha_img)

    # Crop tightly with tiny 4px margin
    pad = 4
    crop_box = (
        max(0, min_x - pad),
        max(0, min_y - pad),
        min(w, max_x + 1 + pad),
        min(h, max_y + 1 + pad),
    )
    cropped = im.crop(crop_box)

    # Normalize height to 420px while preserving aspect ratio
    target_h = 420
    cw, ch = cropped.size
    target_w = max(1, int(round(cw * (target_h / ch))))
    normalized = cropped.resize((target_w, target_h), Image.Resampling.LANCZOS)

    # Compute final quality score
    aspect_penalty = abs(aspect - ideal_a) * 28.0
    score = (
        100.0
        + border_ratio * 25.0
        + fill_ratio * 35.0
        - aspect_penalty
        - multi_seg_ratio * 80.0
        + min(bh, 550) / 25.0
    )
    return score, normalized, {
        "aspect": round(aspect, 2),
        "fill": round(fill_ratio, 3),
        "border": round(border_ratio, 3),
        "multi_seg": round(multi_seg_ratio, 3),
        "size": f"{cw}x{ch}",
    }


def process_one_drink(drink: dict, force: bool = False):
    did = drink["id"]
    out_path = OUT_DIR / f"{did}.png"
    if out_path.exists() and not force and drink.get("image_source_url"):
        return did, True, drink["image_source_url"], {"cached": True}

    candidates = search_yahoo_candidates(drink["search_query"], max_candidates=16)
    best_score = -9999
    best_img = None
    best_url = ""
    best_metrics = {}

    for url in candidates:
        raw = fetch_bytes(url, timeout=10)
        if not raw:
            continue
        score, img, metrics = remove_white_bg_and_score(raw, drink["container_type"])
        if score > best_score and img is not None:
            best_score = score
            best_img = img
            best_url = url
            best_metrics = metrics
            # Early exit if we found an ultra-clean studio shot!
            if score > 142 and metrics.get("multi_seg", 1) < 0.04 and metrics.get("fill", 0) > 0.72:
                break

    if best_img is not None:
        best_img.save(out_path, "PNG", optimize=True)
        return did, True, best_url, {"score": round(best_score, 1), **best_metrics}
    else:
        return did, False, "", {"err": "no_good_candidate", "tried": len(candidates)}


def make_contact_sheets(drinks: list[dict]):
    """Create 2 visual QA contact sheets (24 drinks per sheet) on dark-slate background."""
    per_sheet = 24
    cols = 6
    rows = 4
    cell_w, cell_h = 240, 300

    for sheet_idx in range(0, len(drinks), per_sheet):
        chunk = drinks[sheet_idx : sheet_idx + per_sheet]
        canvas = Image.new("RGB", (cols * cell_w, rows * cell_h), (42, 48, 58))
        draw = ImageDraw.Draw(canvas)

        for i, d in enumerate(chunk):
            c = i % cols
            r = i // cols
            x0 = c * cell_w
            y0 = r * cell_h
            # Light shelf strip to inspect alpha edges against both light and dark
            draw.rectangle([x0 + 6, y0 + 6, x0 + cell_w - 6, y0 + cell_h - 6], fill=(64, 72, 86), outline=(95, 105, 120))
            draw.rectangle([x0 + 6, y0 + cell_h - 54, x0 + cell_w - 6, y0 + cell_h - 6], fill=(26, 30, 36))

            img_path = OUT_DIR / f"{d['id']}.png"
            if img_path.exists():
                im = Image.open(img_path).convert("RGBA")
                max_h = 220
                max_w = 190
                scale = min(max_w / im.width, max_h / im.height)
                nw, nh = int(im.width * scale), int(im.height * scale)
                im_r = im.resize((nw, nh), Image.Resampling.LANCZOS)
                px = x0 + (cell_w - nw) // 2
                py = y0 + (cell_h - 56 - nh) + 2
                canvas.paste(im_r, (px, py), im_r)
            else:
                draw.text((x0 + 40, y0 + 110), "MISSING", fill=(255, 80, 80))

            label = f"{d['id']}\n{d['volume_label']} ({d['tier']})"
            draw.text((x0 + 12, y0 + cell_h - 46), label, fill=(235, 240, 248))

        out_sheet = QA_DIR / f"contact_sheet_{sheet_idx // per_sheet + 1}.png"
        canvas.save(out_sheet, "PNG")
        print(f"Saved QA sheet: {out_sheet}")


def main():
    only_ids = set(sys.argv[1:]) if len(sys.argv) > 1 else None
    force = bool(only_ids)

    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    drinks = [dict(r) for r in conn.execute("SELECT * FROM drinks ORDER BY tier, matchup_id, choice_slot")]

    targets = [d for d in drinks if not only_ids or d["id"] in only_ids]
    print(f"Fetching real studio photos for {len(targets)} drinks...")

    results = {}
    with ThreadPoolExecutor(max_workers=6) as ex:
        futs = {ex.submit(process_one_drink, d, force): d for d in targets}
        for fut in as_completed(futs):
            d = futs[fut]
            did, ok, url, info = fut.result()
            results[did] = (ok, url, info)
            status = "OK  " if ok else "FAIL"
            print(f"[{status}] {did:26s} {info}")
            if ok and url:
                conn.execute("UPDATE drinks SET image_source_url = ? WHERE id = ?", (url, did))

    conn.commit()

    # Re-export JSON with image_source_url updated
    from build_db import export_json
    export_json(conn)
    conn.close()

    ok_count = sum(1 for ok, _, _ in results.values() if ok)
    print(f"\nDone: {ok_count}/{len(targets)} images fetched successfully.")
    make_contact_sheets(drinks)


if __name__ == "__main__":
    main()
