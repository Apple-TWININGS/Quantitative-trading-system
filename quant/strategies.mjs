/**
 * 策略注册表
 *
 * 策略 = 参数声明 + prepare（一次性预计算指标）+ decide（每个交易日收盘后给出目标权重）
 *
 * 关键设计：
 * - decide 返回 { secid: weight }，weight 是占组合净值的比例（0~1）。
 * - 引擎负责把"权重差"翻译成"信号日收盘 → 次日开盘"的委托，策略不关心撮合细节。
 * - 所有指标在 prepare 里一次算完，decide 只做 O(标的数) 的查表，回测 10 年 × 300 只也只有千万级操作。
 */
import { sma, ema, rsi, boll, macd, highest, lowest } from "./indicators.mjs";
import { factorValue, crossSection, combineFactors, selectTop } from "./factors.mjs";

function num(params, key, def) {
  const v = Number(params?.[key]);
  return Number.isFinite(v) ? v : def;
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

/** 序列在 j 位置的 n 日涨幅；数据不足返回 null */
function retAt(values, j, n) {
  if (j - n < 0) return null;
  const a = values[j - n];
  const b = values[j];
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0) return null;
  return b / a - 1;
}

/* ============================================================
   1. 买入持有（基准策略，用来验证引擎本身没有 midas touch）
   ============================================================ */
const buyHold = {
  kind: "buy_hold",
  name: "买入持有",
  description: "等权买入全部标的并持有到最后一天。用于检验引擎与基准的口径是否一致。",
  supportsMulti: true,
  params: [],
  prepare() {
    return {};
  },
  decide(ctx) {
    const out = {};
    const live = ctx.symbols.filter((s) => ctx.idx(s) >= 0);
    if (!live.length) return out;
    const w = 1 / live.length;
    for (const s of live) out[s] = w;
    return out;
  },
};

/* ============================================================
   2. 双均线交叉
   ============================================================ */
const maCross = {
  kind: "ma_cross",
  name: "双均线交叉",
  description: "快线上穿慢线持有、下穿清仓。最经典的趋势跟随，适合单标的中线。",
  supportsMulti: true,
  params: [
    { key: "fast", label: "快线周期", type: "number", default: 5, min: 2, max: 120, step: 1 },
    { key: "slow", label: "慢线周期", type: "number", default: 20, min: 3, max: 250, step: 1 },
  ],
  prepare({ symbols, series, params }) {
    const fast = clamp(Math.round(num(params, "fast", 5)), 2, 120);
    const slow = clamp(Math.round(num(params, "slow", 20)), 3, 250);
    const out = {};
    for (const s of symbols) {
      const close = series[s].close;
      out[s] = {
        fast: sma(close, fast),
        slow: sma(close, slow),
      };
    }
    return out;
  },
  decide(ctx, prepared) {
    const out = {};
    const live = ctx.symbols.filter((s) => ctx.idx(s) >= 0);
    const longs = [];
    for (const s of live) {
      const j = ctx.idx(s);
      const p = prepared[s];
      if (!p) continue;
      const f = p.fast[j];
      const sl = p.slow[j];
      if (!Number.isFinite(f) || !Number.isFinite(sl)) continue;
      if (f > sl) longs.push(s);
    }
    if (!longs.length) return out;
    const w = 1 / longs.length;
    for (const s of longs) out[s] = w;
    return out;
  },
};

/* ============================================================
   3. RSI 反转
   ============================================================ */
