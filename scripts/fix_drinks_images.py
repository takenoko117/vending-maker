#!/usr/bin/env python3
"""
Targeted fetcher for the 19 drinks that were missing or matched a seasonal variant.
Pairs listing titles with image URLs from Yahoo Shopping Japan so we strictly reject
unwanted variants (e.g. Ultra, Berry, 無糖, NEWATER, ラベルレス, etc.) and uses
conservative studio-white flood-fill tolerance for clear/white bottles.
"""

import collections
import io
import json
import re
import sqlite3
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from PIL import Image, ImageFilter

from fetch_images import (
    DB_PATH,
    OUT_DIR,
    HEADERS,
    CONTAINER_ASPECT,
    PREFERRED_STORE_TOKENS,
    fetch_bytes,
    make_contact_sheets,
)

# Exact queries + required/forbidden title keywords + white-bg tolerance
FIX_SPECS = {
    "suntory_tennensui": {
        "queries": ["4901777018686", "サントリー 天然水 550ml 1本"],
        "must": ["天然水"],
        "forbid": ["スパークリング", "レモン", "ラベルレス", "特水", "ヨーグリーナ", "きりっと", "2L", "2000"],
        "bg_tol": 12,
    },
    "pocari_sweat": {
        "queries": ["4987035332510", "大塚製薬 ポカリスエット 500ml 1本"],
        "must": ["ポカリスエット"],
        "forbid": ["イオンウォーター", "ラベルレス", "粉末", "パウダー", "ゼリー", "900", "2L", "300", "250"],
        "bg_tol": 12,
    },
    "aquarius": {
        "queries": ["4902102069359", "コカ・コーラ アクエリアス 500ml 1本"],
        "must": ["アクエリアス"],
        "forbid": ["NEWATER", "ニューウォーター", "ゼロ", "ZERO", "経口補水", "ラベルレス", "1日分のマルチ", "2L", "300"],
        "bg_tol": 12,
    },
    "wilkinson_tansan": {
        "queries": ["4514603325812", "アサヒ ウィルキンソン タンサン 500ml 1本"],
        "must": ["ウィルキンソン", "タンサン"],
        "forbid": ["レモン", "グレープフルーツ", "ウメ", "クラッシュ", "ラベルレス", "エクストラ", "マスカット", "ドライ"],
        "bg_tol": 10,
    },
    "ayataka_hojicha": {
        "queries": ["4902102127677", "綾鷹 ほうじ茶 525ml 1本", "綾鷹 ほうじ茶 525ml"],
        "must": ["綾鷹", "ほうじ茶"],
        "forbid": ["ラベルレス", "ラテ", "濃い", "2L", "280"],
        "bg_tol": 18,
    },
    "kirin_namacha": {
        "queries": ["4909411086428", "キリン 生茶 525ml 1本"],
        "must": ["生茶"],
        "forbid": ["ほうじ茶", "リッチ", "免疫", "プラズマ", "晴れ茶", "デカフェ", "ラベルレス", "2L"],
        "bg_tol": 18,
    },
    "kenko_mineral_mugicha": {
        "queries": ["4901085180266", "伊藤園 健康ミネラルむぎ茶 650ml 1本"],
        "must": ["健康ミネラルむぎ茶"],
        "forbid": ["黒豆", "ラベルレス", "ルイボス", "すっきり", "2L", "280", "濃縮"],
        "bg_tol": 18,
    },
    "fanta_orange": {
        "queries": ["4902102076401", "ファンタ オレンジ 500ml ペットボトル", "ファンタ オレンジ 500ml"],
        "must": ["ファンタ", "オレンジ"],
        "forbid": ["グレープ", "メロン", "レモン", "プレミア", "1.5L", "1500", "350", "250", "160"],
        "bg_tol": 14,
    },
    "kirin_lemon": {
        "queries": ["4909411085780", "キリンレモン 500ml ペットボトル", "キリン キリンレモン 500ml"],
        "must": ["キリンレモン"],
        "forbid": ["無糖", "午後の紅茶", "炭酸水", "1.5L", "450", "190"],
        "bg_tol": 11,
    },
    "gogo_milktea": {
        "queries": ["4909411086503", "キリン 午後の紅茶 ミルクティー 500ml 1本"],
        "must": ["午後の紅茶", "ミルクティー"],
        "forbid": ["無糖", "おいしい無糖", "ストレート", "レモン", "1.5L", "ホット", "280", "400"],
        "bg_tol": 16,
    },
    "georgia_the_latte": {
        "queries": ["4902102150989", "ジョージア THE ラテ 500ml", "ジョージア カフェラテ 500ml ペットボトル"],
        "must": ["ジョージア", "ラテ"],
        "forbid": ["ブラック", "微糖", "エメラルド", "280", "440", "ゼロ"],
        "bg_tol": 16,
    },
    "calpis_water": {
        "queries": ["4901340689213", "アサヒ カルピスウォーター 500ml 1本", "カルピスウォーター 500ml"],
        "must": ["カルピスウォーター"],
        "forbid": ["ソーダ", "リッチ", "濃いめ", "原液", "1.5L", "350", "280", "160", "冷凍"],
        "bg_tol": 10,
    },
    "cc_lemon": {
        "queries": ["4901777213326", "サントリー CCレモン 500ml 1本"],
        "must": ["レモン"],
        "forbid": ["ベリー", "Berry", "リフレッシュ", "ゼロ", "1.5L", "350", "160"],
        "bg_tol": 14,
    },
    "pepsi_nama_zero": {
        "queries": ["4901777361201", "ペプシ 生 BIG ゼロ 600ml 1本"],
        "must": ["ペプシ"],
        "forbid": ["レモン", "LEMON", "コーラ", "340", "1.5L"],
        "bg_tol": 16,
    },
    "boss_rainbow": {
        "queries": ["4901777232327", "サントリー ボス レインボーマウンテンブレンド 185g 1本"],
        "must": ["レインボー"],
        "forbid": ["贅沢", "無糖", "カフェオレ", "カフェベース"],
        "bg_tol": 18,
    },
    "georgia_emerald": {
        "queries": ["4902102112161", "ジョージア エメラルドマウンテンブレンド 185g 缶"],
        "must": ["エメラルドマウンテン"],
        "forbid": ["至福", "微糖", "ブラック", "カフェオレ", "170"],
        "bg_tol": 16,
    },
    "monster_energy": {
        "queries": ["4897036690017", "モンスターエナジー 355ml 缶 緑", "アサヒ モンスターエナジー 355ml"],
        "must": ["モンスター"],
        "forbid": ["ウルトラ", "ULTRA", "ゼロ", "パイプライン", "マンゴー", "キューバリブレ", "ピンク", "青", "白", "ロッシ", "スーパー", "ボトル", "500"],
        "bg_tol": 18,
    },
    "oronamin_c": {
        "queries": ["4987035089315", "大塚製薬 オロナミンC 120ml 1本"],
        "must": ["オロナミン"],
        "forbid": ["ロイヤルポリス", "ROYAL", "10本", "50本箱"],
        "bg_tol": 16,
    },
    "real_gold": {
        "queries": ["4902102061674", "コカ・コーラ リアルゴールド 190ml 缶", "リアルゴールド 190ml"],
        "must": ["リアルゴールド"],
        "forbid": ["ウルトラ", "ドラゴン", "ゼリー", "160", "120", "ボトル", "490", "X", "Y"],
        "bg_tol": 14,
    },
}


