#!/usr/bin/env python3
"""
Fetch exact real studio bottle/can photos via Bing Images for any missing
or QA-flagged drinks, run fast 180px white-background studio screening,
and save crisp full-res transparent PNG cutouts + QA sheet.
"""

import re
import sqlite3
import sys
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

BING_LOCK = threading.Lock()
LAST_BING = [0.0]

from fetch_200_images import (
    DB_PATH,
    OUT_DIR,
    fetch_bytes,
    fast_score_candidate,
    cutout_full_res,
    make_qa_sheets_for_list,
)
from build_db import export_json

# 51 drinks (30 missing + 21 QA-flagged mismatches) with crisp studio-photo queries
BING_FIX_QUERIES = {
    # --- Missing 30 ---
    "wonda_kiwami_bitou": "アサヒ ワンダ 極 微糖 370g ボトル缶",
    "dydo_saratto_orange": "ダイドー さらっとしぼったオレンジ 375g 缶",
    "wonda_kiwami_cafeole": "アサヒ ワンダ 極 カフェオレ 370g ボトル缶",
    "bistro_boss_corn": "サントリー ビストロボス コーンスープ 185g 缶",
    "dydo_corn_potage": "ダイドー 濃厚リッチコーンポタージュ 185g 缶",
    "dydo_onion_consomme": "ダイドー コクグランタイム オニオンコンソメ 185g 缶",
    "jikkuri_onion": "ポッカサッポロ じっくりコトコト 濃厚オニオンコンソメ 190g 缶",
    "pepsi_nama_zero_lemon": "サントリー ペプシ 生 BIG ゼロ レモン 600ml ペットボトル",
    "fanta_melon_soda": "コカ・コーラ ファンタ メロンソーダ 500ml ペットボトル",
    "mitsuya_remora": "アサヒ 三ツ矢サイダー レモラ 570ml ペットボトル",
    "fanta_premier_grape": "コカ・コーラ ファンタ プレミアグレープ 380ml ペットボトル",
    "fanta_yogurush": "コカ・コーラ ファンタ ヨーグルラッシュ 380ml ペットボトル",
    "mitsuya_tokuno_peach": "アサヒ 三ツ矢 特濃ピーチスカッシュ 500ml ペットボトル",
    "mitsuya_ume": "アサヒ 三ツ矢 梅 500ml ペットボトル",
    "orangina_airry": "サントリー オランジーナ 420ml ペットボトル",
    "kochakaden_orange": "コカ・コーラ 紅茶花伝 クラフティー 贅沢しぼりオレンジティー 440ml ペットボトル",
    "kochakaden_peach": "コカ・コーラ 紅茶花伝 クラフティー 贅沢しぼりピーチティー 440ml ペットボトル",
    "georgia_the_bitou": "コカ・コーラ ジョージア THE 微糖 500ml ペットボトル",
    "georgia_the_black": "コカ・コーラ ジョージア THE ブラック 500ml ペットボトル",
    "calpis_therich": "アサヒ カルピス THE RICH 490ml ペットボトル",
    "real_gold_ultracharge": "コカ・コーラ リアルゴールド ウルトラチャージ レモン 490ml ペットボトル",
    "ilohas_momo": "い・ろ・は・す もも 540ml ペットボトル",
    "ilohas_nashi": "い・ろ・は・す なし 540ml ペットボトル",
    "ayataka_chaba_no_amami": "コカ・コーラ 綾鷹 茶葉のあまみ 525ml ペットボトル",
    "kirin_namacha_houji": "キリン 生茶 ほうじ煎茶 525ml ペットボトル",
    "asahi_jurokucha_plus": "アサヒ 十六茶プラス 630ml ペットボトル",
    "the_strong_sparkling": "サントリー THE STRONG 天然水スパークリング 510ml ペットボトル",
    "wilkinson_grapefruit": "アサヒ ウィルキンソン タンサン グレープフルーツ 500ml ペットボトル",
    "wilkinson_ume": "アサヒ ウィルキンソン タンサン ウメ 500ml ペットボトル",
    "asahi_karada_calpis": "アサヒ カラダカルピス BIO 430ml ペットボトル",
    # --- QA-flagged 21 mismatches ---
    "jikkuri_clam_chowder": "ポッカサッポロ じっくりコトコト 濃厚クラムチャウダー 190g 缶",
    "morinaga_amazake": "森永 甘酒 190g 缶 赤",
    "gogo_hot_milktea": "キリン 午後の紅茶 ミルクティー ホット 280ml ペットボトル",
    "hot_calpis": "アサヒ ほっとカルピス 280ml ペットボトル",
    "morinaga_cocoa_can": "森永 ココア 190g 缶",
    "coca_cola_plus": "コカ・コーラ プラス 470ml ペットボトル 白",
    "coca_cola_zero": "コカ・コーラ ゼロ 500ml ペットボトル 黒",
    "coca_cola_zero_caffeine": "コカ・コーラ ゼロカフェイン 500ml ペットボトル 金",
    "pepsi_nama_cola": "サントリー ペプシ 生 BIG コーラ 600ml ペットボトル",
    "mitsuya_zero": "アサヒ 三ツ矢サイダー ゼロストロング 500ml ペットボトル",
    "bireleys_orange": "アサヒ バヤリース オレンジ 470ml ペットボトル",
    "itoen_ichinichi_yasai": "伊藤園 1日分の野菜 265g ペットボトル",
    "tropicana_orange": "キリン トロピカーナ 100% オレンジ 330ml ペットボトル",
    "fire_oneday_black": "キリン ファイア ワンデイ ブラック 600ml ペットボトル",
    "skal_white": "南日本酪農協同 愛のスコール 500ml ペットボトル",
    "oiocha_genmaicha": "伊藤園 おーいお茶 玄米茶 600ml ペットボトル",
    "suntory_kuro_oolong": "サントリー 黒烏龍茶 350ml ペットボトル",
    "suntory_oolong": "サントリー 烏龍茶 525ml ペットボトル",
    "green_dakara": "サントリー GREEN DA・KA・RA 600ml ペットボトル",
    "tokucha_jasmine": "サントリー 伊右衛門 特茶 ジャスミン 500ml ペットボトル",
    "itoen_oiocha_jasmine": "サントリー 伊右衛門 ジャスミン 600ml ペットボトル",
}


