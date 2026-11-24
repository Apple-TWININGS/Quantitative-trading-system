/**
 * 量化数据库层（node:sqlite，零依赖）
 *
 * 设计约定：
 * - 所有时间戳为本地时区字符串（YYYY-MM-DD 或 ISO），交易日单独存 trade_date。
 * - 行情统一放 bars 表，用 (secid, period, adj, date) 做主键，重复拉取用 upsert 覆盖。
 * - 回测结果表与账户表分离，回测不可变、账户可变。
 */
import path from "node:path";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 3;

/** 数据库文件放在数据目录下，与 secrets.json 同级；EXE 版即 %LOCALAPPDATA%\DeepSeek Web */
export function quantDbPath(dataRoot) {
  return path.join(dataRoot, "quant.db");
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS symbols (
  secid      TEXT PRIMARY KEY,
  code       TEXT NOT NULL,
  market     INTEGER NOT NULL,
  name       TEXT NOT NULL DEFAULT '',
  board      TEXT NOT NULL DEFAULT 'main',
  type       TEXT NOT NULL DEFAULT 'stock',
  industry   TEXT NOT NULL DEFAULT '',
  pe         REAL,
  pb         REAL,
  market_cap REAL,
  float_cap  REAL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_symbols_code ON symbols(code);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);

CREATE TABLE IF NOT EXISTS bars (
  secid  TEXT NOT NULL,
  period TEXT NOT NULL,
  adj    TEXT NOT NULL DEFAULT 'qfq',
  date   TEXT NOT NULL,
  open   REAL NOT NULL,
  high   REAL NOT NULL,
  low    REAL NOT NULL,
  close  REAL NOT NULL,
  volume REAL NOT NULL DEFAULT 0,
  amount REAL NOT NULL DEFAULT 0,
  pct    REAL,
  turnover REAL,
  PRIMARY KEY (secid, period, adj, date)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS universe (
  name     TEXT NOT NULL,
  secid    TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (name, secid)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS strategies (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL,
  params_json   TEXT NOT NULL DEFAULT '{}',
  universe_json TEXT NOT NULL DEFAULT '{}',
  notes         TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backtests (
  id            TEXT PRIMARY KEY,
  name          TEXT,
  status        TEXT NOT NULL,
  config_json   TEXT NOT NULL,
  strategy_json TEXT NOT NULL,
  metrics_json  TEXT,
  error         TEXT,
  created_at    TEXT NOT NULL,
  finished_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_backtests_created ON backtests(created_at DESC);

CREATE TABLE IF NOT EXISTS backtest_equity (
  bt_id  TEXT NOT NULL,
  date   TEXT NOT NULL,
  equity REAL NOT NULL,
  bench  REAL,
  cash   REAL NOT NULL,
  mv     REAL NOT NULL,
  PRIMARY KEY (bt_id, date)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS backtest_trades (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  bt_id  TEXT NOT NULL,
  date   TEXT NOT NULL,
  secid  TEXT NOT NULL,
  side   TEXT NOT NULL,
  qty    REAL NOT NULL,
  price  REAL NOT NULL,
  amount REAL NOT NULL,
  fee    REAL NOT NULL DEFAULT 0,
  tax    REAL NOT NULL DEFAULT 0,
  pnl    REAL,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_bt_trades ON backtest_trades(bt_id, date);

CREATE TABLE IF NOT EXISTS backtest_holdings (
  bt_id  TEXT NOT NULL,
  date   TEXT NOT NULL,
  secid  TEXT NOT NULL,
  qty    REAL NOT NULL,
  price  REAL NOT NULL,
  value  REAL NOT NULL,
  weight REAL NOT NULL,
  PRIMARY KEY (bt_id, date, secid)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS accounts (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'paused',
  initial_cash  REAL NOT NULL,
  cash          REAL NOT NULL,
  strategy_json TEXT NOT NULL DEFAULT '{}',
  config_json   TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  last_tick_at  TEXT
);

CREATE TABLE IF NOT EXISTS paper_positions (
  account_id TEXT NOT NULL,
  secid      TEXT NOT NULL,
  qty        REAL NOT NULL DEFAULT 0,
  avail      REAL NOT NULL DEFAULT 0,
  avg_cost   REAL NOT NULL DEFAULT 0,
  last_price REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, secid)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS paper_orders (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  ts         TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  secid      TEXT NOT NULL,
  side       TEXT NOT NULL,
  qty        REAL NOT NULL,
  status     TEXT NOT NULL,
  reason     TEXT,
  price      REAL,
  fill_price REAL,
  fill_ts    TEXT,
  fee        REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_paper_orders ON paper_orders(account_id, id DESC);

CREATE TABLE IF NOT EXISTS paper_trades (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  ts         TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  secid      TEXT NOT NULL,
  side       TEXT NOT NULL,
  qty        REAL NOT NULL,
  price      REAL NOT NULL,
  amount     REAL NOT NULL,
  fee        REAL NOT NULL DEFAULT 0,
  tax        REAL NOT NULL DEFAULT 0,
  pnl        REAL
);
CREATE INDEX IF NOT EXISTS idx_paper_trades ON paper_trades(account_id, id DESC);

CREATE TABLE IF NOT EXISTS paper_nav (
  account_id TEXT NOT NULL,
  ts         TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  nav        REAL NOT NULL,
  cash       REAL NOT NULL,
  mv         REAL NOT NULL,
  benchmark  REAL,
  PRIMARY KEY (account_id, ts)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS paper_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  ts         TEXT NOT NULL,
  level      TEXT NOT NULL DEFAULT 'info',
  message    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_paper_events ON paper_events(account_id, id DESC);

CREATE TABLE IF NOT EXISTS signals (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_date TEXT NOT NULL,
  secid      TEXT NOT NULL,
  action     TEXT NOT NULL,          -- buy / exit / watch
  score      REAL,
  price      REAL,
  reason     TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (trade_date, secid, action)
);
CREATE INDEX IF NOT EXISTS idx_signals_date ON signals(trade_date, action);

CREATE TABLE IF NOT EXISTS reports (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  path       TEXT NOT NULL,
  summary    TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (kind, trade_date)
);
`;

let cached = null;

/**
 * 打开（或复用）数据库连接。进程内单例，方便各模块共享。
 */
export function openDb(dataRoot) {
  if (cached && cached.path === quantDbPath(dataRoot)) return cached.db;
  const file = quantDbPath(dataRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(SCHEMA);
  migrate(db);
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  const version = row ? Number(row.value) : 0;
  if (!version) {
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  } else if (version > SCHEMA_VERSION) {
    throw new Error("数据库版本比程序新（" + version + " > " + SCHEMA_VERSION + "），请升级程序。");
  }
  cached = { path: file, db };
  return db;
}

export function closeDb() {
  if (cached) {
    try { cached.db.close(); } catch { /* ignore */ }
    cached = null;
  }
}

/**
 * 结构迁移：老库补列。CREATE TABLE IF NOT EXISTS 不会给已存在的表加列，所以单独处理。
 */
export function migrate(db) {
  const cols = new Set(db.prepare("PRAGMA table_info(symbols)").all().map((r) => r.name));
  const add = (name, ddl) => {
    if (cols.has(name)) return;
    db.exec("ALTER TABLE symbols ADD COLUMN " + ddl);
  };
  add("industry", "industry TEXT NOT NULL DEFAULT ''");
  add("pe", "pe REAL");
  add("pb", "pb REAL");
  add("market_cap", "market_cap REAL");
  add("float_cap", "float_cap REAL");
}

/* ---------- 通用小工具 ---------- */

export function getMeta(db, key, fallback = null) {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? row.value : fallback;
}

export function setMeta(db, key, value) {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, String(value));
}

export function nowIso() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
    "T" + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
}

export function todayStr(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate());
}

export function jsonParse(text, fallback) {
  if (text === null || text === undefined || text === "") return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

/* ---------- 行情读写 ---------- */

/** 批量写入日线/分钟线，返回写入条数 */
export function upsertBars(db, secid, period, adj, bars) {
  if (!bars || !bars.length) return 0;
  const stmt = db.prepare(
    "INSERT INTO bars (secid, period, adj, date, open, high, low, close, volume, amount, pct, turnover) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(secid, period, adj, date) DO UPDATE SET " +
    "open = excluded.open, high = excluded.high, low = excluded.low, close = excluded.close, " +
    "volume = excluded.volume, amount = excluded.amount, pct = excluded.pct, turnover = excluded.turnover"
  );
  let n = 0;
  db.exec("BEGIN");
  try {
    for (const b of bars) {
      stmt.run(secid, period, adj, b.date, b.open, b.high, b.low, b.close,
        b.volume || 0, b.amount || 0, b.pct ?? null, b.turnover ?? null);
      n += 1;
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return n;
}

export function readBars(db, secid, { period = "1d", adj = "qfq", from = null, to = null } = {}) {
  const clauses = ["secid = ?", "period = ?", "adj = ?"];
  const params = [secid, period, adj];
  if (from) { clauses.push("date >= ?"); params.push(from); }
  if (to) { clauses.push("date <= ?"); params.push(to); }
  return db.prepare(
    "SELECT date, open, high, low, close, volume, amount, pct, turnover FROM bars WHERE " +
    clauses.join(" AND ") + " ORDER BY date ASC"
  ).all(...params);
}

export function barRange(db, secid, period = "1d", adj = "qfq") {
  return db.prepare(
    "SELECT MIN(date) AS first, MAX(date) AS last, COUNT(*) AS n FROM bars WHERE secid = ? AND period = ? AND adj = ?"
  ).get(secid, period, adj);
}

/* ---------- 股票池 ---------- */

export function upsertSymbols(db, rows) {
  if (!rows || !rows.length) return 0;
  const stmt = db.prepare(
    "INSERT INTO symbols (secid, code, market, name, board, type, industry, pe, pb, market_cap, float_cap, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(secid) DO UPDATE SET name = excluded.name, board = excluded.board, " +
    "type = excluded.type, industry = COALESCE(NULLIF(excluded.industry, ''), symbols.industry), " +
    "pe = COALESCE(excluded.pe, symbols.pe), pb = COALESCE(excluded.pb, symbols.pb), " +
    "market_cap = COALESCE(excluded.market_cap, symbols.market_cap), " +
    "float_cap = COALESCE(excluded.float_cap, symbols.float_cap), updated_at = excluded.updated_at"
  );
  const ts = nowIso();
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      stmt.run(r.secid, r.code, r.market, r.name || "", r.board || "main", r.type || "stock",
        r.industry || "", r.pe ?? null, r.pb ?? null, r.marketCap ?? null, r.floatCap ?? null, ts);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return rows.length;
}

/**
 * 用实时快照补全标的的行业与估值字段（东财快照自带 f9 市盈率、f23 市净率、f20/f21 市值、f100 行业）。
 */
export function upsertSymbolQuotes(db, quotes) {
  if (!quotes || !quotes.length) return 0;
  const stmt = db.prepare(
    "UPDATE symbols SET industry = COALESCE(NULLIF(?, ''), industry), pe = COALESCE(?, pe), " +
    "pb = COALESCE(?, pb), market_cap = COALESCE(?, market_cap), float_cap = COALESCE(?, float_cap), " +
    "name = COALESCE(NULLIF(?, ''), name), updated_at = ? WHERE secid = ?"
  );
  const ts = nowIso();
  let n = 0;
  db.exec("BEGIN");
  try {
    for (const q of quotes) {
      const r = stmt.run(q.industry || "", Number.isFinite(q.pe) ? q.pe : null,
        Number.isFinite(q.pb) ? q.pb : null, Number.isFinite(q.totalCap) ? q.totalCap : null,
        Number.isFinite(q.floatCap) ? q.floatCap : null, q.name || "", ts, q.secid);
      n += r.changes || 0;
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return n;
}

export function listSymbols(db, { limit = 50, offset = 0, keyword = "" } = {}) {
  const cols = "secid, code, market, name, board, type, industry, pe, pb, market_cap, float_cap";
  const k = String(keyword || "").trim();
  if (k) {
    return db.prepare(
      "SELECT " + cols + " FROM symbols " +
      "WHERE code LIKE ? OR name LIKE ? OR industry LIKE ? ORDER BY code LIMIT ? OFFSET ?"
    ).all("%" + k + "%", "%" + k + "%", "%" + k + "%", limit, offset);
  }
  return db.prepare(
    "SELECT " + cols + " FROM symbols ORDER BY code LIMIT ? OFFSET ?"
  ).all(limit, offset);
}

export function countSymbols(db) {
  return db.prepare("SELECT COUNT(*) AS n FROM symbols").get().n;
}

export function getSymbol(db, secid) {
  return db.prepare(
    "SELECT secid, code, market, name, board, type, industry, pe, pb, market_cap, float_cap FROM symbols WHERE secid = ?"
  ).get(secid);
}

/* ---------- 自选池 ---------- */

export function addUniverse(db, name, secids) {
  const stmt = db.prepare("INSERT OR IGNORE INTO universe (name, secid, added_at) VALUES (?, ?, ?)");
  const ts = nowIso();
  db.exec("BEGIN");
  try {
    for (const s of secids) stmt.run(name, s, ts);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function removeUniverse(db, name, secid) {
  db.prepare("DELETE FROM universe WHERE name = ? AND secid = ?").run(name, secid);
}

export function listUniverse(db, name) {
  return db.prepare("SELECT secid, added_at FROM universe WHERE name = ? ORDER BY added_at").all(name);
}

export function listUniverseNames(db) {
  return db.prepare("SELECT name, COUNT(*) AS n FROM universe GROUP BY name ORDER BY name").all();
}

/* ---------- 策略 ---------- */

const STRATEGY_COLS = "id, name, kind, params_json, universe_json, notes, created_at, updated_at";

function strategyRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    params: jsonParse(row.params_json, {}),
    universe: jsonParse(row.universe_json, {}),
    notes: row.notes || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listStrategies(db) {
  return db.prepare("SELECT " + STRATEGY_COLS + " FROM strategies ORDER BY updated_at DESC")
    .all().map(strategyRow);
}

export function getStrategy(db, id) {
  return strategyRow(db.prepare("SELECT " + STRATEGY_COLS + " FROM strategies WHERE id = ?").get(id));
}

export function saveStrategy(db, s) {
  const ts = nowIso();
  const exists = db.prepare("SELECT id FROM strategies WHERE id = ?").get(s.id);
  if (exists) {
    db.prepare(
      "UPDATE strategies SET name = ?, kind = ?, params_json = ?, universe_json = ?, notes = ?, updated_at = ? WHERE id = ?"
    ).run(s.name, s.kind, JSON.stringify(s.params || {}), JSON.stringify(s.universe || {}), s.notes || "", ts, s.id);
  } else {
    db.prepare(
      "INSERT INTO strategies (" + STRATEGY_COLS + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(s.id, s.name, s.kind, JSON.stringify(s.params || {}), JSON.stringify(s.universe || {}),
      s.notes || "", ts, ts);
  }
  return getStrategy(db, s.id);
}

export function deleteStrategy(db, id) {
  return db.prepare("DELETE FROM strategies WHERE id = ?").run(id).changes > 0;
}