def search_paired_candidates(spec: dict, max_candidates: int = 24) -> list[tuple[str, str]]:
    """Return (title, highres_url) pairs filtered by must/forbid keywords."""
    pairs = []
    seen = set()
    must = [m.lower() for m in spec.get("must", [])]
    forbid = [f.lower() for f in spec.get("forbid", [])]

    for q in spec["queries"]:
        url = f"https://shopping.yahoo.co.jp/search?p={urllib.parse.quote(q)}"
        raw = fetch_bytes(url, timeout=15)
        if not raw:
            continue
        html = raw.decode("utf-8", errors="ignore")

        # Extract JSON-ish blocks where item name and item-shopping.c.yimg.jp appear close together
        # Yahoo Shopping embeds Next.js / structured item data with "name":"..." and "image":{"medium":"https://item-shopping.c.yimg.jp/..."}
        for m in re.finditer(r"https://item-shopping\.c\.yimg\.jp/i/[a-z]/([a-zA-Z0-9_\-]+)", html):
            token = m.group(1)
            if token in seen:
                continue
            start = max(0, m.start() - 700)
            end = min(len(html), m.end() + 700)
            ctx = html[start:end]
            # Try to extract nearby title/name
            tmatch = re.search(r'"(?:name|title)"\s*:\s*"([^"]{4,200})"', ctx)
            altmatch = re.search(r'alt="([^"]{4,200})"', ctx)
            title = (tmatch.group(1) if tmatch else (altmatch.group(1) if altmatch else "")).lower()

            if title:
                if any(f in title for f in forbid):
                    continue
                if must and not any(req in title for req in must):
                    continue

            seen.add(token)
            pairs.append((token, title, f"https://item-shopping.c.yimg.jp/i/n/{token}"))

    def prio(item):
        token, title, _ = item
        low = token.lower()
        p = 100
        for idx, pref in enumerate(PREFERRED_STORE_TOKENS):
            if pref in low:
                p = idx
                break
        if "1本" in title or "バラ" in title:
            p -= 20
        return p

    pairs.sort(key=prio)
    return [(t, u) for _, t, u in pairs[:max_candidates]]


