#!/usr/bin/env python3
"""
High-speed real studio photo fetcher for all missing drinks in the 200-drink DB.
- Skips already downloaded PNGs unless IDs are explicitly passed on CLI.
- Uses Yahoo Shopping Japan title+image pairing with strict must/forbid filtering.
- Fast 180px thumbnail scoring to screen candidates (~10x faster!), then runs
  full-resolution largest-component anti-aliased white-bg cutout ONLY on the winner.
"""

import collections
import io
import json
import re
import sqlite3
import sys
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

from build_db import export_json

SEARCH_LOCK = threading.Lock()
LAST_SEARCH_TS = [0.0]

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = ROOT / "data" / "vending_drinks.db"
OUT_DIR = ROOT / "public" / "images" / "drinks"
QA_DIR = ROOT / "data" / "qa"

OUT_DIR.mkdir(parents=True, exist_ok=True)
QA_DIR.mkdir(parents=True, exist_ok=True)

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    "Accept-Language": "ja,en-US;q=0.9,en;q=0.8",
}

PREFERRED_STORES = [
    "rd-lohaco", "lohaco", "tanomail", "matsukiyo", "sundrug",
    "tsuruha", "misonoya", "nakae", "felicity", "drink", "sake",
]

CONTAINER_ASPECT = {
    "pet_tall": (2.2, 3.9, 3.05),
    "pet_std": (2.0, 3.7, 2.85),
    "pet_small": (1.65, 3.1, 2.3),
    "bottle_can": (1.85, 3.3, 2.55),
    "can_tall": (1.85, 3.1, 2.45),
    "can_slim": (2.0, 3.4, 2.6),
    "can_short": (1.45, 2.4, 1.95),
    "mini_bottle": (1.85, 3.3, 2.55),
}


def fetch_bytes(url: str, timeout: int = 10) -> bytes | None:
    try:
        req = urllib.request.Request(url, headers=HEADERS)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()
    except Exception:
        return None


def polite_search_html(url: str) -> str:
    with SEARCH_LOCK:
        elapsed = time.time() - LAST_SEARCH_TS[0]
        if elapsed < 0.45:
            time.sleep(0.45 - elapsed)
        LAST_SEARCH_TS[0] = time.time()
    for attempt in range(2):
        raw = fetch_bytes(url, timeout=14)
        if raw:
            return raw.decode("utf-8", errors="ignore")
        time.sleep(1.5 * (attempt + 1))
    return ""


def search_candidates(drink: dict, max_cands: int = 16) -> list[tuple[str, str]]:
    must = [k.lower() for k in json.loads(drink["must_kw"] or "[]")]
    forbid = [k.lower() for k in json.loads(drink["forbid_kw"] or "[]")]
    q_base = drink["search_query"]
    # Clean LOHACO studio catalog first (tiny fast HTML, pure white studio shots!), fallback to Yahoo Shopping
    search_urls = [
        f"https://lohaco.yahoo.co.jp/search?p={urllib.parse.quote(q_base)}",
        f"https://lohaco.yahoo.co.jp/search?p={urllib.parse.quote(drink['name'])}",
        f"https://shopping.yahoo.co.jp/search?p={urllib.parse.quote(q_base)}",
    ]

    pairs = []
    seen = set()
    for s_idx, url in enumerate(search_urls):
        html = polite_search_html(url)
        if not html:
            continue
        for m in re.finditer(r"https://item-shopping\.c\.yimg\.jp/i/[a-z]/([a-zA-Z0-9_\-]+)", html):
            token = m.group(1)
            if token in seen:
                continue
            start = max(0, m.start() - 650)
            end = min(len(html), m.end() + 650)
            ctx = html[start:end]
            tmatch = re.search(r'"(?:name|title)"\s*:\s*"([^"]{4,220})"', ctx)
            altmatch = re.search(r'alt="([^"]{4,220})"', ctx)
            title = (tmatch.group(1) if tmatch else (altmatch.group(1) if altmatch else "")).lower()

            if title:
                if any(f in title for f in forbid):
                    continue
                if must and not any(req in title for req in must):
                    continue

            seen.add(token)
            pairs.append((token, title, f"https://item-shopping.c.yimg.jp/i/n/{token}"))
        # If first LOHACO query already yielded >= 5 clean studio candidates, no need for extra queries!
        if s_idx == 0 and len(pairs) >= 5:
            break
        if len(pairs) >= max_cands:
            break

    def prio(item):
        token, title, _ = item
        low = token.lower()
        p = 100
        for idx, pref in enumerate(PREFERRED_STORES):
            if pref in low:
                p = idx
                break
        if "1本" in title or "バラ" in title:
            p -= 18
        return p

    pairs.sort(key=prio)
    return [(t, u) for _, t, u in pairs[:max_cands]]


