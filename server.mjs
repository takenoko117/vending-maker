import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, "public");
const DB_PATH = path.join(__dirname, "data", "vending_drinks.db");
const PORT = Number(process.env.PORT || 5174);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

let sqliteMod = null;
try {
  sqliteMod = await import("node:sqlite");
} catch {
  sqliteMod = null;
}

function queryDatabasePayload() {
  if (sqliteMod && fs.existsSync(DB_PATH)) {
    const db = new sqliteMod.DatabaseSync(DB_PATH, { readOnly: true });
    try {
      const drinkRows = db.prepare("SELECT * FROM drinks").all();
      const matchupRows = db.prepare("SELECT * FROM matchups ORDER BY global_order").all();
      const metaRows = db.prepare("SELECT * FROM market_meta").all();

      const drinks = {};
      for (const row of drinkRows) {
        const d = { ...row };
        delete d.must_kw;
        delete d.forbid_kw;
        delete d.bg_tol;
        delete d.search_query;
        drinks[d.id] = d;
      }
      const meta = {};
      for (const row of metaRows) {
        meta[row.key] = row.value;
      }
      return {
        source: "sqlite",
        meta,
        tiers: [
          { id: "top", label: "上段", subtitle: "500〜650ml PET 主力・水・お茶・スポドリ", slots: 14 },
          { id: "middle", label: "中段", subtitle: "ゴールデンゾーン 炭酸・果汁・紅茶・ラテ", slots: 14 },
          { id: "bottom", label: "下段", subtitle: "缶コーヒー・ボトル缶・エナジー・HOT定番", slots: 14 },
        ],
        matchups: matchupRows.map((r) => ({
          ...r,
          pool_ids: typeof r.pool_ids === "string" ? JSON.parse(r.pool_ids) : r.pool_ids,
        })),
        drinks,
      };
    } finally {
      db.close();
    }
  }
  const fallbackPath = path.join(PUBLIC_DIR, "data", "drinks_db.json");
  const raw = fs.readFileSync(fallbackPath, "utf-8");
  return { source: "json", ...JSON.parse(raw) };
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  if (urlPath === "/api/drinks-db") {
    try {
      const payload = queryDatabasePayload();
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(JSON.stringify(payload));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: String(err) }));
    }
    return;
  }

  let relPath = urlPath === "/" ? "/index.html" : urlPath;
  relPath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");
  const filePath = path.join(PUBLIC_DIR, relPath);

  if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    "Cache-Control": ext === ".png" || ext === ".jpg" ? "public, max-age=3600" : "no-cache",
  });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Vending Machine Maker running at http://127.0.0.1:${PORT}/`);
  console.log(`SQLite live API: ${sqliteMod ? "enabled (node:sqlite)" : "JSON fallback"}`);
});