const rsiReversal = {
  kind: "rsi_reversal",
  name: "RSI 超跌反转",
  description: "RSI 跌破超卖线买入、升破超买线卖出。震荡市利器，趋势市容易被反复打脸。",
  supportsMulti: true,
  params: [
    { key: "period", label: "RSI 周期", type: "number", default: 14, min: 3, max: 60, step: 1 },
    { key: "oversold", label: "超卖线", type: "number", default: 30, min: 5, max: 50, step: 1 },
    { key: "overbought", label: "超买线", type: "number", default: 70, min: 50, max: 95, step: 1 },
  ],
  prepare({ symbols, series, params }) {
    const period = clamp(Math.round(num(params, "period", 14)), 3, 60);
    const out = {};
    for (const s of symbols) out[s] = { rsi: rsi(series[s].close, period) };
    return out;
  },
  decide(ctx, prepared, params) {
    const oversold = num(params, "oversold", 30);
    const overbought = num(params, "overbought", 70);
    const out = {};
    const longs = [];
    for (const s of ctx.symbols) {
      const j = ctx.idx(s);
      if (j < 0) { if (ctx.holdingWeight(s) > 0) longs.push(s); continue; }
      const r = prepared[s]?.rsi?.[j];
      if (!Number.isFinite(r)) continue;
      const holding = ctx.holdingWeight(s) > 0;
      if (holding) {
        if (r < overbought) longs.push(s); // 继续持有直到超买
      } else if (r <= oversold) {
        longs.push(s); // 超跌买入
      }
    }
    if (!longs.length) return out;
    const w = 1 / longs.length;
    for (const s of longs) out[s] = w;
    return out;
  },
};

/* ============================================================
   4. 布林带突破
   ============================================================ */
const bollBreak = {
  kind: "boll_breakout",
  name: "布林带突破",
  description: "收盘突破上轨追多、跌破中轨离场。趋势启动的经典抓法，假突破是它的主要成本。",
  supportsMulti: true,
  params: [
    { key: "period", label: "周期", type: "number", default: 20, min: 5, max: 120, step: 1 },
    { key: "k", label: "带宽倍数", type: "number", default: 2, min: 1, max: 4, step: 0.1 },
  ],
  prepare({ symbols, series, params }) {
    const period = clamp(Math.round(num(params, "period", 20)), 5, 120);
    const k = clamp(num(params, "k", 2), 1, 4);
    const out = {};
    for (const s of symbols) out[s] = boll(series[s].close, period, k);
    return out;
  },
  decide(ctx, prepared) {
    const out = {};
    const longs = [];
    for (const s of ctx.symbols) {
      const j = ctx.idx(s);
      if (j < 0) { if (ctx.holdingWeight(s) > 0) longs.push(s); continue; }
      const b = prepared[s];
      if (!b) continue;
      const close = ctx.series(s).close[j];
      const upper = b.upper[j];
      const mid = b.mid[j];
      const holding = ctx.holdingWeight(s) > 0;
      if (holding) {
        if (Number.isFinite(mid) && close > mid) longs.push(s);
      } else if (Number.isFinite(upper) && close > upper) {
        longs.push(s);
      }
    }
    if (!longs.length) return out;
    const w = 1 / longs.length;
    for (const s of longs) out[s] = w;
    return out;
  },
};

/* ============================================================
   5. 动量轮动
   ============================================================ */
