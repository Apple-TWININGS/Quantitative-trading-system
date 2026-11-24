/**
 * 多因子选股（线上截面打分）
 *
 * 与回测里的 factor_rank 策略同一套因子口径：
 * 动量（越高越好）+ 低波动（取负）+ 均线偏离（越高越好），截面 zscore 后加权合成。
 *
 * 这里只读数据库里已有的日线，不触发网络请求——打分要快，数据准备交给同步流程。
 */
import { readBars, getSymbol } from "./db.mjs";
import { crossSection, combineFactors, selectTop } from "./factors.mjs";
import { poolSnapshot, POOL_NAME } from "./pool.mjs";

/**
 * @param {object} db
 * @param {object} options { topN, lookback, industry, weights, minBars }
 * @returns {{rows:Array, universe:number, skipped:number, pool:string}}
 */
export function screenPool(db, { topN = 20, lookback = 60, industry = "", weights = null, minBars = 60 } = {}) {
  const w = Object.assign({ momentum: 1, volatility: 0.5, ma_distance: 0.5 }, weights || {});
  let members = poolSnapshot(db, POOL_NAME);
  const keyword = String(industry || "").trim();
  if (keyword) members = members.filter((m) => String(m.industry || "").includes(keyword));

  const symbols = [];
  const entries = [];
  const meta = {};
  let skipped = 0;
  for (const m of members) {
    const bars = readBars(db, m.secid, { period: "1d", adj: "qfq" }).slice(-320);
    if (bars.length < Math.max(minBars, lookback + 10)) { skipped += 1; continue; }
    const series = {
      close: bars.map((b) => b.close),
      open: bars.map((b) => b.open),
      high: bars.map((b) => b.high),
      low: bars.map((b) => b.low),
      volume: bars.map((b) => b.volume),
      amount: bars.map((b) => b.amount),
    };
    symbols.push(m.secid);
    entries.push({ secid: m.secid, series, i: bars.length - 1 });
    meta[m.secid] = { ...m, close: bars[bars.length - 1].close, date: bars[bars.length - 1].date };
  }

  if (symbols.length < 3) {
    return { rows: [], universe: symbols.length, skipped, pool: POOL_NAME, insufficient: true };
  }

  const momMap = crossSection({ type: "momentum", window: lookback }, entries);
  const volMap = crossSection({ type: "volatility", window: 20 }, entries);
  const maMap = crossSection({ type: "ma_distance", window: lookback }, entries);

  const mom = symbols.map((s) => (momMap.get(s) === undefined ? null : momMap.get(s)));
  const vol = symbols.map((s) => {
    const v = volMap.get(s);
    return v === null || v === undefined ? null : -v;
  });
  const mad = symbols.map((s) => (maMap.get(s) === undefined ? null : maMap.get(s)));

  const combined = combineFactors(
    { momentum: mom, volatility: vol, ma_distance: mad },
    { momentum: w.momentum, volatility: w.volatility, ma_distance: w.ma_distance },
    { method: "zscore", minCoverage: 0.6 }
  );

  const order = selectTop(combined.scores, Math.max(1, Math.min(50, topN)));
  const rows = order.map((idx) => {
    const secid = symbols[idx];
    const info = meta[secid] || {};
    return {
      secid,
      code: info.code || secid.split(".")[1],
      name: info.name || getSymbol(db, secid)?.name || "",
      industry: info.industry || "",
      score: round(combined.scores[idx], 3),
      momentum: round(mom[idx], 4),
      volatility: round(vol[idx] === null ? null : -vol[idx], 4),
      maDistance: round(mad[idx], 4),
      close: info.close ?? null,
      date: info.date || null,
    };
  });

  return {
    rows,
    universe: symbols.length,
    skipped,
    pool: POOL_NAME,
    lookback,
    weights: w,
  };
}

function round(v, digits) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const p = Math.pow(10, digits);
  return Math.round(n * p) / p;
}
