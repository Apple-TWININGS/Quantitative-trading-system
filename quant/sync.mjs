/**
 * 行情同步服务
 *
 * 三件事：
 * 1) 全市场股票列表入库（东财 clist 分页）
 * 2) 批量拉日线入库（前复权，默认 10 年）
 * 3) 长任务进度（job），供前端轮询，避免一个 HTTP 请求卡几十秒
 */
import { upsertBars, upsertSymbols, countSymbols, readBars, barRange, addUniverse, getMeta, setMeta, nowIso } from "./db.mjs";
import { fetchKline, fetchList, QuoteError } from "./market.mjs";

export const DEFAULT_YEARS = 10;

/* ---------------- 长任务 ---------------- */

const jobs = new Map();
const MAX_JOBS = 30;

let jobSeq = 0;

export function getJob(id) {
  return jobs.get(id) || null;
}

export function listJobs(limit = 10) {
  return [...jobs.values()].sort((a, b) => b.seq - a.seq).slice(0, limit);
}

export function createJob(type, total) {
  jobSeq += 1;
  const job = {
    id: "job_" + Date.now().toString(36) + "_" + jobSeq,
    seq: jobSeq,
    type,
    status: "running",
    total,
    done: 0,
    failed: 0,
    current: "",
    message: "",
    errors: [],
    startedAt: nowIso(),
    finishedAt: null,
    result: null,
  };
  jobs.set(job.id, job);
  while (jobs.size > MAX_JOBS) {
    const oldest = [...jobs.values()].sort((a, b) => a.seq - b.seq)[0];
    jobs.delete(oldest.id);
  }
  return job;
}

export function finishJob(job, status, extra = {}) {
  job.status = status;
  job.finishedAt = nowIso();
  Object.assign(job, extra);
  return job;
}

/* ---------------- 股票列表 ---------------- */

/**
 * 同步全市场 A 股列表（约 5500 只，56 页）。
 * 东财对连续翻页比较敏感，这里逐页节流 + 重试 + 部分成功也落库。
 */
export function startSymbolSync(db, { scope = "a", pageSize = 100, maxPages = 80 } = {}) {
  const job = createJob("symbols", maxPages);
  (async () => {
    const rows = [];
    let total = 0;
    let stoppedAt = 0;
    try {
      for (let page = 1; page <= maxPages; page += 1) {
        if (total) job.total = Math.max(1, Math.ceil(total / pageSize));
        let res = null;
        let lastErr = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            res = await fetchList({ page, size: pageSize, scope, sort: "f3", order: 1 });
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
            job.current = "第 " + page + " 页失败，重试中（" + (attempt + 1) + "/3）";
            await sleep(800 * (attempt + 1));
          }
        }
        if (!res) {
          stoppedAt = page;
          if (job.errors.length < 20) job.errors.push("第 " + page + " 页：" + (lastErr ? lastErr.message : "未知错误"));
          break;
        }
        total = res.total || total;
        if (!res.items.length) break;
        rows.push(...res.items.map((it) => ({
          secid: it.secid,
          code: it.code,
          market: it.market,
          name: it.name,
          board: it.board,
          type: it.type,
        })));
        job.done = page;
        job.current = "第 " + page + " 页，累计 " + rows.length + " 只";
        if (page * pageSize >= total) break;
        await sleep(150);
      }
      const n = upsertSymbols(db, rows);
      setMeta(db, "symbols_synced_at", nowIso());
      const partial = stoppedAt > 0;
      finishJob(job, partial && n === 0 ? "failed" : "done", {
        message: (partial ? "部分完成：" : "已同步 ") + n + " 只标的" + (stoppedAt ? "（第 " + stoppedAt + " 页后停止，可重试补齐）" : ""),
        result: { count: n, total, partial },
      });
    } catch (err) {
      finishJob(job, "failed", { message: err.message });
    }
  })();
  return job;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 首次启动时确保股票列表存在（后台跑，不阻塞启动） */
export function ensureSymbols(db) {
  if (countSymbols(db) > 0) return null;
  return startSymbolSync(db);
}

/* ---------------- K 线同步 ---------------- */

/** 过滤明显异常的 bar（负价是前复权老数据的产物；停牌日通常没有 bar） */
export function sanitizeBars(bars) {
  const out = [];
  let dropped = 0;
  const seen = new Set();
  for (const b of bars) {
    const ok = b && b.date && [b.open, b.high, b.low, b.close].every(Number.isFinite) &&
      b.close > 0 && b.open > 0 && b.high > 0 && b.low > 0 &&
      b.high >= b.low && b.high >= b.close * 0.5 && b.low <= b.close * 1.5;
    if (!ok || seen.has(b.date)) { dropped += 1; continue; }
    seen.add(b.date);
    out.push(b);
  }
  return { bars: out, dropped };
}