const momentumRank = {
  kind: "momentum_rank",
  name: "动量轮动",
  description: "每隔 N 天按过去一段时间涨幅排序，持有最强的 TopN 只。横截面策略，只适合多标的。",
  supportsMulti: true,
  params: [
    { key: "lookback", label: "动量回看天数", type: "number", default: 20, min: 3, max: 250, step: 1 },
    { key: "topN", label: "持有只数", type: "number", default: 3, min: 1, max: 20, step: 1 },
    { key: "rebalance", label: "调仓间隔(交易日)", type: "number", default: 5, min: 1, max: 60, step: 1 },
    { key: "minMomentum", label: "最低动量阈值", type: "number", default: 0, min: -0.5, max: 0.5, step: 0.01 },
  ],
  prepare({ symbols, series }) {
    const out = {};
    for (const s of symbols) out[s] = { close: series[s].close };
    return out;
  },
  decide(ctx, prepared, params, state) {
    const lookback = clamp(Math.round(num(params, "lookback", 20)), 3, 250);
    const topN = clamp(Math.round(num(params, "topN", 3)), 1, 20);
    const rebalance = clamp(Math.round(num(params, "rebalance", 5)), 1, 60);
    const minMom = num(params, "minMomentum", 0);
    if (!state.counter) state.counter = 0;
    const isRebalanceDay = state.counter % rebalance === 0;
    state.counter += 1;
    if (!isRebalanceDay) return ctx.currentWeights();

    const scored = [];
    for (const s of ctx.symbols) {
      const j = ctx.idx(s);
      if (j < 0) continue;
      const r = retAt(prepared[s].close, j, lookback);
      if (r === null) continue;
      if (r < minMom) continue;
      scored.push({ secid: s, ret: r });
    }
    scored.sort((a, b) => b.ret - a.ret);
    const picks = scored.slice(0, topN);
    const out = {};
    if (!picks.length) return out;
    const w = 1 / picks.length;
    for (const p of picks) out[p.secid] = w;
    return out;
  },
};

/* ============================================================
   6. MACD 趋势
   ============================================================ */
const macdTrend = {
  kind: "macd_trend",
  name: "MACD 趋势",
  description: "DIF 上穿 DEA 且位于零轴上方时持有。把趋势强度与方向合成一个信号，滞后但稳。",
  supportsMulti: true,
  params: [
    { key: "fast", label: "快线", type: "number", default: 12, min: 2, max: 60, step: 1 },
    { key: "slow", label: "慢线", type: "number", default: 26, min: 3, max: 120, step: 1 },
    { key: "signal", label: "信号线", type: "number", default: 9, min: 2, max: 60, step: 1 },
    { key: "aboveZero", label: "要求零轴上方(1/0)", type: "number", default: 1, min: 0, max: 1, step: 1 },
  ],
  prepare({ symbols, series, params }) {
    const fast = clamp(Math.round(num(params, "fast", 12)), 2, 60);
    const slow = clamp(Math.round(num(params, "slow", 26)), 3, 120);
    const signal = clamp(Math.round(num(params, "signal", 9)), 2, 60);
    const out = {};
    for (const s of symbols) out[s] = macd(series[s].close, fast, slow, signal);
    return out;
  },
  decide(ctx, prepared, params) {
    const needZero = num(params, "aboveZero", 1) >= 0.5;
    const out = {};
    const longs = [];
    for (const s of ctx.symbols) {
      const j = ctx.idx(s);
      if (j < 0) { if (ctx.holdingWeight(s) > 0) longs.push(s); continue; }
      const m = prepared[s];
      if (!m) continue;
      const dif = m.dif[j];
      const dea = m.dea[j];
      if (!Number.isFinite(dif) || !Number.isFinite(dea)) continue;
      const hold = dif > dea && (!needZero || dif > 0);
      if (hold) longs.push(s);
    }
    if (!longs.length) return out;
    const w = 1 / longs.length;
    for (const s of longs) out[s] = w;
    return out;
  },
};

/* ============================================================
   7. 通道突破（唐奇安）
   ============================================================ */