def process_candidate_conservative(img_bytes: bytes, container_type: str, bg_tol: int = 14):
    """Conservative white-background cutout preserving bright/white/clear bottles."""
    try:
        im = Image.open(io.BytesIO(img_bytes)).convert("RGBA")
    except Exception:
        return -999, None, {"err": "decode"}

    w, h = im.size
    if w < 180 or h < 180:
        return -999, None, {"err": "small"}

    px = im.load()

    def is_bg(r, g, b, tol=bg_tol):
        return r >= 255 - tol and g >= 255 - tol and b >= 255 - tol and (max(r, g, b) - min(r, g, b)) <= min(12, tol)

    # Check border whiteness
    bt, bw_cnt = 0, 0
    for x in range(0, w, 2):
        for y in (0, 2, h - 3, h - 1):
            bt += 1
            if is_bg(*px[x, y][:3], tol=max(bg_tol, 16)):
                bw_cnt += 1
    for y in range(0, h, 2):
        for x in (0, 2, w - 3, w - 1):
            bt += 1
            if is_bg(*px[x, y][:3], tol=max(bg_tol, 16)):
                bw_cnt += 1
    border_ratio = bw_cnt / max(1, bt)
    if border_ratio < 0.85:
        return -500, None, {"err": "border", "r": round(border_ratio, 2)}

    # Flood fill from edges
    visited = bytearray(w * h)
    bg_mask = bytearray(w * h)
    q = collections.deque()

    def seed(x, y):
        idx = y * w + x
        if visited[idx]:
            return
        if is_bg(*px[x, y][:3], tol=bg_tol):
            visited[idx] = 1
            bg_mask[idx] = 1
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
                if not visited[nidx] and is_bg(*px[nx, ny][:3], tol=bg_tol):
                    visited[nidx] = 1
                    bg_mask[nidx] = 1
                    q.append((nx, ny))

    # Find connected components of foreground to reject floating "×30" or corner text!
    # Keep ONLY the largest connected foreground component (the bottle itself!).
    comp_id = [-1] * (w * h)
    comps = []
    for y in range(h):
        row_off = y * w
        for x in range(w):
            idx = row_off + x
            if not bg_mask[idx] and comp_id[idx] == -1:
                cid = len(comps)
                cq = collections.deque([(x, y)])
                comp_id[idx] = cid
                cnt = 0
                cmin_x, cmin_y, cmax_x, cmax_y = x, y, x, y
                while cq:
                    cx, cy = cq.popleft()
                    cnt += 1
                    if cx < cmin_x: cmin_x = cx
                    if cx > cmax_x: cmax_x = cx
                    if cy < cmin_y: cmin_y = cy
                    if cy > cmax_y: cmax_y = cy
                    for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                        if 0 <= nx < w and 0 <= ny < h:
                            nidx = ny * w + nx
                            if not bg_mask[nidx] and comp_id[nidx] == -1:
                                comp_id[nidx] = cid
                                cq.append((nx, ny))
                comps.append((cnt, cmin_x, cmin_y, cmax_x, cmax_y, cid))

    if not comps:
        return -400, None, {"err": "empty"}

    comps.sort(reverse=True)
    main_cnt, min_x, min_y, max_x, max_y, main_cid = comps[0]
    total_fg = sum(c[0] for c in comps)

    # Reject if secondary components are huge (means multiple bottles or big promotional graphic)
    other_fg_ratio = (total_fg - main_cnt) / max(1, total_fg)
    if other_fg_ratio > 0.14:
        return -250, None, {"err": "extra_objects", "other_ratio": round(other_fg_ratio, 3)}

    bw = max_x - min_x + 1
    bh = max_y - min_y + 1
    aspect = bh / max(1, bw)
    fill_ratio = main_cnt / (bw * bh)

    min_a, max_a, ideal_a = CONTAINER_ASPECT.get(container_type, (1.6, 3.6, 2.7))
    if aspect < min_a * 0.80 or aspect > max_a * 1.22:
        return -150, None, {"err": "aspect", "a": round(aspect, 2)}
    if fill_ratio < 0.56:
        return -150, None, {"err": "fill", "f": round(fill_ratio, 2)}

    # Build alpha strictly from main_cid (automatically deletes tiny stray "×24" or dust!)
    alpha = Image.new("L", (w, h), 0)
    apx = alpha.load()
    for y in range(min_y, max_y + 1):
        row_off = y * w
        for x in range(min_x, max_x + 1):
            if comp_id[row_off + x] == main_cid:
                apx[x, y] = 255

    alpha_soft = alpha.filter(ImageFilter.GaussianBlur(radius=0.55))
    spx = alpha_soft.load()
    for y in range(min_y, max_y + 1):
        row_off = y * w
        for x in range(min_x, max_x + 1):
            if comp_id[row_off + x] == main_cid and spx[x, y] < 240:
                apx[x, y] = spx[x, y]

    im.putalpha(alpha)
    pad = 4
    cropped = im.crop((max(0, min_x - pad), max(0, min_y - pad), min(w, max_x + 1 + pad), min(h, max_y + 1 + pad)))
    target_h = 420
    cw, ch = cropped.size
    normalized = cropped.resize((max(1, int(round(cw * target_h / ch))), target_h), Image.Resampling.LANCZOS)

    score = 100 + border_ratio * 25 + fill_ratio * 35 - abs(aspect - ideal_a) * 24 - other_fg_ratio * 90 + min(bh, 550) / 25.0
    return score, normalized, {"aspect": round(aspect, 2), "fill": round(fill_ratio, 3), "other": round(other_fg_ratio, 3)}