async function syncOne(db, secid, { years = DEFAULT_YEARS, period = "1d", adjust = "qfq", force = false } = {}) {
  const range = barRange(db, secid, period, adjust);
  const limit = Math.ceil(years * 244);
  if (!force && range && range.n > 0) {
    const last = range.last;
    const today = new Date().toISOString().slice(0, 10);
    if (last >= today) return { secid, wrote: 0, skipped: true };
    const res = await fetchKline(secid, { period, adjust, limit });
    const { bars } = sanitizeBars(res.bars);
    const fresh = bars.filter((b) => b.date > last);
    const wrote = upsertBars(db, secid, period, adjust, fresh);
    return { secid, wrote, name: res.name };
  }
  const res = await fetchKline(secid, { period, adjust, limit });
  const { bars, dropped } = sanitizeBars(res.bars);
  const wrote = upsertBars(db, secid, period, adjust, bars);
  if (res.name) {
    upsertSymbols(db, [{ secid, code: res.code, market: Number(secid.split(".")[0]), name: res.name, board: "main" }]);
  }
  return { secid, wrote, dropped, name: res.name, bars };
}

/**
 * 批量同步日线（后台任务）。
 */
export function startBarSync(db, secids, { years = DEFAULT_YEARS, period = "1d", adjust = "qfq", force = false } = {}) {
  const list = [...new Set(secids.filter(Boolean))];
  const job = createJob("bars", list.length);
  (async () => {
    let totalWrote = 0;
    const CONCURRENCY = 4;
    let cursor = 0;
    async function worker() {
      while (cursor < list.length) {
        const index = cursor;
        cursor += 1;
        const secid = list[index];
        job.current = secid;
        try {
          const res = await syncOne(db, secid, { years, period, adjust, force });
          totalWrote += res.wrote;
          job.done += 1;
        } catch (err) {
          job.failed += 1;
          job.done += 1;
          if (job.errors.length < 20) job.errors.push(secid + "：" + err.message);
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, worker));
      finishJob(job, job.failed === list.length && list.length ? "failed" : "done", {
        message: "写入 " + totalWrote + " 根 K 线，" + job.failed + " 只失败",
        result: { wrote: totalWrote, failed: job.failed },
      });
    } catch (err) {
      finishJob(job, "failed", { message: err.message });
    }
  })();
  return job;
}

/** 同步单只（同步等待，用于交互式查询前补数据） */
export async function ensureBarsFor(db, secid, { years = DEFAULT_YEARS, period = "1d", adjust = "qfq" } = {}) {
  const range = barRange(db, secid, period, adjust);
  if (range && range.n >= 30) return { secid, cached: true, bars: readBars(db, secid, { period, adj: adjust }) };
  const res = await syncOne(db, secid, { years, period, adjust, force: true });
  return { secid, cached: false, bars: res.bars || readBars(db, secid, { period, adj: adjust }) };
}

/** 并发补齐多只标的的历史，回测前调用 */
export async function ensureBarsMany(db, secids, { years = DEFAULT_YEARS, period = "1d", adjust = "qfq" } = {}) {
  const list = [...new Set(secids.filter(Boolean))];
  const missing = [];
  for (const secid of list) {
    const range = barRange(db, secid, period, adjust);
    if (!range || !range.n || range.n < 30) missing.push(secid);
  }
  if (!missing.length) return { fetched: 0, missing: 0 };
  const job = startBarSync(db, missing, { years, period, adjust, force: true });
  // 等待任务结束（回测需要数据就绪）
  const started = Date.now();
  while (job.status === "running" && Date.now() - started < 180000) {
    await new Promise((r) => setTimeout(r, 200));
  }
  return { fetched: missing.length, failed: job.failed, errors: job.errors };
}

/* ---------------- 默认自选池 ---------------- */

export const DEFAULT_WATCHLIST = "核心池";
const DEFAULT_PICKS = [
  "1.600519", // 贵州茅台
  "0.000858", // 五粮液
  "0.300750", // 宁德时代
  "1.601318", // 中国平安
  "1.600036", // 招商银行
  "0.000001", // 平安银行
  "1.600900", // 长江电力
  "0.002594", // 比亚迪
  "1.601899", // 紫金矿业
  "1.688981", // 中芯国际
];

export function ensureDefaultWatchlist(db) {
  const flag = getMeta(db, "default_watchlist_seeded");
  if (flag === "1") return false;
  addUniverse(db, DEFAULT_WATCHLIST, DEFAULT_PICKS);
  setMeta(db, "default_watchlist_seeded", "1");
  return true;
}

export { QuoteError };