const channelBreak = {
  kind: "channel_breakout",
  name: "通道突破",
  description: "收盘创 N 日新高买入、跌破 M 日新低卖出。海龟法则的简化版，靠少数大趋势赚钱。",
  supportsMulti: true,
  params: [
    { key: "entry", label: "突破周期", type: "number", default: 20, min: 5, max: 250, step: 1 },
    { key: "exit", label: "离场周期", type: "number", default: 10, min: 3, max: 120, step: 1 },
  ],
  prepare({ symbols, series, params }) {
    const entry = clamp(Math.round(num(params, "entry", 20)), 5, 250);
    const exit = clamp(Math.round(num(params, "exit", 10)), 3, 120);
    const out = {};
    for (const s of symbols) {
      const close = series[s].close;
      out[s] = {
        hi: highest(close, entry),
        lo: lowest(close, exit),
      };
    }
    return out;
  },
  decide(ctx, prepared) {
    const out = {};
    const longs = [];
    for (const s of ctx.symbols) {
      const j = ctx.idx(s);
      if (j < 0) { if (ctx.holdingWeight(s) > 0) longs.push(s); continue; }
      const p = prepared[s];
      if (!p) continue;
      const close = ctx.series(s).close[j];
      const hi = p.hi[j - 1]; // 不含今日的前 N 日最高
      const lo = p.lo[j - 1];
      const holding = ctx.holdingWeight(s) > 0;
      if (holding) {
        if (Number.isFinite(lo) && close > lo) longs.push(s);
      } else if (Number.isFinite(hi) && close > hi) {
        longs.push(s);
      }
    }
    if (!longs.length) return out;
    const w = 1 / longs.length;
    for (const s of longs) out[s] = w;
    return out;
  },
};

/* ============================================================
   8. 多因子打分选股
   ============================================================ */
const factorRank = {
  kind: "factor_rank",
  name: "多因子打分",
  description: "截面打分选股：动量 + 低波动 + 均线偏离按权重合成，等权持有得分最高的 TopN，定期调仓。适合 20 只以上的选股池。",
  supportsMulti: true,
  params: [
    { key: "lookback", label: "动量/均线回看天数", type: "number", default: 60, min: 5, max: 250, step: 1 },
    { key: "topN", label: "持有只数", type: "number", default: 5, min: 1, max: 30, step: 1 },
    { key: "rebalance", label: "调仓间隔(交易日)", type: "number", default: 10, min: 1, max: 60, step: 1 },
    { key: "wMomentum", label: "动量权重", type: "number", default: 1, min: 0, max: 3, step: 0.1 },
    { key: "wVolatility", label: "低波动权重", type: "number", default: 0.5, min: 0, max: 3, step: 0.1 },
    { key: "wMaDistance", label: "均线偏离权重", type: "number", default: 0.5, min: 0, max: 3, step: 0.1 },
    { key: "minAmount", label: "最低成交额(亿元)", type: "number", default: 0.5, min: 0, max: 50, step: 0.1 },
  ],
  prepare() {
    return {};
  },
  decide(ctx, prepared, params, state) {
    const lookback = clamp(Math.round(num(params, "lookback", 60)), 5, 250);
    const topN = clamp(Math.round(num(params, "topN", 5)), 1, 30);
    const rebalance = clamp(Math.round(num(params, "rebalance", 10)), 1, 60);
    const weightCache = [num(params, "wMomentum", 1), num(params, "wVolatility", 0.5), num(params, "wMaDistance", 0.5)];
    const minAmount = Math.max(0, num(params, "minAmount", 0.5)) * 1e8;

    if (!state.counter) state.counter = 0;
    const isRebalanceDay = state.counter % rebalance === 0;
    state.counter += 1;
    if (!isRebalanceDay) return ctx.currentWeights();

    // 1) 可用标的：当日有行情 + 近 20 日均成交额达标（流动性过滤，避免买不进出不来）
    const entries = [];
    const symbols = [];
    for (const secid of ctx.symbols) {
      const i = ctx.idx(secid);
      if (i < 0) continue;
      const series = ctx.series(secid);
      const start = Math.max(0, i - 19);
      let amountSum = 0;
      let count = 0;
      for (let k = start; k <= i; k += 1) {
        const v = Number(series.amount ? series.amount[k] : 0);
        if (Number.isFinite(v)) { amountSum += v; count += 1; }
      }
      const avgAmount = count > 0 ? amountSum / count : 0;
      // 成交额缺失（备用数据源可能不提供 amount）时不做流动性过滤，避免把整池误杀
      if (minAmount > 0 && avgAmount > 0 && avgAmount < minAmount) continue;      symbols.push(secid);
      entries.push({ secid, series, i });
    }
    if (symbols.length < 1) return {};

    // 2) 三个价量因子（估值因子需要历史 PE，全市场截面拿不到，避免未来函数就不用）
    const momMap = crossSection({ type: "momentum", window: lookback }, entries);
    const volMap = crossSection({ type: "volatility", window: 20 }, entries);
    const maMap = crossSection({ type: "ma_distance", window: lookback }, entries);

    const mom = symbols.map((s) => (momMap.get(s) === undefined ? null : momMap.get(s)));
    // 波动率取负：低波动得高分
    const vol = symbols.map((s) => {
      const v = volMap.get(s);
      return v === undefined || v === null ? null : -v;
    });
    const mad = symbols.map((s) => (maMap.get(s) === undefined ? null : maMap.get(s)));

    // 3) 截面标准化后加权合成
    const combined = combineFactors(
      { momentum: mom, volatility: vol, ma_distance: mad },
      { momentum: weightCache[0], volatility: weightCache[1], ma_distance: weightCache[2] },
      { method: "zscore", minCoverage: 0.6 }
    );
    const picks = selectTop(combined.scores, topN);
    if (!picks.length) return {};

    const out = {};
    const w = 1 / picks.length;
    for (const idx of picks) out[symbols[idx]] = w;
    return out;
  },
};

