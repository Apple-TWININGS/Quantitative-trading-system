/**
 * 参数寻优（带防过拟合）
 *
 * 只给"最优参数"是最容易骗人的做法：在样本内挑出来的参数，换一段行情往往就失效。
 * 所以这里强制做三件事：
 * 1. 样本内 / 样本外分割（默认 70/30），两段分别回测；
 * 2. 报告全部组合的两段表现，而不是只报冠军；
 * 3. 用"样本内外目标相关性""参数边际稳定性""样本内冠军在样本外的排名"来判断结果可不可信。
 */
import { allTradingDays } from "./calendar.mjs";
import { runBacktest } from "./engine.mjs";
import { getStrategyDef, normalizeParams } from "./strategies.mjs";
import { createJob, finishJob } from "./sync.mjs";

export const OBJECTIVES = [
  { key: "sharpe", label: "夏普比率", hint: "风险调整后收益，最常用" },
  { key: "calmar", label: "卡玛比率", hint: "年化收益 / 最大回撤" },
  { key: "totalReturn", label: "总收益", hint: "只看收益，容易选到高波动参数" },
  { key: "excessReturn", label: "超额收益", hint: "相对基准，需先同步基准行情" },
];

/** 笛卡尔积展开参数网格 */
export function expandGrid(ranges, maxCombos = 60) {
  const keys = Object.keys(ranges || {});
  if (!keys.length) throw new Error("参数范围不能为空。");
  let combos = [{}];
  for (const key of keys) {
    const raw = ranges[key];
    const values = Array.isArray(raw) ? raw : String(raw).split(",");
    const clean = values
      .map((v) => Number(v))
      .filter((v) => Number.isFinite(v));
    if (!clean.length) throw new Error("参数 " + key + " 没有有效取值。");
    if (new Set(clean).size > 30) throw new Error("参数 " + key + " 取值过多（上限 30 个）。");
    const next = [];
    for (const combo of combos) {
      for (const v of clean) next.push(Object.assign({}, combo, { [key]: v }));
    }
    combos = next;
  }
  if (combos.length > maxCombos * 4) {
    throw new Error("参数组合共 " + combos.length + " 个，过多。请缩小取值或分批跑（建议 ≤ " + maxCombos + "）。");
  }
  return combos.slice(0, maxCombos * 4);
}

export function objectiveValue(metrics, objective = "sharpe") {
  const m = metrics || {};
  const key = objective === "excess" ? "excessReturn" : objective;
  const v = Number(m[key]);
  return Number.isFinite(v) ? v : 0;
}

/** 简易 Spearman（秩相关），用于衡量样本内外排序一致性 */
export function spearmanRank(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return null;
  const rank = (arr) => {
    const idx = arr.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]);
    const out = new Array(arr.length);
    let i = 0;
    while (i < idx.length) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j += 1;
      const avg = (i + j) / 2 + 1;
      for (let k = i; k <= j; k += 1) out[idx[k][1]] = avg;
      i = j + 1;
    }
    return out;
  };
  const ra = rank(a.slice(0, n));
  const rb = rank(b.slice(0, n));
  const mean = (n + 1) / 2;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let k = 0; k < n; k += 1) {
    num += (ra[k] - mean) * (rb[k] - mean);
    da += (ra[k] - mean) ** 2;
    db += (rb[k] - mean) ** 2;
  }
  if (da <= 0 || db <= 0) return null;
  const r = num / Math.sqrt(da * db);
  return Number.isFinite(r) ? r : null;
}

function slim(metrics, objective) {
  return {
    objective: objectiveValue(metrics, objective),
    totalReturn: round(metrics.totalReturn, 4),
    cagr: round(metrics.cagr, 4),
    maxDrawdown: round(metrics.maxDrawdown, 4),
    sharpe: round(metrics.sharpe, 3),
    calmar: round(metrics.calmar, 3),
    excessReturn: round(metrics.excessReturn, 4),
    winRate: round(metrics.winRate, 3),
    trades: metrics.tradeCount || 0,
  };
}

function round(v, digits) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const p = Math.pow(10, digits);
  return Math.round(n * p) / p;
}

/**
 * 同步执行寻优（调用方负责放进后台任务）。
 */
