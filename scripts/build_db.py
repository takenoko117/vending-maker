#!/usr/bin/env python3
"""
Build the expanded 200-drink SQLite database (data/vending_drinks.db)
and export public/data/drinks_db.json.
Preserves any previously stored image_source_url values.
"""

import json
import sqlite3
from pathlib import Path
from catalog_200 import POOLS

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
PUBLIC_DATA_DIR = ROOT / "public" / "data"
DB_PATH = DATA_DIR / "vending_drinks.db"
JSON_PATH = PUBLIC_DATA_DIR / "drinks_db.json"

DATA_DIR.mkdir(parents=True, exist_ok=True)
PUBLIC_DATA_DIR.mkdir(parents=True, exist_ok=True)


def load_existing_urls() -> dict[str, str]:
    if not DB_PATH.exists():
        return {}
    try:
        conn = sqlite3.connect(DB_PATH)
        rows = conn.execute("SELECT id, image_source_url FROM drinks").fetchall()
        conn.close()
        return {r[0]: r[1] for r in rows if r[1]}
    except Exception:
        return {}


def build_database():
    old_urls = load_existing_urls()
    if DB_PATH.exists():
        DB_PATH.unlink()

    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()

    cur.execute("""
    CREATE TABLE drinks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        short_name TEXT NOT NULL,
        brand TEXT NOT NULL,
        manufacturer TEXT NOT NULL,
        tier TEXT NOT NULL,
        matchup_id TEXT NOT NULL,
        choice_slot TEXT NOT NULL,
        lanes_in_final INTEGER NOT NULL,
        category TEXT NOT NULL,
        subcategory TEXT NOT NULL,
        volume_ml INTEGER NOT NULL,
        volume_label TEXT NOT NULL,
        container_type TEXT NOT NULL,
        temp_mode TEXT NOT NULL,
        default_temp TEXT NOT NULL,
        price_yen INTEGER NOT NULL,
        sugar_free INTEGER NOT NULL,
        popularity_score INTEGER NOT NULL,
        is_new INTEGER NOT NULL DEFAULT 0,
        market_rank_tag TEXT NOT NULL,
        sales_note TEXT NOT NULL,
        accent_color TEXT NOT NULL,
        search_query TEXT NOT NULL,
        must_kw TEXT NOT NULL DEFAULT '[]',
        forbid_kw TEXT NOT NULL DEFAULT '[]',
        bg_tol INTEGER NOT NULL DEFAULT 14,
        image_path TEXT NOT NULL,
        image_source_url TEXT DEFAULT ''
    )
    """)

    cur.execute("""
    CREATE TABLE matchups (
        id TEXT PRIMARY KEY,
        tier TEXT NOT NULL,
        order_in_tier INTEGER NOT NULL,
        global_order INTEGER NOT NULL,
        lanes_in_final INTEGER NOT NULL,
        title TEXT NOT NULL,
        subtitle TEXT NOT NULL,
        drink_a_id TEXT NOT NULL,
        drink_b_id TEXT NOT NULL,
        pool_ids TEXT NOT NULL
    )
    """)

    cur.execute("""
    CREATE TABLE market_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    )
    """)

    total_drinks = sum(len(p["drinks"]) for p in POOLS)
    meta = {
        "data_year": "2024-2026",
        "sources": "一般社団法人全国清涼飲料連合会（全清飲）清涼飲料水統計・各社出荷実績・国内自販機実勢価格動向（2024〜2026年新商品＆フレーバー含む全200種）",
        "total_matchups": str(len(POOLS)),
        "total_drinks": str(total_drinks),
        "layout_spec": "14列×3段（各段：メイン6種×2本＋アクセント2種×1本＝14列、計42本）",
    }
    for k, v in meta.items():
        cur.execute("INSERT INTO market_meta (key, value) VALUES (?, ?)", (k, v))

    global_order = 0
    for pool in POOLS:
        global_order += 1
        pool_ids = []
        for idx, item in enumerate(pool["drinks"]):
            (
                did, name, short_name, brand, manufacturer,
                category, subcategory, volume_ml, volume_label, container_type,
                temp_mode, default_temp, price_yen, sugar_free, popularity_score,
                is_new, market_rank_tag, sales_note, accent_color,
                search_query, must_kw, forbid_kw, bg_tol,
            ) = item

            pool_ids.append(did)
            slot_label = "A" if idx == 0 else ("B" if idx == 1 else f"P{idx + 1}")
            img_rel = f"images/drinks/{did}.png"
            cur.execute(
                """
                INSERT INTO drinks (
                    id, name, short_name, brand, manufacturer, tier, matchup_id,
                    choice_slot, lanes_in_final, category, subcategory, volume_ml,
                    volume_label, container_type, temp_mode, default_temp,
                    price_yen, sugar_free, popularity_score, is_new, market_rank_tag,
                    sales_note, accent_color, search_query, must_kw, forbid_kw,
                    bg_tol, image_path, image_source_url
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    did, name, short_name, brand, manufacturer, pool["tier"], pool["id"],
                    slot_label, pool["lanes_in_final"], category, subcategory, volume_ml,
                    volume_label, container_type, temp_mode, default_temp,
                    price_yen, sugar_free, popularity_score, is_new, market_rank_tag,
                    sales_note, accent_color, search_query,
                    json.dumps(must_kw, ensure_ascii=False),
                    json.dumps(forbid_kw, ensure_ascii=False),
                    bg_tol, img_rel, old_urls.get(did, ""),
                ),
            )

        cur.execute(
            """
            INSERT INTO matchups (
                id, tier, order_in_tier, global_order, lanes_in_final,
                title, subtitle, drink_a_id, drink_b_id, pool_ids
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                pool["id"], pool["tier"], pool["order_in_tier"], global_order,
                pool["lanes_in_final"], pool["title"], pool["subtitle"],
                pool_ids[0], pool_ids[1], json.dumps(pool_ids, ensure_ascii=False),
            ),
        )

    conn.commit()
    export_json(conn)
    conn.close()
    print(f"Built SQLite DB: {DB_PATH} ({len(POOLS)} pools, {total_drinks} drinks)")
    print(f"Exported JSON:   {JSON_PATH}")


def export_json(conn: sqlite3.Connection):
    conn.row_factory = sqlite3.Row
    cur = conn.cursor()
    drinks = {}
    for row in cur.execute("SELECT * FROM drinks"):
        d = dict(row)
        # Keep JSON clean (omit internal scraper keywords)
        d.pop("must_kw", None)
        d.pop("forbid_kw", None)
        d.pop("bg_tol", None)
        d.pop("search_query", None)
        drinks[d["id"]] = d

    matchups = []
    for row in cur.execute("SELECT * FROM matchups ORDER BY global_order"):
        m = dict(row)
        m["pool_ids"] = json.loads(m["pool_ids"])
        matchups.append(m)

    meta = {row["key"]: row["value"] for row in cur.execute("SELECT * FROM market_meta")}
    payload = {
        "meta": meta,
        "tiers": [
            {"id": "top", "label": "上段", "subtitle": "500〜650ml PET 主力・水・お茶・スポドリ", "slots": 14},
            {"id": "middle", "label": "中段", "subtitle": "ゴールデンゾーン 炭酸・果汁・紅茶・ラテ", "slots": 14},
            {"id": "bottom", "label": "下段", "subtitle": "缶コーヒー・ボトル缶・エナジー・HOT定番", "slots": 14},
        ],
        "matchups": matchups,
        "drinks": drinks,
    }
    with open(JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    build_database()