def fast_score_candidate(img_bytes: bytes, container_type: str, bg_tol: int):
    """Fast 180px thumbnail analysis to pick the cleanest single-bottle studio shot."""
    try:
        im_full = Image.open(io.BytesIO(img_bytes)).convert("RGBA")
    except Exception:
        return -999, None, {"err": "decode"}

    fw, fh = im_full.size
    if fw < 180 or fh < 180:
        return -999, None, {"err": "small"}

    # Downscale to ~180px for ultra-fast screening
    scale = 180.0 / max(fw, fh)
    w, h = max(1, int(fw * scale)), max(1, int(fh * scale))
    im = im_full.resize((w, h), Image.Resampling.BILINEAR)
    px = im.load()

    def is_bg(r, g, b, tol=bg_tol):
        return r >= 255 - tol and g >= 255 - tol and b >= 255 - tol and (max(r, g, b) - min(r, g, b)) <= min(12, max(6, tol))

    # Border whiteness check
    bt, bw_cnt = 0, 0
    for x in range(w):
        for y in (0, 1, h - 2, h - 1):
            bt += 1
            if is_bg(*px[x, y][:3], tol=max(bg_tol, 16)):
                bw_cnt += 1
    for y in range(h):
        for x in (0, 1, w - 2, w - 1):
            bt += 1
            if is_bg(*px[x, y][:3], tol=max(bg_tol, 16)):
                bw_cnt += 1
    border_ratio = bw_cnt / max(1, bt)
    if border_ratio < 0.86:
        return -500, None, {"err": "border"}

    # Flood fill background
    bg = bytearray(w * h)
    q = collections.deque()

    def seed(x, y):
        idx = y * w + x
        if not bg[idx] and is_bg(*px[x, y][:3], tol=bg_tol):
            bg[idx] = 1
            q.append((x, y))

    for x in range(w):
        seed(x, 0)
        seed(x, h - 1)
    for y in range(h):
        seed(0, y)
        seed(w - 1, y)

    while q:
        x, y = q.popleft()
        for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
            if 0 <= nx < w and 0 <= ny < h:
                nidx = ny * w + nx
                if not bg[nidx] and is_bg(*px[nx, ny][:3], tol=bg_tol):
                    bg[nidx] = 1
                    q.append((nx, ny))

    # Connected components on 180px grid
    comp = [-1] * (w * h)
    comps = []
    for y in range(h):
        roff = y * w
        for x in range(w):
            idx = roff + x
            if not bg[idx] and comp[idx] == -1:
                cid = len(comps)
                cq = collections.deque([(x, y)])
                comp[idx] = cid
                cnt = 0
                x0 = x1 = x
                y0 = y1 = y
                while cq:
                    cx, cy = cq.popleft()
                    cnt += 1
                    if cx < x0: x0 = cx
                    if cx > x1: x1 = cx
                    if cy < y0: y0 = cy
                    if cy > y1: y1 = cy
                    for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                        if 0 <= nx < w and 0 <= ny < h:
                            nidx = ny * w + nx
                            if not bg[nidx] and comp[nidx] == -1:
                                comp[nidx] = cid
                                cq.append((nx, ny))
                comps.append((cnt, x0, y0, x1, y1))

    if not comps:
        return -400, None, {"err": "empty"}

    comps.sort(reverse=True)
    main_cnt, x0, y0, x1, y1 = comps[0]
    total_fg = sum(c[0] for c in comps)
    other_ratio = (total_fg - main_cnt) / max(1, total_fg)
    if other_ratio > 0.14:
        return -250, None, {"err": "multi_obj"}

    bw = x1 - x0 + 1
    bh = y1 - y0 + 1
    aspect = bh / max(1, bw)
    fill = main_cnt / (bw * bh)

    min_a, max_a, ideal_a = CONTAINER_ASPECT.get(container_type, (1.6, 3.7, 2.7))
    if aspect < min_a * 0.78 or aspect > max_a * 1.24:
        return -150, None, {"err": "aspect", "a": round(aspect, 2)}
    if fill < 0.56:
        return -150, None, {"err": "fill", "f": round(fill, 2)}

    score = 100.0 + border_ratio * 25.0 + fill * 35.0 - abs(aspect - ideal_a) * 24.0 - other_ratio * 90.0 + min(fh, 600) / 28.0
    return score, im_full, {"aspect": round(aspect, 2), "fill": round(fill, 3), "other": round(other_ratio, 3)}


