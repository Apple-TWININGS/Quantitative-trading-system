/**
 * 组合风控
 *
 * 位置：策略 decide() 产出目标权重之后、引擎生成委托之前。
 * 所有规则都是"只减不增"的约束——可以降杠杆、砍集中度，但绝不放大仓位。
 *
 * 规则（按执行顺序）：
 * 1. maxPositions  持仓数量上限（按权重取前 N）
 * 2. maxWeight     单票权重上限
 * 3. industryCap   单行业权重上限（按行业等比例压缩）
 * 4. targetVol     波动率目标（用 Σwᵢσᵢ 作为组合波动的保守估计，超目标则整体缩放）
 * 5. corrCap       高相关去重（同涨同跌的票留一个）
 * 6. maxDrawdown   回撤熔断（权益跌破前高一定比例后整体降杠杆）
 */

export const DEFAULT_RISK = {
  maxWeight: 0.2,
  maxPositions: 10,
  industryCap: 0.4,
  targetVol: 0,
  volLookback: 20,
  corrCap: 0,
  corrLookback: 60,
  maxDrawdown: 0,
  drawdownScale: 0.5,
};

const TRADING_DAYS = 252;

/** 年化波动：最近 lookback 个日收益的样本标准差 × √252 */
export function annualizedVol(series, i, lookback = 20) {
  if (!series || !Array.isArray(series.close) || i < 1) return null;
  const start = Math.max(1, i - lookback + 1);
  const rets = [];
  for (let k = start; k <= i; k += 1) {
    const prev = series.close[k - 1];
    const cur = series.close[k];
    if (!Number.isFinite(prev) || !Number.isFinite(cur) || prev <= 0) continue;
    rets.push(cur / prev - 1);
  }
  if (rets.length < 5) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (rets.length - 1);
  const vol = Math.sqrt(variance) * Math.sqrt(TRADING_DAYS);
  return Number.isFinite(vol) ? vol : null;
}

/** 日收益序列（用于相关性） */
function returnsOf(series, i, lookback) {
  const start = Math.max(1, i - lookback + 1);
  const out = [];
  for (let k = start; k <= i; k += 1) {
    const prev = series.close[k - 1];
    const cur = series.close[k];
    out.push(Number.isFinite(prev) && Number.isFinite(cur) && prev > 0 ? cur / prev - 1 : 0);
  }
  return out;
}

/** 皮尔逊相关系数；长度不足或方差为 0 返回 null */
export function correlation(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 10) return null;
  const x = a.slice(-n);
  const y = b.slice(-n);
  const mx = x.reduce((p, c) => p + c, 0) / n;
  const my = y.reduce((p, c) => p + c, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let k = 0; k < n; k += 1) {
    const dx = x[k] - mx;
    const dy = y[k] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx <= 1e-12 || syy <= 1e-12) return null;
  const r = sxy / Math.sqrt(sxx * syy);
  return Number.isFinite(r) ? r : null;
}

function normalize(weights) {
  const sum = Object.values(weights).reduce((a, b) => a + b, 0);
  if (sum > 1) for (const k of Object.keys(weights)) weights[k] /= sum;
  return weights;
}

/**
 * 应用风控。
 * @param {object} input
 *   weights      {secid: weight}
 *   risk         风控配置（缺省用 DEFAULT_RISK）
 *   seriesMap    {secid: {close:[], ...}}
 *   idxMap       {secid: 当日下标，-1 表示停牌}
 *   industryMap  {secid: 行业名}
 *   equity       当前权益
 *   peakEquity   历史最高权益
 * @returns {{weights:object, adjustments:Array, stats:object}}
 */