def search_bing_murls(query: str, max_urls: int = 26) -> list[str]:
    url = "https://www.bing.com/images/async?q=" + urllib.parse.quote(query) + "&first=1&count=35&mmasync=1"
    with BING_LOCK:
        elapsed = time.time() - LAST_BING[0]
        if elapsed < 0.55:
            time.sleep(0.55 - elapsed)
        LAST_BING[0] = time.time()
    raw = fetch_bytes(url, timeout=12)
    if not raw:
        return []
    html = raw.decode("utf-8", errors="ignore")
    urls = re.findall(r'murl&quot;:&quot;(https?://[^&]+?)&quot;', html)
    # Prioritize clean Japanese e-commerce & official manufacturer CDNs
    preferred_hosts = [
        "item-shopping.c.yimg.jp",
        "lohaco",
        "m.media-amazon.com",
        "images-na.ssl-images-amazon.com",
        "suntory.co.jp",
        "coca-cola.com",
        "asahiinryo.co.jp",
        "kirin.co.jp",
        "itoen.jp",
        "dydo.co.jp",
        "pokkasapporo-fb.jp",
        "thumbnail.image.rakuten.co.jp",
        "tshop.r10s.jp",
        "askul.c.yimg.jp",
        "cdn.shopify.com",
    ]
    seen = set()
    uniq = []
    for u in urls:
        u = u.replace("\\u002f", "/")
        if u in seen:
            continue
        seen.add(u)
        uniq.append(u)

    def prio(u):
        lu = u.lower()
        for idx, h in enumerate(preferred_hosts):
            if h in lu:
                return idx
        return 100

    uniq.sort(key=prio)
    return uniq[:max_urls]


def fix_drink(drink: dict, query: str):
    did = drink["id"]
    bg_tol = int(drink.get("bg_tol") or 14)
    # For white/transparent bottles use strict threshold
    if did in ("coca_cola_plus", "ilohas_momo", "ilohas_nashi", "calpis_therich", "green_dakara", "the_strong_sparkling", "wilkinson_grapefruit", "wilkinson_ume", "asahi_karada_calpis", "skal_white", "mitsuya_zero"):
        bg_tol = 9

    urls = search_bing_murls(query, max_urls=22)
    best = (-9999, None, "", {})
    for u in urls:
        raw = fetch_bytes(u, timeout=8)
        if not raw:
            continue
        sc, im_full, info = fast_score_candidate(raw, drink["container_type"], bg_tol)
        if sc > best[0] and im_full is not None:
            best = (sc, im_full, u, info)
            if sc > 144 and info.get("fill", 0) > 0.74 and info.get("other", 1) < 0.02:
                break

    if best[1] is not None:
        out_im = cutout_full_res(best[1], bg_tol)
        out_im.save(OUT_DIR / f"{did}.png", "PNG", optimize=True)
        return did, True, best[2], {"score": round(best[0], 1), **best[3]}
    return did, False, "", {"err": "none", "tried": len(urls)}


def main():
    only = set(sys.argv[1:]) if len(sys.argv) > 1 else None
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    drinks = {r["id"]: dict(r) for r in conn.execute("SELECT * FROM drinks")}

    items = [(drinks[did], q) for did, q in BING_FIX_QUERIES.items() if not only or did in only]
    print(f"Fixing {len(items)} drinks via Bing Images studio search...", flush=True)

    ok_cnt = 0
    failed = []
    with ThreadPoolExecutor(max_workers=4) as ex:
        futs = {ex.submit(fix_drink, d, q): d for d, q in items}
        for fut in as_completed(futs):
            did, ok, url, info = fut.result()
            if ok:
                ok_cnt += 1
                conn.execute("UPDATE drinks SET image_source_url = ? WHERE id = ?", (url, did))
            else:
                failed.append(did)
            print(f"[{'OK  ' if ok else 'FAIL'}] {did:26s} {info}", flush=True)

    conn.commit()
    export_json(conn)
    conn.close()
    print(f"\nBing Fix done: {ok_cnt}/{len(items)} succeeded. Failed ({len(failed)}): {failed}", flush=True)
    make_qa_sheets_for_list([d for d, _ in items], prefix="bing_fix_qa")


if __name__ == "__main__":
    main()
