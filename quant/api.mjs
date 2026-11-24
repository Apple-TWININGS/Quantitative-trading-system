/**
 * 量化 HTTP API
 *
 * 前缀 /api/quant/*，由 server.mjs 统一鉴权后委派进来。
 * 这里只做"参数校验 → 调用引擎 → 落库 → 返回 JSON"，业务逻辑都在 quant/*.mjs。
 */
import crypto from "node:crypto";
import path from "node:path";
import {
  listSymbols, countSymbols, getSymbol, upsertSymbols,
  listUniverse, listUniverseNames, addUniverse, removeUniverse,
  listStrategies, getStrategy, saveStrategy, deleteStrategy,
  readBars, barRange, nowIso, jsonParse, todayStr, getMeta, setMeta,
} from "./db.mjs";
import fs from "node:fs";
import { allTradingDays, marketClock, ensureCalendar } from "./calendar.mjs";
import {
  startSymbolSync, startBarSync, getJob, listJobs, ensureBarsMany,
  DEFAULT_YEARS, DEFAULT_WATCHLIST, ensureDefaultWatchlist,
} from "./sync.mjs";
import { fetchSnapshot, fetchKline, fetchList, searchSymbols, normalizeSecid } from "./market.mjs";
import { runBacktest } from "./engine.mjs";
import { listStrategyMeta, getStrategyDef, normalizeParams } from "./strategies.mjs";
import { computeAttribution } from "./attribution.mjs";
import { POOL_NAME, poolSnapshot, syncPool, ensurePool } from "./pool.mjs";
import { riskRules, DEFAULT_RISK } from "./risk.mjs";
import { screenPool } from "./screen.mjs";
import { generateSignals, listSignals, latestReport, startSignalScheduler } from "./signals.mjs";
import { startOptimization, OBJECTIVES } from "./optimize.mjs";
import { evaluateFactorFromDb, defaultSecids } from "./factor-service.mjs";
import { scanStrategyDir, validateStrategyCode, strategyTemplate, strategyDoc } from "./custom-strategies.mjs";
import { setCustomStrategies, clearCustomStrategies, listCustomStrategyMeta } from "./strategies.mjs";
import {
  listAccounts, createAccount, accountDetail, setAccountStatus, deleteAccount,
  tickAccount, replayAccount, computeWeights, startScheduler, getAccount,
} from "./paper.mjs";

const MAX_JSON = 1024 * 1024;

function send(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function fail(res, status, message) {
  return send(res, status, { ok: false, error: message });
}

function readBody(req, limit = MAX_JSON) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("请求体过大。"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new Error("不是合法的 JSON。")); }
    });
    req.on("error", reject);
  });
}