def fix_one(drink: dict, spec: dict):
    did = drink["id"]
    candidates = search_paired_candidates(spec, max_candidates=24)
    best_score = -9999
    best_img = None
    best_url = ""
    best_info = {}

    for title, url in candidates:
        raw = fetch_bytes(url, timeout=10)
        if not raw:
            continue
        score, img, info = process_candidate_conservative(raw, drink["container_type"], bg_tol=spec.get("bg_tol", 14))
        if score > best_score and img is not None:
            best_score = score
            best_img = img
            best_url = url
            best_info = {"score": round(score, 1), **info}
            if score > 142 and info.get("fill", 0) > 0.72 and info.get("other", 1) < 0.02:
                break

    if best_img is not None:
        best_img.save(OUT_DIR / f"{did}.png", "PNG", optimize=True)
        return did, True, best_url, best_info
    return did, False, "", {"err": "none", "tried": len(candidates)}


def main():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    drinks = {r["id"]: dict(r) for r in conn.execute("SELECT * FROM drinks")}

    with ThreadPoolExecutor(max_workers=6) as ex:
        futs = {ex.submit(fix_one, drinks[did], spec): did for did, spec in FIX_SPECS.items()}
        for fut in as_completed(futs):
            did, ok, url, info = fut.result()
            print(f"[{'OK  ' if ok else 'FAIL'}] {did:26s} {info}")
            if ok and url:
                conn.execute("UPDATE drinks SET image_source_url = ? WHERE id = ?", (url, did))

    conn.commit()
    from build_db import export_json
    export_json(conn)

    all_drinks = [dict(r) for r in conn.execute("SELECT * FROM drinks ORDER BY tier, matchup_id, choice_slot")]
    conn.close()
    make_contact_sheets(all_drinks)


if __name__ == "__main__":
    main()
