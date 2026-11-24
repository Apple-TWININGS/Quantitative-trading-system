/**
 * 因子有效性检验（数据库侧）
 *
 * 把日线数据整理成"因子值 + 未来收益"的面板，交给 factor-eval.mjs 做纯计算。
 * 面板口径：每个交易日、每只有行情的标的，取当日因子值与未来 h 日收益。
 */
import { readBars, getSymbol } from "./db.mjs";
import { allTradingDays } from "./calendar.mjs";
import { factorValue } from "./factors.mjs";
import { evaluatePanel } from "./factor-eval.mjs";
import { poolSnapshot, POOL_NAME } from "./pool.mjs";

/**
 * 构建面板。
 * @returns {{panel:Array, universe:number, dates:number, skipped:number}}
 */
export function buildPanel(db, { secids, factor, horizon = 5, from = "", to = "", lookback = 320 } = {}) {
  const axis = allTradingDays(db).filter((d) => (!from || d >= from) && (!to || d <= to));
  const panel = [];
  let universe = 0;
  let skipped = 0;
  for (const secid of secids) {
    const bars = readBars(db, secid, { period: "1d", adj: "qfq", from: from || null, to: null }).slice(-lookback);
    if (bars.length < Math.max(30, (factor.window || 20) + horizon + 5)) { skipped += 1; continue; }
    const series = {
      close: bars.map((b) => b.close),
      open: bars.map((b) => b.open),
      high: bars.map((b) => b.high),
      low: bars.map((b) => b.low),
      volume: bars.map((b) => b.volume),
      amount: bars.map((b) => b.amount),
    };
    const pos = new Map(bars.map((b, i) => [b.date, i]));
    let used = 0;
    for (const date of axis) {
      const i = pos.get(date);
      if (i === undefined) continue;
      const f = factorValue(factor, series, i);
      if (f === null || !Number.isFinite(f)) continue;
      const j = i + horizon;
      if (j >= series.close.length) continue;
      const c0 = series.close[i];
      const c1 = series.close[j];
      if (!(c0 > 0) || !Number.isFinite(c1)) continue;
      panel.push({ date, secid, factor: f, forward: c1 / c0 - 1 });
      used += 1;
    }
    if (used > 0) universe += 1;
  }
  const dates = new Set(panel.map((r) => r.date)).size;
  return { panel, universe, dates, skipped };
}

/**
 * 多周期因子检验。
 * @param {object} options { secids, factor, horizons, quantiles, from, to, lookback }
 */
export function evaluateFactorFromDb(db, {
  secids,
  factor,
  horizons = [5, 10, 20],
  quantiles = 5,
  from = "",
  to = "",
  lookback = 320,
} = {}) {
  const list = [...new Set((secids || []).map(String))];
  if (!list.length) throw new Error("没有可检验的标的。");
  const spec = { type: String(factor.type || "momentum"), window: Number(factor.window) || 20 };
  const results = [];
  const notes = [];
  for (const horizon of horizons) {
    const built = buildPanel(db, { secids: list, factor: spec, horizon, from, to, lookback });
    if (!built.panel.length) {
      results.push({ horizon, empty: true, message: "没有足够数据" });
      continue;
    }
    // 同一交易日至少 5 只标的才有截面意义
    const evaluated = evaluatePanel(built.panel, { quantiles, minCrossSection: 8 });
    results.push({
      horizon,
      universe: built.universe,
      dates: built.dates,
      icSeries: evaluated.icSeries,
      summary: evaluated.summary,
      layered: evaluated.layered,
      spread: evaluated.spread,
      monotonicity: evaluated.monotonicity,
      coverage: evaluated.coverage,
      topTurnover: evaluated.topTurnover,
    });
  }
  const usable = results.filter((r) => !r.empty);
  if (!usable.length) throw new Error("所有周期都没有足够数据，无法检验因子有效性。");
  const best = usable.slice().sort((a, b) => Math.abs(b.summary.ir) - Math.abs(a.summary.ir))[0];
  notes.push("IC 是因子与未来收益的秩相关；IR = 平均 IC / IC 波动，通常 |IR| > 0.3 才算有一定信息量。");
  if (best && Math.abs(best.summary.mean) < 0.02) {
    notes.push("该因子在当前区间平均 IC 低于 0.02，基本没有预测能力。");
  }
  if (best && best.topTurnover !== null && best.topTurnover < 0.3) {
    notes.push("头部名单换手很快（重合度 " + best.topTurnover + "），交易成本会吃掉大部分收益。");
  }
  return {
    factor: spec,
    horizons: usable.map((r) => r.horizon),
    results,
    bestHorizon: best ? best.horizon : null,
    notes,
    pool: POOL_NAME,
  };
}

/** 默认标的：选股池 */
export function defaultSecids(db) {
  return poolSnapshot(db, POOL_NAME).map((m) => m.secid);
}

export { getSymbol };