function parseList(value) {
  return String(value || "")
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function shortId(prefix) {
  return prefix + "_" + Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
}

/** 确保选股池存在；网络失败时继续用已有池，不阻断信号生成 */
async function ensurePoolQuiet(db) {
  try {
    await ensurePool(db);
  } catch {
    /* 忽略：池子已有成员时无需同步 */
  }
}

const KLINE_CACHE_TTL = 30 * 1000;

/**
 * 创建 API 处理器。
 * @param {object} deps { db, dataRoot }
 */
export function createQuantApi({ db, dataRoot }) {
  const klineCache = new Map();
  const reportsDir = path.join(dataRoot, "agent-workspace", "reports");
  const strategyDir = path.join(dataRoot, "agent-workspace", "strategies");

  function customEnabled() {
    return getMeta(db, "custom_strategies_enabled") === "1";
  }

  function publicItem(it) {
    return {
      file: it.file,
      basename: it.basename,
      ok: it.ok,
      errors: it.errors || [],
      warnings: it.warnings || [],
      meta: it.meta || null,
      mtimeMs: it.mtimeMs || null,
    };
  }

  /**
   * 扫描策略目录。
   * 注意：只有启用后才会真正执行策略代码（vm 里求值），关闭时只列文件名。
   */
  function customStatus() {
    const enabled = customEnabled();
    let items = [];
    if (enabled) {
      const raw = scanStrategyDir(strategyDir);
      items = raw.map(publicItem);
      const defs = raw.filter((i) => i.ok).map((i) => Object.assign({}, i.definition, { file: i.basename }));
      setCustomStrategies(defs);
    } else {
      clearCustomStrategies();
      try {
        items = fs.readdirSync(strategyDir)
          .filter((f) => f.endsWith(".js"))
          .map((f) => ({ file: path.join(strategyDir, f), basename: f, ok: null, errors: [], warnings: [], meta: null }));
      } catch {
        items = [];
      }
    }
    return { enabled, dir: strategyDir, items, active: listCustomStrategyMeta() };
  }

  /* ---------- 后端就绪状态 ---------- */

  async function withCalendar() {
    const days = allTradingDays(db);
    if (days.length) return days;
    await ensureCalendar(db);
    return allTradingDays(db);
  }

  /* ---------- 回测结果落库 ---------- */

  function saveBacktest(id, config, result, status) {
    db.prepare(
      "INSERT INTO backtests (id, name, status, config_json, strategy_json, metrics_json, error, created_at, finished_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      id, config.name || null, status,
      JSON.stringify(result.config || config),
      JSON.stringify(result.strategy || config.strategy || {}),
      status === "done" ? JSON.stringify(result.metrics || {}) : null,
      status === "failed" ? String(config.error || "") : null,
      nowIso(), status === "running" ? null : nowIso()
    );
  }

  function persistBacktest(id, result) {
    const eqStmt = db.prepare(
      "INSERT OR REPLACE INTO backtest_equity (bt_id, date, equity, bench, cash, mv) VALUES (?, ?, ?, ?, ?, ?)"
    );
    const trStmt = db.prepare(
      "INSERT INTO backtest_trades (bt_id, date, secid, side, qty, price, amount, fee, tax, pnl, reason) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );
    const hoStmt = db.prepare(
      "INSERT OR REPLACE INTO backtest_holdings (bt_id, date, secid, qty, price, value, weight) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    db.exec("BEGIN");
    try {
      for (const row of result.equity) {
        eqStmt.run(id, row.date, row.equity, row.bench, row.cash, row.mv);
      }
      for (const t of result.trades) {
        trStmt.run(id, t.date, t.secid, t.side, t.qty, t.price, t.amount, t.fee || 0, t.tax || 0,
          t.pnl === null || t.pnl === undefined ? null : t.pnl, t.reason || "");
      }
      for (const h of result.holdings) {
        hoStmt.run(id, h.date, h.secid, h.qty, h.price, h.value, h.weight);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  function loadBacktest(id) {
    const row = db.prepare("SELECT * FROM backtests WHERE id = ?").get(id);
    if (!row) return null;
    const equity = db.prepare(
      "SELECT date, equity, bench, cash, mv FROM backtest_equity WHERE bt_id = ? ORDER BY date"
    ).all(id);
    const trades = db.prepare(
      "SELECT id, date, secid, side, qty, price, amount, fee, tax, pnl, reason FROM backtest_trades WHERE bt_id = ? ORDER BY id"
    ).all(id);
    const holdings = db.prepare(
      "SELECT date, secid, qty, price, value, weight FROM backtest_holdings WHERE bt_id = ? ORDER BY date, secid"
    ).all(id);
    const config = jsonParse(row.config_json, {});
    const secids = Array.isArray(config.symbols) ? config.symbols : [];
    let symbolNames = {};
    if (secids.length) {
      try {
        const placeholders = secids.map(() => "?").join(",");
        const nameRows = db.prepare("SELECT secid, name FROM symbols WHERE secid IN (" + placeholders + ")").all(...secids);
        symbolNames = Object.fromEntries(nameRows.filter((r) => r.name).map((r) => [r.secid, r.name]));
      } catch {
        symbolNames = {};
      }
    }
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      error: row.error,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
      config,
      strategy: jsonParse(row.strategy_json, {}),
      metrics: jsonParse(row.metrics_json, {}),
      symbolNames,
      equity,
      trades,
      holdings,
    };
  }

  /* ---------- 路由 ---------- */

  return async function handleQuant(req, res, url) {
    const p = url.pathname.replace(/^\/api\/quant/, "") || "/";
    const q = url.searchParams;

    try {
      /* ----- 状态 ----- */
      if (req.method === "GET" && p === "/status") {
        const days = allTradingDays(db);
        const symbolCount = countSymbols(db);
        const watches = listUniverseNames(db);
        const accounts = db.prepare("SELECT COUNT(*) AS n FROM accounts").get().n;
        return send(res, 200, {
          ok: true,
          ready: symbolCount > 0 && days.length > 0,
          symbols: symbolCount,
          calendarDays: days.length,
          calendarFirst: days[0] || null,
          calendarLast: days[days.length - 1] || null,
          watchlists: watches,
          accounts,
          clock: marketClock(),
          strategies: listStrategyMeta(),
          defaults: { watchlist: DEFAULT_WATCHLIST, years: DEFAULT_YEARS },
          pool: { name: POOL_NAME, size: listUniverse(db, POOL_NAME).length },
          riskRules: riskRules(),
          riskDefaults: DEFAULT_RISK,
          customStrategies: {
            enabled: customEnabled(),
            count: listCustomStrategyMeta().length,
            dir: strategyDir,
          },
        });
      }

      /* ----- 行情初始化（股票列表 + 自选池） ----- */
      if (req.method === "POST" && p === "/init") {
        const body = await readBody(req);
        const symbolsJob = countSymbols(db) ? null : startSymbolSync(db);
        ensureDefaultWatchlist(db);
        let watchJob = null;
        if (body.syncBars !== false) {
          const picks = listUniverse(db, DEFAULT_WATCHLIST).map((r) => r.secid);
          if (picks.length) watchJob = startBarSync(db, picks, { years: body.years || DEFAULT_YEARS });
        }
        return send(res, 200, {
          ok: true,
          symbolsJob: symbolsJob ? symbolsJob.id : null,
          barsJob: watchJob ? watchJob.id : null,
        });
      }

      if (req.method === "GET" && p === "/jobs") {
        return send(res, 200, { ok: true, jobs: listJobs(20) });
      }
      const jobMatch = p.match(/^\/jobs\/([^/]+)$/);
      if (jobMatch && req.method === "GET") {
        const job = getJob(jobMatch[1]);
        if (!job) return fail(res, 404, "任务不存在。");
        return send(res, 200, { ok: true, job });
      }

      /* ----- 标的 ----- */
      if (req.method === "GET" && p === "/symbols") {
        const keyword = String(q.get("q") || "").trim();
        const limit = Math.min(200, Number(q.get("limit")) || 30);
        const rows = keyword
          ? listSymbols(db, { limit, keyword })
          : listSymbols(db, { limit, offset: Number(q.get("offset")) || 0 });
        let remote = null;
        if (keyword && !rows.length) {
          try { remote = await searchSymbols(keyword, 8); } catch { remote = null; }
        }
        return send(res, 200, { ok: true, items: rows, remote, total: countSymbols(db) });
      }

      if (req.method === "POST" && p === "/symbols/refresh") {
        if (countSymbols(db) > 0 && !q.get("force")) {
          return send(res, 200, { ok: true, skipped: true, total: countSymbols(db) });
        }
        const job = startSymbolSync(db);
        return send(res, 200, { ok: true, job: job.id });
      }

      /* ----- 实时行情 ----- */
      if (req.method === "GET" && p === "/quotes") {
        let secids = parseList(q.get("secids"));
        if (!secids.length) {
          const name = String(q.get("watchlist") || DEFAULT_WATCHLIST);
          secids = listUniverse(db, name).map((r) => r.secid);
        }
        if (!secids.length) return send(res, 200, { ok: true, quotes: [] });
        const quotes = await fetchSnapshot(secids.map((s) => normalizeSecid(s)), {
          force: q.get("force") === "1",
        });
        return send(res, 200, { ok: true, quotes, clock: marketClock() });
      }

      /* ----- K 线 ----- */
      if (req.method === "GET" && p === "/kline") {
        const secid = normalizeSecid(q.get("secid") || "");
        const period = String(q.get("period") || "1d");
        const adj = String(q.get("adj") || "qfq");
        const limit = Math.min(2000, Number(q.get("limit")) || 500);
        const cacheKey = secid + "|" + period + "|" + adj + "|" + limit;
        const hit = klineCache.get(cacheKey);
        if (hit && Date.now() - hit.at < KLINE_CACHE_TTL) {
          return send(res, 200, { ok: true, cached: true, ...hit.data });
        }
        let bars = readBars(db, secid, { period, adj });
        if (!bars.length) {
          const fetched = await fetchKline(secid, { period, adjust: adj, limit: Math.max(limit, 300) });
          const { sanitizeBars } = await import("./sync.mjs");
          const clean = sanitizeBars(fetched.bars).bars;
          const { upsertBars } = await import("./db.mjs");
          upsertBars(db, secid, period, adj, clean);
          if (fetched.name) {
            upsertSymbols(db, [{ secid, code: fetched.code, market: Number(secid.split(".")[0]), name: fetched.name, board: "main" }]);
          }
          bars = readBars(db, secid, { period, adj });
        }
        const info = getSymbol(db, secid);
        const data = {
          secid,
          name: info?.name || "",
          period,
          adj,
          bars: bars.slice(-limit),
          total: bars.length,
        };
        klineCache.set(cacheKey, { at: Date.now(), data });
        return send(res, 200, { ok: true, ...data });
      }

      /* ----- 同步行情 ----- */
      if (req.method === "POST" && p === "/sync") {
        const body = await readBody(req);
        let secids = Array.isArray(body.secids) ? body.secids.map(String) : [];
        if (!secids.length) {
          secids = listUniverse(db, String(body.watchlist || DEFAULT_WATCHLIST)).map((r) => r.secid);
        }
        if (!secids.length) return fail(res, 400, "没有要同步的标的。");
        if (secids.length > 300) return fail(res, 400, "单次同步上限 300 只。");
        const job = startBarSync(db, secids, {
          years: Number(body.years) || DEFAULT_YEARS,
          force: !!body.force,
        });
        return send(res, 200, { ok: true, job: job.id });
      }

      if (req.method === "GET" && p === "/coverage") {
        const secids = parseList(q.get("secids"));
        const list = secids.length ? secids : listUniverse(db, DEFAULT_WATCHLIST).map((r) => r.secid);
        const rows = list.map((secid) => {
          const range = barRange(db, secid, "1d", "qfq");
          const info = getSymbol(db, secid);
          return { secid, name: info?.name || "", first: range?.first || null, last: range?.last || null, count: range?.n || 0 };
        });
        return send(res, 200, { ok: true, items: rows });
      }

      /* ----- 自选池 ----- */
      if (req.method === "GET" && p === "/watchlist") {
        const names = listUniverseNames(db);
        const active = String(q.get("name") || DEFAULT_WATCHLIST);
        const members = listUniverse(db, active).map((r) => {
          const info = getSymbol(db, r.secid);
          return { secid: r.secid, name: info?.name || "", addedAt: r.added_at };
        });
        return send(res, 200, { ok: true, lists: names, active, members });
      }

      if (req.method === "POST" && p === "/watchlist") {
        const body = await readBody(req);
        const name = String(body.name || DEFAULT_WATCHLIST).slice(0, 40);
        const action = String(body.action || "add");
        const secids = (Array.isArray(body.secids) ? body.secids : []).map((s) => String(s));
        if (!secids.length) return fail(res, 400, "缺少标的。");
        if (action === "remove") {
          for (const s of secids) removeUniverse(db, name, s);
        } else {
          addUniverse(db, name, secids.map((s) => normalizeSecid(s)));
        }
        return send(res, 200, { ok: true, members: listUniverse(db, name) });
      }

      /* ----- 策略 ----- */
      if (req.method === "GET" && p === "/strategies") {
        return send(res, 200, { ok: true, saved: listStrategies(db), meta: listStrategyMeta() });
      }

      if (req.method === "POST" && p === "/strategies") {
        const body = await readBody(req);
        const kind = String(body.kind || "");
        if (!getStrategyDef(kind)) return fail(res, 400, "未知策略：" + kind);
        const id = String(body.id || shortId("stg"));
        if (!/^[a-zA-Z0-9_-]{3,60}$/.test(id)) return fail(res, 400, "策略 ID 不合法。");
        const saved = saveStrategy(db, {
          id,
          name: String(body.name || getStrategyDef(kind).name).slice(0, 60),
          kind,
          params: normalizeParams(kind, body.params || {}),
          universe: body.universe || {},
          notes: String(body.notes || "").slice(0, 2000),
        });
        return send(res, 200, { ok: true, strategy: saved });
      }

      /* ----- 自定义策略 ----- */
      if (req.method === "GET" && p === "/strategies/custom") {
        return send(res, 200, { ok: true, ...customStatus() });
      }

      if (req.method === "GET" && p === "/strategies/custom/template") {
        return send(res, 200, { ok: true, template: strategyTemplate(), doc: strategyDoc() });
      }

      if (req.method === "POST" && p === "/strategies/custom/enable") {
        const body = await readBody(req);
        const enabled = !!body.enabled;
        if (enabled && !body.ack) {
          return fail(res, 400, "启用自定义策略会执行 strategies/ 目录里的脚本，需要先确认风险（ack=true）。");
        }
        setMeta(db, "custom_strategies_enabled", enabled ? "1" : "0");
        return send(res, 200, { ok: true, ...customStatus() });
      }

      if (req.method === "POST" && p === "/strategies/custom/validate") {
        const body = await readBody(req);
        const check = validateStrategyCode(String(body.code || ""));
        return send(res, 200, {
          ok: true, valid: check.ok, errors: check.errors, warnings: check.warnings, meta: check.meta || null,
        });
      }

      if (req.method === "POST" && p === "/strategies/custom/save") {
        const body = await readBody(req);
        const name = String(body.filename || "").trim();
        if (!/^[a-zA-Z0-9_-]{1,40}\.js$/.test(name)) {
          return fail(res, 400, "文件名只能由字母、数字、下划线、中划线组成，并以 .js 结尾。");
        }
        const check = validateStrategyCode(String(body.code || ""));
        if (!check.ok) return send(res, 400, { ok: false, errors: check.errors, warnings: check.warnings });
        fs.mkdirSync(strategyDir, { recursive: true });
        fs.writeFileSync(path.join(strategyDir, name), String(body.code), "utf8");
        return send(res, 200, { ok: true, saved: name, ...customStatus() });
      }

      const customFileMatch = p.match(/^\/strategies\/custom\/([a-zA-Z0-9_-]{1,40}\.js)$/);
      if (customFileMatch && req.method === "DELETE") {
        try {
          fs.rmSync(path.join(strategyDir, customFileMatch[1]), { force: true });
        } catch (err) {
          return fail(res, 500, "删除失败：" + err.message);
        }
        return send(res, 200, { ok: true, ...customStatus() });
      }

      const stgMatch = p.match(/^\/strategies\/([^/]+)$/);
      if (stgMatch && req.method === "DELETE") {
        const ok = deleteStrategy(db, stgMatch[1]);
        if (!ok) return fail(res, 404, "策略不存在。");
        return send(res, 200, { ok: true });
      }

      /* ----- 选股池 ----- */
      if (req.method === "GET" && p === "/pool") {
        const members = poolSnapshot(db);
        return send(res, 200, {
          ok: true,
          name: POOL_NAME,
          size: members.length,
          syncedAt: db.prepare("SELECT value FROM meta WHERE key = 'pool_synced_at'").get()?.value || null,
          members,
          industries: [...new Set(members.map((m) => m.industry).filter(Boolean))].sort(),
        });
      }

      if (req.method === "POST" && p === "/pool/sync") {
        const res2 = await syncPool(db);
        return send(res, 200, { ok: true, result: res2, size: listUniverse(db, POOL_NAME).length });
      }

      /* ----- 多因子选股 ----- */
      if (req.method === "GET" && p === "/pool/screen") {
        const topN = Math.min(50, Number(q.get("topN")) || 20);
        const lookback = Math.min(250, Number(q.get("lookback")) || 60);
        const industry = String(q.get("industry") || "");
        const result = screenPool(db, { topN, lookback, industry });
        return send(res, 200, { ok: true, ...result, syncedAt: db.prepare("SELECT value FROM meta WHERE key = 'pool_synced_at'").get()?.value || null });
      }

      /* ----- 实时信号 ----- */
      if (req.method === "GET" && p === "/signals") {
        const date = String(q.get("date") || "").slice(0, 10) || null;
        return send(res, 200, { ok: true, ...listSignals(db, date), clock: marketClock() });
      }

      if (req.method === "POST" && p === "/signals/run") {
        const body = await readBody(req);
        await ensurePoolQuiet(db);
        const res2 = await generateSignals(db, {
          topN: Number(body.topN) || 10,
          lookback: Number(body.lookback) || 60,
          reportsDir,
        });
        if (!res2.ok) return fail(res2.error.includes("行情") ? 409 : 400, res2.error);
        return send(res, 200, { ok: true, ...res2 });
      }

      if (req.method === "GET" && p === "/report/latest") {
        const report = latestReport(db);
        if (!report) return fail(res, 404, "还没有生成过晨报。");
        return send(res, 200, { ok: true, report });
      }

      /* ----- 参数寻优 ----- */
      if (req.method === "POST" && p === "/optimize") {
        const body = await readBody(req);
        const kind = String(body.strategy && body.strategy.kind ? body.strategy.kind : "ma_cross");
        if (!getStrategyDef(kind)) return fail(res, 400, "未知策略：" + kind);
        let symbols = (Array.isArray(body.symbols) ? body.symbols : []).map((s) => normalizeSecid(s));
        if (!symbols.length) {
          if (body.universe === "pool") {
            symbols = listUniverse(db, POOL_NAME).map((r) => r.secid).slice(0, 40);
          } else {
            symbols = listUniverse(db, DEFAULT_WATCHLIST).map((r) => r.secid);
          }
        }
        if (!symbols.length) return fail(res, 400, "没有可寻优的标的。");
        if (!body.ranges || !Object.keys(body.ranges).length) return fail(res, 400, "请至少给一个参数范围。");
        await withCalendar();
        await ensureBarsMany(db, symbols, { years: 10 }).catch(() => {});
        const job = startOptimization(db, {
          symbols,
          strategy: { kind, params: body.strategy.params || {} },
          ranges: body.ranges,
          from: String(body.from || "").slice(0, 10),
          to: String(body.to || "").slice(0, 10),
          initialCash: Number(body.initialCash) || 100000,
          objective: String(body.objective || "sharpe"),
          splitRatio: Number(body.splitRatio) || 0.7,
          maxCombos: Number(body.maxCombos) || 60,
          risk: body.risk || null,
          benchSecid: body.benchSecid ? normalizeSecid(body.benchSecid) : "1.000300",
        });
        return send(res, 200, { ok: true, job: job.id, objectives: OBJECTIVES });
      }

      /* ----- 因子有效性检验 ----- */
      if (req.method === "POST" && p === "/factor/evaluate") {
        const body = await readBody(req);
        await ensurePoolQuiet(db);
        let secids = Array.isArray(body.secids) && body.secids.length
          ? body.secids.map((s) => normalizeSecid(s))
          : defaultSecids(db);
        if (!secids.length) return fail(res, 400, "选股池为空，无法检验。");
        if (secids.length > 200) secids = secids.slice(0, 200);
        const horizons = (Array.isArray(body.horizons) ? body.horizons : [5, 10, 20])
          .map((h) => Number(h)).filter((h) => Number.isFinite(h) && h > 0 && h <= 60);
        await ensureBarsMany(db, secids, { years: 3 }).catch(() => {});
        const result = evaluateFactorFromDb(db, {
          secids,
          factor: body.factor || { type: "momentum", window: 60 },
          horizons: horizons.length ? horizons : [5, 10, 20],
          quantiles: Math.min(10, Math.max(3, Number(body.quantiles) || 5)),
          from: String(body.from || "").slice(0, 10),
          to: String(body.to || "").slice(0, 10),
        });
        return send(res, 200, { ok: true, ...result });
      }

      /* ----- 风控规则说明 ----- */
      if (req.method === "GET" && p === "/risk-rules") {
        return send(res, 200, { ok: true, rules: riskRules(), defaults: DEFAULT_RISK });
      }

      /* ----- 回测 ----- */
      if (req.method === "POST" && p === "/backtest") {
        const body = await readBody(req);
        const id = shortId("bt");
        const config = {
          from: String(body.from || "").slice(0, 10),
          to: String(body.to || "").slice(0, 10),
          initialCash: Number(body.initialCash) || 100000,
          symbols: (Array.isArray(body.symbols) ? body.symbols : []).map((s) => normalizeSecid(s)),
          strategy: body.strategy || { kind: "ma_cross", params: {} },
          benchSecid: body.benchSecid ? normalizeSecid(body.benchSecid) : "1.000300",
          slippage: body.slippage,
          minTradeAmount: body.minTradeAmount,
          maxPositions: body.maxPositions,
          stopLossPct: body.stopLossPct,
          rebalanceBand: body.rebalanceBand,
          risk: body.risk && typeof body.risk === "object" ? body.risk : null,
          universe: body.universe === "pool" || body.universe === POOL_NAME ? "pool" : null,
        };
        if (!config.symbols.length) {
          if (body.universe === "pool" || body.universe === POOL_NAME) {
            config.symbols = listUniverse(db, POOL_NAME).map((r) => r.secid).slice(0, 200);
          } else {
            config.symbols = listUniverse(db, String(body.watchlist || DEFAULT_WATCHLIST)).map((r) => r.secid);
          }
        }
        if (!config.symbols.length) return fail(res, 400, "没有可回测的标的。");

        saveBacktest(id, { ...config, name: String(body.name || "") }, { config }, "running");
        try {
          await withCalendar();
          const fill = await ensureBarsMany(db, [...config.symbols, config.benchSecid], { years: 10 });
          const result = await runBacktest(db, config);
          if (fill.errors && fill.errors.length) {
            result.warnings.push("部分标的行情同步失败： " + fill.errors.slice(0, 6).join("；"));
          }
          persistBacktest(id, result);
          db.prepare("UPDATE backtests SET status = 'done', config_json = ?, strategy_json = ?, metrics_json = ?, finished_at = ? WHERE id = ?")
            .run(JSON.stringify(result.config), JSON.stringify(result.strategy), JSON.stringify(result.metrics), nowIso(), id);
          return send(res, 200, { ok: true, id, result });
        } catch (err) {
          db.prepare("UPDATE backtests SET status = 'failed', error = ?, finished_at = ? WHERE id = ?")
            .run(String(err.message || err), nowIso(), id);
          return fail(res, 400, "回测失败：" + (err.message || err));
        }
      }

      if (req.method === "GET" && p === "/backtests") {
        const limit = Math.min(100, Number(q.get("limit")) || 20);
        const rows = db.prepare(
          "SELECT id, name, status, strategy_json, metrics_json, created_at, finished_at, error FROM backtests ORDER BY created_at DESC LIMIT ?"
        ).all(limit);
        return send(res, 200, {
          ok: true,
          items: rows.map((r) => ({
            id: r.id,
            name: r.name,
            status: r.status,
            strategy: jsonParse(r.strategy_json, {}),
            metrics: jsonParse(r.metrics_json, {}),
            createdAt: r.created_at,
            finishedAt: r.finished_at,
            error: r.error,
          })),
        });
      }

      const btMatch = p.match(/^\/backtests\/([^/]+)$/);
      const btAttrMatch = p.match(/^\/backtests\/([^/]+)\/attribution$/);
      if (btAttrMatch && req.method === "GET") {
        const record = loadBacktest(btAttrMatch[1]);
        if (!record) return fail(res, 404, "回测记录不存在。");
        if (record.status !== "done") return fail(res, 400, "回测尚未完成，无法归因。");
        const attribution = computeAttribution({
          equity: record.equity,
          trades: record.trades,
          holdings: record.holdings,
          initialCash: Number(record.config.initialCash) || 100000,
          bench: record.equity.map((r) => ({ date: r.date, value: r.bench })),
        });
        return send(res, 200, { ok: true, backtestId: record.id, strategy: record.strategy, attribution });
      }
      if (btMatch) {
        const id = btMatch[1];
        if (req.method === "GET") {
          const record = loadBacktest(id);
          if (!record) return fail(res, 404, "回测记录不存在。");
          return send(res, 200, { ok: true, backtest: record });
        }
        if (req.method === "DELETE") {
          db.prepare("DELETE FROM backtest_equity WHERE bt_id = ?").run(id);
          db.prepare("DELETE FROM backtest_trades WHERE bt_id = ?").run(id);
          db.prepare("DELETE FROM backtest_holdings WHERE bt_id = ?").run(id);
          db.prepare("DELETE FROM backtests WHERE id = ?").run(id);
          return send(res, 200, { ok: true });
        }
      }

      /* ----- 市场快照（涨幅榜 / 成交额榜） ----- */
      if (req.method === "GET" && p === "/market/movers") {
        const sort = String(q.get("sort") || "f3");
        const order = String(q.get("order") || "1");
        const size = Math.min(50, Number(q.get("size")) || 20);
        try {
          const res2 = await fetchList({ page: 1, size, sort, order: Number(order) });
          return send(res, 200, { ok: true, total: res2.total, items: res2.items });
        } catch (err) {
          // 东财的列表接口容易被限流，这里降级而不是让整页报错
          return send(res, 200, {
            ok: true, items: [], total: 0, degraded: true,
            message: "全市场列表接口暂时不可用（数据源限流），稍后重试。",
          });
        }
      }

      /* ----- 模拟盘 ----- */
      if (req.method === "GET" && p === "/accounts") {
        const items = listAccounts(db).map((a) => {
          const detail = accountDetail(db, a.id);
          return {
            ...a,
            equity: detail.equity,
            mv: detail.mv,
            totalReturn: detail.totalReturn,
            positions: detail.positions.length,
            lastNav: detail.latestNav,
          };
        });
        return send(res, 200, { ok: true, items, clock: marketClock() });
      }

      if (req.method === "POST" && p === "/accounts") {
        const body = await readBody(req);
        let symbols = (Array.isArray(body.symbols) ? body.symbols : []).map((s) => normalizeSecid(s));
        if (!symbols.length) {
          symbols = listUniverse(db, String(body.watchlist || DEFAULT_WATCHLIST)).map((r) => r.secid).slice(0, 20);
        }
        if (!symbols.length) return fail(res, 400, "没有可交易的标的。");
        await withCalendar();
        await ensureBarsMany(db, symbols, { years: 3 });
        const account = createAccount(db, { ...body, symbols });
        if (body.replay !== false) {
          try { await replayAccount(db, account.id, { from: body.startDate }); } catch { /* 回放失败不影响账户创建 */ }
        }
        return send(res, 200, { ok: true, account: accountDetail(db, account.id) });
      }

      const acctMatch = p.match(/^\/accounts\/([^/]+)(\/[a-z]+)?$/);
      if (acctMatch) {
        const id = acctMatch[1];
        const action = acctMatch[2] || "";
        if (req.method === "GET" && !action) {
          const detail = accountDetail(db, id);
          if (!detail) return fail(res, 404, "账户不存在。");
          return send(res, 200, { ok: true, account: detail });
        }
        if (req.method === "DELETE" && !action) {
          if (!deleteAccount(db, id)) return fail(res, 404, "账户不存在。");
          return send(res, 200, { ok: true });
        }
        if (req.method === "POST" && action === "/tick") {
          const result = await tickAccount(db, id);
          return send(res, 200, { ok: true, result, account: accountDetail(db, id) });
        }
        if (req.method === "POST" && action === "/replay") {
          const body = await readBody(req);
          await withCalendar();
          const result = await replayAccount(db, id, { from: body.from, to: body.to });
          return send(res, 200, { ok: true, account: result.account });
        }
        if (req.method === "POST" && action === "/status") {
          const body = await readBody(req);
          const status = String(body.status || "");
          if (!["running", "paused"].includes(status)) return fail(res, 400, "状态只能是 running 或 paused。");
          setAccountStatus(db, id, status);
          return send(res, 200, { ok: true, account: accountDetail(db, id) });
        }
        if (req.method === "GET" && action === "/preview") {
          const account = getAccount(db, id);
          if (!account) return fail(res, 404, "账户不存在。");
          const secids = [...new Set([...account.config.symbols, ...accountDetail(db, id).positions.map((x) => x.secid)])];
          const quotes = await fetchSnapshot(secids);
          const weights = computeWeights(db, account, quotes, todayStr());
          return send(res, 200, { ok: true, weights, quotes });
        }
      }

      return fail(res, 404, "未知的量化接口：" + p);
    } catch (err) {
      return fail(res, 500, err.message || String(err));
    }
  };
}

/**
 * 启动时初始化：日历、股票列表、默认自选池。全部后台执行，失败只记日志。
 */
export async function initQuant({ db, dataRoot, log = console.log }) {
  const root = dataRoot || globalThis.__DEEPSEEK_SEA_DATA_ROOT__ || process.env.DEEPSEEK_WEB_DATA || process.cwd();
  try {
    await ensureCalendar(db);
  } catch (err) {
    log("[quant] 交易日历初始化失败：" + err.message);
  }
  ensureDefaultWatchlist(db);
  try {
    if (countSymbols(db) === 0) {
      const job = startSymbolSync(db);
      log("[quant] 正在后台同步股票列表（任务 " + job.id + "）");
    }
  } catch (err) {
    log("[quant] 股票列表同步失败：" + err.message);
  }
  // 自定义策略：只在用户显式启用后才会执行策略代码
  try {
    if (getMeta(db, "custom_strategies_enabled") === "1") {
      const raw = scanStrategyDir(path.join(root, "agent-workspace", "strategies"));
      const okList = raw.filter((i) => i.ok);
      setCustomStrategies(okList.map((i) => Object.assign({}, i.definition, { file: i.basename })));
      log("[quant] 已加载 " + okList.length + " 个自定义策略" + (raw.length - okList.length ? "（" + (raw.length - okList.length) + " 个有错误）" : ""));
    }
  } catch (err) {
    log("[quant] 自定义策略加载失败：" + err.message);
  }
  // 收盘后自动生成因子信号（只在交易日 15:05 之后触发一次）
  try {
    startSignalScheduler(db, { reportsDir: path.join(root, "agent-workspace", "reports"), log });
  } catch (err) {
    log("[quant] 信号调度器启动失败：" + err.message);
  }
}