export async function runOptimization(db, config = {}) {
  const kind = String(config.strategy?.kind || "ma_cross");
  const def = getStrategyDef(kind);
  if (!def) throw new Error("未知策略：" + kind);
  const symbols = [...new Set((config.symbols || []).map(String).filter(Boolean))];
  if (!symbols.length) throw new Error("寻优至少需要 1 个标的。");
  if (symbols.length > 40) throw new Error("寻优建议不超过 40 只标的（当前 " + symbols.length + " 只），否则单轮太慢。");

  const objective = String(config.objective || "sharpe");
  const splitRatio = Math.min(0.9, Math.max(0.5, Number(config.splitRatio) || 0.7));
  const baseParams = normalizeParams(kind, config.strategy?.params || {});
  const combos = expandGrid(config.ranges || {}, Number(config.maxCombos) || 60);

  const days = allTradingDays(db).filter((d) => d >= (config.from || "") && d <= (config.to || "9999-12-31"));
  if (days.length < 80) throw new Error("寻优区间至少需要 80 个交易日（当前 " + days.length + "）。");
  const splitDate = days[Math.floor(days.length * splitRatio)];
  const from = days[0];
  const to = days[days.length - 1];

  const results = [];
  for (let i = 0; i < combos.length; i += 1) {
    const params = Object.assign({}, baseParams, combos[i]);
    const base = {
      symbols,
      strategy: { kind, params },
      initialCash: Number(config.initialCash) || 100000,
      benchSecid: config.benchSecid || "1.000300",
      slippage: config.slippage,
      risk: config.risk || null,
      rebalanceBand: config.rebalanceBand,
    };
    try {
      const isRes = await runBacktest(db, Object.assign({}, base, { from, to: splitDate }));
      const oosRes = await runBacktest(db, Object.assign({}, base, { from: splitDate, to }));
      results.push({
        params,
        is: slim(isRes.metrics, objective),
        oos: slim(oosRes.metrics, objective),
        isDays: isRes.days,
        oosDays: oosRes.days,
      });
    } catch (err) {
      results.push({ params, error: err.message, is: null, oos: null });
    }
  }

  const valid = results.filter((r) => r.is && r.oos);
  if (!valid.length) throw new Error("所有参数组合都回测失败了。");

  const byIS = valid.slice().sort((a, b) => b.is.objective - a.is.objective);
  const byOOS = valid.slice().sort((a, b) => b.oos.objective - a.oos.objective);
  const bestIS = byIS[0];
  const bestOOS = byOOS[0];

  // 样本内冠军在样本外的排名（越靠前说明越可能是运气）
  const bestISRankOOS = byOOS.findIndex((r) => r === bestIS) + 1;
  const isOosCorr = spearmanRank(valid.map((r) => r.is.objective), valid.map((r) => r.oos.objective));
  const overfitCount = valid.filter((r) => r.is.objective > 0 && r.oos.objective <= 0).length;

  // 参数边际：某个参数取不同值时，样本外目标的均值。平坦说明稳健，陡峭说明敏感
  const marginal = {};
  for (const key of Object.keys(config.ranges || {})) {
    const groups = {};
    for (const r of valid) {
      const v = r.params[key];
      if (v === undefined) continue;
      (groups[v] = groups[v] || []).push(r);
    }
    marginal[key] = Object.keys(groups).map(Number).sort((a, b) => a - b).map((v) => {
      const list = groups[v];
      return {
        value: v,
        count: list.length,
        meanIS: round(list.reduce((a, r) => a + r.is.objective, 0) / list.length, 3),
        meanOOS: round(list.reduce((a, r) => a + r.oos.objective, 0) / list.length, 3),
      };
    });
  }

  const notes = [];
  if (isOosCorr === null) notes.push("样本内外排序相关性无法计算（样本太少或目标值全相同）。");
  else if (isOosCorr < 0.2) notes.push("样本内外目标排序相关性仅 " + isOosCorr.toFixed(2) + "：参数选择很可能是在拟合噪声，建议缩小参数范围或换目标。");
  else if (isOosCorr < 0.5) notes.push("样本内外相关性 " + isOosCorr.toFixed(2) + "（偏弱）：结论仅供参考。");
  if (bestISRankOOS > Math.max(3, Math.ceil(valid.length * 0.3))) {
    notes.push("样本内冠军在样本外只排第 " + bestISRankOOS + "/" + valid.length + "，典型的过拟合信号。");
  }
  if (overfitCount > valid.length * 0.3) {
    notes.push("有 " + overfitCount + "/" + valid.length + " 组参数样本内为正、样本外为负，整体稳健性差。");
  }
  if (!notes.length) notes.push("样本内外表现一致性尚可，但仍建议只用样本外表现做决策。");

  return {
    config: {
      symbols, strategy: { kind, params: baseParams }, objective, splitRatio,
      splitDate, from, to, initialCash: Number(config.initialCash) || 100000,
      combos: combos.length, valid: valid.length,
    },
    results: results.map((r) => ({
      params: r.params,
      is: r.is,
      oos: r.oos,
      error: r.error || null,
    })),
    bestByIS: bestIS,
    bestByOOS: bestOOS,
    diagnostics: {
      isOosCorr: isOosCorr === null ? null : round(isOosCorr, 3),
      bestISRankOOS,
      overfitCount,
      validCount: valid.length,
      notes,
    },
    marginal,
  };
}

/**
 * 后台寻优任务：一次请求返回任务 id，前端轮询 /api/quant/jobs/:id。
 */
export function startOptimization(db, config) {
  const kind = String(config.strategy?.kind || "ma_cross");
  const combos = (() => {
    try { return expandGrid(config.ranges || {}, Number(config.maxCombos) || 60); } catch { return []; }
  })();
  const job = createJob("optimize", combos.length || 1);
  (async () => {
    const started = Date.now();
    try {
      job.current = "准备数据";
      const result = await runOptimization(db, Object.assign({}, config, { strategy: { kind, params: config.strategy?.params } }));
      job.done = job.total;
      finishJob(job, "done", {
        message: "完成 " + job.total + " 组参数（" + Math.round((Date.now() - started) / 1000) + "s）",
        result,
      });
    } catch (err) {
      finishJob(job, "failed", { message: err.message || String(err) });
    }
  })();
  return job;
}