export const STRATEGY_DEFS = [buyHold, maCross, rsiReversal, bollBreak, momentumRank, macdTrend, channelBreak, factorRank];

const byKind = new Map(STRATEGY_DEFS.map((d) => [d.kind, d]));

/* ============================================================
   自定义策略注册表
   ------------------------------------------------------------
   用户的策略文件由 custom-strategies.mjs 在沙箱里加载，这里只负责挂载。
   默认不加载；只有用户显式启用后才会出现在策略列表里。
   ============================================================ */
const customDefs = new Map();

/** 整体替换自定义策略集合（传入已加载好的 definition 数组） */
export function setCustomStrategies(list) {
  customDefs.clear();
  for (const def of list || []) {
    if (!def || !def.kind) continue;
    customDefs.set(def.kind, Object.assign({}, def, { custom: true }));
  }
}

export function clearCustomStrategies() {
  customDefs.clear();
}

export function isCustomStrategy(kind) {
  return customDefs.has(kind);
}

export function listCustomStrategyMeta() {
  return [...customDefs.values()].map((d) => ({
    kind: d.kind,
    name: d.name,
    description: d.description || "",
    params: Array.isArray(d.params) ? d.params : [],
    custom: true,
    file: d.file || null,
  }));
}

/** 内部使用：拿到含函数的定义数组（工具做临时注册/恢复时用） */
export function getCustomStrategies() {
  return [...customDefs.values()];
}

export function getStrategyDef(kind) {
  return byKind.get(kind) || customDefs.get(kind) || null;
}

/** 给前端用的元信息（参数、说明），不含函数 */
export function listStrategyMeta() {
  const builtin = STRATEGY_DEFS.map((d) => ({
    kind: d.kind,
    name: d.name,
    description: d.description,
    params: d.params,
  }));
  return builtin.concat(listCustomStrategyMeta());
}

/** 把任意参数对象规整成"合法且可复现"的形式（默认值 + 边界钳制） */
export function normalizeParams(kind, input) {
  const def = getStrategyDef(kind);
  if (!def) throw new Error("未知策略：" + kind);
  const params = {};
  for (const p of def.params) {
    let v = input && input[p.key] !== undefined ? Number(input[p.key]) : p.default;
    if (!Number.isFinite(v)) v = p.default;
    if (p.type === "number") {
      v = Math.min(p.max ?? Infinity, Math.max(p.min ?? -Infinity, v));
      if ((p.step ?? 1) === 1) v = Math.round(v);
    }
    params[p.key] = v;
  }
  return params;
}