export function applyRisk(input) {
  const cfg = Object.assign({}, DEFAULT_RISK, input.risk || {});
  const seriesMap = input.seriesMap || {};
  const idxMap = input.idxMap || {};
  const industryMap = input.industryMap || {};
  const adjustments = [];

  // 0. 清洗：只保留有正权重、且当日有行情的标的
  let weights = {};
  for (const [secid, w] of Object.entries(input.weights || {})) {
    const val = Number(w);
    if (!Number.isFinite(val) || val <= 0) continue;
    const i = idxMap[secid];
    if (i === undefined || i < 0) continue;
    weights[secid] = Math.min(1, val);
  }
  if (!Object.keys(weights).length) {
    return { weights: {}, adjustments, stats: emptyStats() };
  }

  // 1. 持仓数量上限
  if (cfg.maxPositions > 0) {
    const sorted = Object.entries(weights).sort((a, b) => b[1] - a[1]);
    if (sorted.length > cfg.maxPositions) {
      const dropped = sorted.slice(cfg.maxPositions);
      weights = {};
      for (const [secid, w] of sorted.slice(0, cfg.maxPositions)) weights[secid] = w;
      adjustments.push({
        type: "maxPositions",
        detail: "持仓数 " + sorted.length + " 超过上限 " + cfg.maxPositions + "，剔除 " + dropped.length + " 只",
        secids: dropped.map((d) => d[0]),
      });
    }
  }

  // 2. 单票权重上限
  if (cfg.maxWeight > 0) {
    let capped = 0;
    for (const secid of Object.keys(weights)) {
      if (weights[secid] > cfg.maxWeight) {
        weights[secid] = cfg.maxWeight;
        capped += 1;
      }
    }
    if (capped) adjustments.push({ type: "maxWeight", detail: capped + " 只权重被压到 " + (cfg.maxWeight * 100).toFixed(0) + "%" });
  }

  // 3. 行业暴露上限
  if (cfg.industryCap > 0) {
    const groups = {};
    for (const [secid, w] of Object.entries(weights)) {
      const key = industryMap[secid] || "未分类";
      (groups[key] = groups[key] || []).push([secid, w]);
    }
    for (const [industry, list] of Object.entries(groups)) {
      const sum = list.reduce((a, b) => a + b[1], 0);
      if (sum <= cfg.industryCap + 1e-9) continue;
      const scale = cfg.industryCap / sum;
      for (const [secid] of list) weights[secid] *= scale;
      adjustments.push({
        type: "industryCap",
        detail: "行业「" + industry + "」暴露 " + (sum * 100).toFixed(1) + "% 超上限，压缩至 " +
          (cfg.industryCap * 100).toFixed(0) + "%",
      });
    }
  }

  // 4. 波动率目标
  let estimatedVol = 0;
  const vols = {};
  for (const secid of Object.keys(weights)) {
    const v = annualizedVol(seriesMap[secid], idxMap[secid], cfg.volLookback);
    vols[secid] = v;
    if (v !== null) estimatedVol += weights[secid] * v;
  }
  if (cfg.targetVol > 0 && estimatedVol > cfg.targetVol) {
    const scale = cfg.targetVol / estimatedVol;
    for (const secid of Object.keys(weights)) weights[secid] *= scale;
    adjustments.push({
      type: "targetVol",
      detail: "估计组合波动 " + (estimatedVol * 100).toFixed(1) + "% 超目标 " +
        (cfg.targetVol * 100).toFixed(0) + "%，整体缩放至 " + (scale * 100).toFixed(0) + "%",
    });
  }

  // 5. 高相关去重
  if (cfg.corrCap > 0 && Object.keys(weights).length > 1) {
    const secids = Object.keys(weights);
    const rets = {};
    for (const secid of secids) rets[secid] = returnsOf(seriesMap[secid], idxMap[secid], cfg.corrLookback);
    let changed = true;
    while (changed) {
      changed = false;
      const list = Object.keys(weights).sort((a, b) => weights[b] - weights[a]);
      outer:
      for (let i = 0; i < list.length; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          const a = list[i];
          const b = list[j];
          const r = correlation(rets[a], rets[b]);
          if (r !== null && Math.abs(r) > cfg.corrCap) {
            // 保留权重更高的，剔除另一个
            const drop = weights[a] >= weights[b] ? b : a;
            delete weights[drop];
            adjustments.push({
              type: "corrCap",
              detail: a.split(".")[1] + " 与 " + b.split(".")[1] + " 相关性 " + r.toFixed(2) +
                " 超过 " + cfg.corrCap + "，剔除 " + drop.split(".")[1],
            });
            changed = true;
            break outer;
          }
        }
      }
    }
  }

  // 6. 回撤熔断
  const equity = Number(input.equity);
  const peak = Number(input.peakEquity);
  if (cfg.maxDrawdown > 0 && Number.isFinite(equity) && Number.isFinite(peak) && peak > 0) {
    const dd = 1 - equity / peak;
    if (dd >= cfg.maxDrawdown) {
      const scale = Math.max(0, Math.min(1, cfg.drawdownScale));
      for (const secid of Object.keys(weights)) weights[secid] *= scale;
      adjustments.push({
        type: "drawdownBreaker",
        detail: "回撤 " + (dd * 100).toFixed(1) + "% 触及熔断线 " + (cfg.maxDrawdown * 100).toFixed(0) +
          "%，敞口降至 " + (scale * 100).toFixed(0) + "%",
      });
    }
  }

  weights = normalize(weights);
  for (const secid of Object.keys(weights)) {
    if (weights[secid] < 1e-6) delete weights[secid];
  }

  const gross = Object.values(weights).reduce((a, b) => a + b, 0);
  const industries = {};
  for (const secid of Object.keys(weights)) {
    const key = industryMap[secid] || "未分类";
    industries[key] = (industries[key] || 0) + weights[secid];
  }

  return {
    weights,
    adjustments,
    stats: {
      positions: Object.keys(weights).length,
      grossExposure: round(gross, 4),
      estimatedVol: round(estimatedVol, 4),
      industries: Object.entries(industries)
        .map(([name, w]) => ({ name, weight: round(w, 4) }))
        .sort((a, b) => b.weight - a.weight),
    },
  };
}

function round(v, digits) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const p = Math.pow(10, digits);
  return Math.round(n * p) / p;
}

function emptyStats() {
  return { positions: 0, grossExposure: 0, estimatedVol: 0, industries: [] };
}

/** 给前端展示用的规则说明 */
export function riskRules() {
  return [
    { key: "maxWeight", label: "单票权重上限", unit: "比例", default: DEFAULT_RISK.maxWeight },
    { key: "maxPositions", label: "最大持仓数", unit: "只", default: DEFAULT_RISK.maxPositions },
    { key: "industryCap", label: "单行业上限", unit: "比例", default: DEFAULT_RISK.industryCap },
    { key: "targetVol", label: "目标年化波动（0=关）", unit: "比例", default: DEFAULT_RISK.targetVol },
    { key: "volLookback", label: "波动回看天数", unit: "日", default: DEFAULT_RISK.volLookback },
    { key: "corrCap", label: "相关性上限（0=关）", unit: "系数", default: DEFAULT_RISK.corrCap },
    { key: "maxDrawdown", label: "回撤熔断线（0=关）", unit: "比例", default: DEFAULT_RISK.maxDrawdown },
    { key: "drawdownScale", label: "熔断后敞口", unit: "比例", default: DEFAULT_RISK.drawdownScale },
  ];
}