def cutout_full_res(im: Image.Image, bg_tol: int) -> Image.Image:
    """High-resolution largest-component studio cutout normalized to height=420px."""
    w, h = im.size
    px = im.load()

    def is_bg(r, g, b):
        return r >= 255 - bg_tol and g >= 255 - bg_tol and b >= 255 - bg_tol and (max(r, g, b) - min(r, g, b)) <= min(12, max(6, bg_tol))

    bg = bytearray(w * h)
    q = collections.deque()

    def seed(x, y):
        idx = y * w + x
        if not bg[idx] and is_bg(*px[x, y][:3]):
            bg[idx] = 1
            q.append((x, y))

    for x in range(w):
        seed(x, 0)
        seed(x, h - 1)
    for y in range(h):
        seed(0, y)
        seed(w - 1, y)

    while q:
        x, y = q.popleft()
        for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
            if 0 <= nx < w and 0 <= ny < h:
                nidx = ny * w + nx
                if not bg[nidx] and is_bg(*px[nx, ny][:3]):
                    bg[nidx] = 1
                    q.append((nx, ny))

    # Largest connected foreground component (eliminates stray "×24" badges)
    comp = [-1] * (w * h)
    best_comp = (-1, 0, 0, w - 1, h - 1, -1)
    cid = 0
    for y in range(h):
        roff = y * w
        for x in range(w):
            idx = roff + x
            if not bg[idx] and comp[idx] == -1:
                cq = collections.deque([(x, y)])
                comp[idx] = cid
                cnt = 0
                x0 = x1 = x
                y0 = y1 = y
                while cq:
                    cx, cy = cq.popleft()
                    cnt += 1
                    if cx < x0: x0 = cx
                    if cx > x1: x1 = cx
                    if cy < y0: y0 = cy
                    if cy > y1: y1 = cy
                    for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                        if 0 <= nx < w and 0 <= ny < h:
                            nidx = ny * w + nx
                            if not bg[nidx] and comp[nidx] == -1:
                                comp[nidx] = cid
                                cq.append((nx, ny))
                if cnt > best_comp[0]:
                    best_comp = (cnt, x0, y0, x1, y1, cid)
                cid += 1

    _, min_x, min_y, max_x, max_y, main_cid = best_comp
    alpha = Image.new("L", (w, h), 0)
    apx = alpha.load()
    for y in range(min_y, max_y + 1):
        roff = y * w
        for x in range(min_x, max_x + 1):
            if comp[roff + x] == main_cid:
                apx[x, y] = 255

    alpha_soft = alpha.filter(ImageFilter.GaussianBlur(radius=0.55))
    spx = alpha_soft.load()
    for y in range(min_y, max_y + 1):
        roff = y * w
        for x in range(min_x, max_x + 1):
            if comp[roff + x] == main_cid and spx[x, y] < 240:
                apx[x, y] = spx[x, y]

    im.putalpha(alpha)
    pad = 4
    cropped = im.crop((max(0, min_x - pad), max(0, min_y - pad), min(w, max_x + 1 + pad), min(h, max_y + 1 + pad)))
    target_h = 420
    cw, ch = cropped.size
    return cropped.resize((max(1, int(round(cw * target_h / ch))), target_h), Image.Resampling.LANCZOS)


def process_drink(drink: dict):
    did = drink["id"]
    bg_tol = int(drink.get("bg_tol") or 14)
    cands = search_candidates(drink, max_cands=16)

    best_score = -9999
    best_im = None
    best_url = ""
    best_info = {}

    for title, url in cands:
        raw = fetch_bytes(url, timeout=9)
        if not raw:
            continue
        score, im_full, info = fast_score_candidate(raw, drink["container_type"], bg_tol)
        if score > best_score and im_full is not None:
            best_score = score
            best_im = im_full
            best_url = url
            best_info = {"score": round(score, 1), **info}
            if score > 142 and info.get("fill", 0) > 0.72 and info.get("other", 1) < 0.02:
                break

    if best_im is not None:
        final_img = cutout_full_res(best_im, bg_tol)
        final_img.save(OUT_DIR / f"{did}.png", "PNG", optimize=True)
        return did, True, best_url, best_info
    return did, False, "", {"err": "none", "tried": len(cands)}


def make_qa_sheets_for_list(drinks: list[dict], prefix: str = "new_sheet"):
    per_sheet = 32
    cols, rows = 8, 4
    cell_w, cell_h = 200, 260
    for si in range(0, len(drinks), per_sheet):
        chunk = drinks[si : si + per_sheet]
        canvas = Image.new("RGB", (cols * cell_w, rows * cell_h), (42, 48, 58))
        draw = ImageDraw.Draw(canvas)
        for i, d in enumerate(chunk):
            c, r = i % cols, i // cols
            x0, y0 = c * cell_w, r * cell_h
            draw.rectangle([x0 + 5, y0 + 5, x0 + cell_w - 5, y0 + cell_h - 5], fill=(64, 72, 86), outline=(95, 105, 120))
            draw.rectangle([x0 + 5, y0 + cell_h - 42, x0 + cell_w - 5, y0 + cell_h - 5], fill=(24, 28, 34))
            p = OUT_DIR / f"{d['id']}.png"
            if p.exists():
                im = Image.open(p).convert("RGBA")
                sc = min(165 / im.width, 198 / im.height)
                nw, nh = int(im.width * sc), int(im.height * sc)
                im_r = im.resize((nw, nh), Image.Resampling.LANCZOS)
                canvas.paste(im_r, (x0 + (cell_w - nw) // 2, y0 + (cell_h - 44 - nh)), im_r)
            else:
                draw.text((x0 + 50, y0 + 100), "MISSING", fill=(255, 80, 80))
            draw.text((x0 + 9, y0 + cell_h - 36), f"{d['id'][:22]}\n{d['volume_label']}", fill=(235, 240, 248))
        out = QA_DIR / f"{prefix}_{si // per_sheet + 1}.png"
        canvas.save(out, "PNG")
        print(f"Saved QA sheet: {out}", flush=True)


def main():
    only_ids = set(sys.argv[1:]) if len(sys.argv) > 1 else None
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    all_drinks = [dict(r) for r in conn.execute("SELECT * FROM drinks ORDER BY tier, matchup_id, id")]

    if only_ids:
        targets = [d for d in all_drinks if d["id"] in only_ids]
    else:
        targets = [d for d in all_drinks if not (OUT_DIR / f"{d['id']}.png").exists()]

    print(f"Total drinks in DB: {len(all_drinks)} | Missing/target to fetch: {len(targets)}", flush=True)

    ok_cnt = 0
    failed = []
    with ThreadPoolExecutor(max_workers=4) as ex:
        futs = {ex.submit(process_drink, d): d for d in targets}
        for fut in as_completed(futs):
            did, ok, url, info = fut.result()
            if ok:
                ok_cnt += 1
                conn.execute("UPDATE drinks SET image_source_url = ? WHERE id = ?", (url, did))
                if ok_cnt % 10 == 0:
                    conn.commit()
            else:
                failed.append(did)
            print(f"[{'OK  ' if ok else 'FAIL'}] {did:28s} {info}", flush=True)

    conn.commit()
    export_json(conn)
    conn.close()

    print(f"\nFinished: {ok_cnt}/{len(targets)} succeeded. Failed ({len(failed)}): {failed}", flush=True)
    if targets:
        make_qa_sheets_for_list(targets, prefix="new_drinks_qa")


if __name__ == "__main__":
    main()
