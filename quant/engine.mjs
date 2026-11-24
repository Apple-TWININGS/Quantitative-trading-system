/**
 * 回测引擎（A 股规则）
 *
 * 撮合假设（刻意保守，宁可低估收益）：
 * - T 日收盘出信号，T+1 日开盘成交（不使用当日收盘价，避免未来函数）。
 * - 买入按开盘价上浮 slippage，卖出按开盘价下浮 slippage。
 * - 一字涨停买不进、一字跌停卖不出、停牌（无 K 线/成交量为 0）不成交。
 * - T+1：当日买入的份额当日不可卖。
 * - 费用：佣金（双边，最低 5 元）+ 印花税（仅卖出）+ 过户费（双边）。
 * - 最小交易单位 100 股；清仓时允许卖出零股。
 */
import { readBars, getSymbol } from "./db.mjs";
import { allTradingDays } from "./calendar.mjs";
import { getStrategyDef, normalizeParams } from "./strategies.mjs";
import { computeMetrics, drawdownSeries } from "./metrics.mjs";
import { limitRatioFor } from "./market.mjs";
import { applyRisk } from "./risk.mjs";
import { safeDecide } from "./custom-strategies.mjs";

export const DEFAULT_FEES = {
  commission: 0.00025, // 万 2.5
  minCommission: 5,    // 最低 5 元
  stampDuty: 0.0005,   // 印花税 0.05%（2023-08-28 起减半）
  transferFee: 0.00001, // 过户费 0.001%
};

function roundPrice(v) {
  return Math.round(v * 100) / 100;
}

function compactSeries(bars) {
  const out = { dates: [], open: [], high: [], low: [], close: [], volume: [], amount: [], pos: new Map() };
  for (const b of bars) {
    out.pos.set(b.date, out.dates.length);
    out.dates.push(b.date);
    out.open.push(b.open);
    out.high.push(b.high);
    out.low.push(b.low);
    out.close.push(b.close);
    out.volume.push(b.volume);
    out.amount.push(b.amount);
  }
  return out;
}

/** 空序列占位，策略里可以安全索引（返回 null 表示数据不足） */
function emptySeries() {
  return { dates: [], open: [], high: [], low: [], close: [], volume: [], amount: [], pos: new Map() };
}

/**
 * 运行回测。
 * @param {object} db 已打开的 sqlite 连接
 * @param {object} config
 * @returns {Promise<object>} 回测结果（不落库，由调用方决定）
 */
export async function runBacktest(db, config = {}) {
  const strategyKind = String(config.strategy?.kind || "ma_cross");
  const def = getStrategyDef(strategyKind);
  if (!def) throw new Error("未知策略：" + strategyKind);
  const params = normalizeParams(strategyKind, config.strategy?.params || {});

  const symbols = [...new Set((config.symbols || []).map(String).filter(Boolean))];
  if (!symbols.length) throw new Error("回测至少需要 1 个标的。");
  if (symbols.length > 200) throw new Error("单次回测标的数上限 200（当前 " + symbols.length + "）。");

  const initialCash = Number(config.initialCash) > 0 ? Number(config.initialCash) : 100000;
  const fees = { ...DEFAULT_FEES, ...(config.fees || {}) };
  const slippage = Number.isFinite(Number(config.slippage)) ? Math.max(0, Number(config.slippage)) : 0.0005;
  const minTradeAmount = Number.isFinite(Number(config.minTradeAmount)) ? Number(config.minTradeAmount) : 2000;
  // 调仓阈值带：目标权重与当前权重的偏离小于该比例时不交易，避免每天为了几十块钱来回摩擦
  const rebalanceBand = Number.isFinite(Number(config.rebalanceBand)) ? Math.max(0, Number(config.rebalanceBand)) : 0.15;
  const maxPositions = Number(config.maxPositions) > 0 ? Math.floor(Number(config.maxPositions)) : 0;
  const stopLossPct = Number(config.stopLossPct) > 0 ? Number(config.stopLossPct) : 0;
  const benchSecid = config.benchSecid || "1.000300";
  // 组合风控层：只有显式传入 risk 才启用，保持老回测结果可复现
  const riskConfig = config.risk && typeof config.risk === "object" ? { ...config.risk } : null;

  // ---- 交易日轴 ----
  const allDays = allTradingDays(db);
  if (!allDays.length) throw new Error("交易日历为空，请先执行行情初始化。");
  const lastDay = allDays[allDays.length - 1];
  const from = String(config.from || "").slice(0, 10) || allDays[Math.max(0, allDays.length - 3 * 244)];
  const to = String(config.to || "").slice(0, 10) || lastDay;
  const axis = allDays.filter((d) => d >= from && d <= to);
  if (axis.length < 2) throw new Error("回测区间内的交易日不足 2 天（" + from + " ~ " + to + "）。");

  // 预热窗口：指标（均线、动量、因子）需要回测起点之前的历史，否则前 N 个交易日只能干等。
  // 这里只影响"能读到多少历史"，交易仍然只在 axis（from~to）内发生。
  const warmupBars = Math.max(0, Math.min(600, Number(config.warmupDays ?? 250)));
  const firstAxisIdx = allDays.indexOf(axis[0]);
  const loadFrom = firstAxisIdx > 0
    ? allDays[Math.max(0, firstAxisIdx - warmupBars)]
    : from;

  // ---- 数据装载 ----
  const seriesMap = {};
  const metaMap = {};
  const missing = [];
  for (const secid of symbols) {
    const bars = readBars(db, secid, { period: "1d", adj: "qfq", from: loadFrom, to });
    if (!bars.length) { missing.push(secid); seriesMap[secid] = emptySeries(); continue; }
    seriesMap[secid] = compactSeries(bars);
    const info = getSymbol(db, secid);
    const code = info?.code || secid.split(".")[1] || "";
    const name = info?.name || "";
    metaMap[secid] = { code, name, industry: info?.industry || "", limitRatio: limitRatioFor(code, name) };
  }
  const usable = symbols.filter((s) => seriesMap[s].dates.length > 0);
  if (!usable.length) throw new Error("所选标的在区间内没有任何 K 线数据，请先同步行情。");

  // 基准
  const benchBars = readBars(db, benchSecid, { period: "1d", adj: "qfq", from, to });
  const benchSeries = benchBars.length ? compactSeries(benchBars) : null;
  const warnings = [];
  if (!benchSeries) warnings.push("基准 " + benchSecid + " 没有行情数据，基准收益显示为 0。");
  // 资金够不够买一手
  for (const secid of usable) {
    const firstPrice = seriesMap[secid].close.find((v) => Number.isFinite(v) && v > 0);
    if (firstPrice && firstPrice * 100 > initialCash) {
      warnings.push(secid + " 一手约需 " + Math.round(firstPrice * 100) + " 元，超过初始资金 " + initialCash + " 元，不会产生成交。");
    }
  }

  // ---- 策略预计算 ----
  let prepared = {};
  try {
    prepared = typeof def.prepare === "function"
      ? (def.prepare({ symbols: usable, series: seriesMap, params }) || {})
      : {};
  } catch (err) {
    throw new Error("策略 prepare 执行失败：" + (err && err.message ? err.message : err));
  }
  const strategyState = {};

  // ---- 组合状态 ----
  const positions = new Map(); // secid -> {qty, avail, avgCost, lastPrice}
  let cash = initialCash;
  let pending = [];
  let peakEquity = initialCash;
  const riskCounts = {};
  const riskExposure = [];
  const strategyErrors = [];
  const industryMap = {};
  for (const [secid, meta] of Object.entries(metaMap)) {
    industryMap[secid] = meta.industry || "未分类";
  }
  const trades = [];
  const equity = [];
  const holdingsRows = [];

  const equityAtClose = () => {
    let mv = 0;
    for (const [secid, pos] of positions) mv += pos.qty * pos.lastPrice;
    return cash + mv;
  };

  const currentWeights = () => {
    const eq = equityAtClose();
    const out = {};
    if (eq <= 0) return out;
    for (const [secid, pos] of positions) {
      if (pos.qty > 0) out[secid] = (pos.qty * pos.lastPrice) / eq;
    }
    return out;
  };

  const holdingWeight = (secid) => {
    const pos = positions.get(secid);
    if (!pos || pos.qty <= 0) return 0;
    const eq = equityAtClose();
    return eq > 0 ? (pos.qty * pos.lastPrice) / eq : 0;
  };

  const feeFor = (side, amount) => {
    const commission = Math.max(amount * fees.commission, fees.minCommission);
    const transfer = amount * fees.transferFee;
    const tax = side === "sell" ? amount * fees.stampDuty : 0;
    return { commission, transfer, tax, total: commission + transfer + tax };
  };

  /* ---------------- 执行委托 ---------------- */

  function executeOrders(date, i) {
    // 卖出先执行，释放现金
    const sells = pending.filter((o) => o.side === "sell");
    const buys = pending.filter((o) => o.side === "buy");

    const fill = (order) => {
      const series = seriesMap[order.secid];
      const j = series.pos.get(date);
      if (j === undefined) return { ok: false, reason: "停牌无行情" };
      const bar = {
        open: series.open[j], high: series.high[j], low: series.low[j], close: series.close[j], volume: series.volume[j],
      };
      if (!(bar.volume > 0)) return { ok: false, reason: "停牌无成交" };
      const prevJ = j - 1;
      const prevClose = prevJ >= 0 ? series.close[prevJ] : bar.open;
      const ratio = metaMap[order.secid]?.limitRatio ?? 0.1;
      const limitUp = roundPrice(prevClose * (1 + ratio));
      const limitDown = roundPrice(prevClose * (1 - ratio));
      if (order.side === "buy" && bar.open >= limitUp - 0.005) return { ok: false, reason: "开盘涨停" };
      if (order.side === "sell" && bar.open <= limitDown + 0.005) return { ok: false, reason: "开盘跌停" };

      const pos = positions.get(order.secid) || { qty: 0, avail: 0, avgCost: 0, lastPrice: bar.open };
      if (order.side === "sell") {
        const qty = Math.min(order.qty, pos.avail);
        if (qty <= 0) return { ok: false, reason: "T+1 不可卖" };
        const price = bar.open * (1 - slippage);
        const amount = price * qty;
        const fee = feeFor("sell", amount);
        cash += amount - fee.total;
        pos.qty -= qty;
        pos.avail -= qty;
        if (pos.qty <= 1e-6) positions.delete(order.secid);
        else positions.set(order.secid, pos);
        trades.push({
          date, secid: order.secid, side: "sell", qty, price, amount,
          fee: fee.commission + fee.transfer, tax: fee.tax,
          pnl: (price - pos.avgCost) * qty - fee.total, reason: order.reason || "",
        });
        return { ok: true, price, qty };
      }

      // 买入
      const price = bar.open * (1 + slippage);
      let qty = order.qty;
      qty = Math.floor(qty / 100) * 100;
      if (qty < 100) return { ok: false, reason: "不足一手" };
      // 现金约束
      const affordable = Math.floor(cash / (price * (1 + fees.commission + fees.transferFee)) / 100) * 100;
      qty = Math.min(qty, affordable);
      if (qty < 100) return { ok: false, reason: "现金不足" };
      const amount = price * qty;
      const fee = feeFor("buy", amount);
      if (amount + fee.total > cash + 1e-6) return { ok: false, reason: "现金不足" };
      cash -= amount + fee.total;
      const oldQty = pos.qty || 0;
      const newQty = oldQty + qty;
      const avgCost = newQty > 0 ? ((pos.avgCost || 0) * oldQty + amount + fee.total) / newQty : price;
      positions.set(order.secid, {
        qty: newQty,
        avail: pos.avail || 0, // 今日买入不可卖（T+1）
        avgCost,
        lastPrice: bar.close,
      });
      trades.push({
        date, secid: order.secid, side: "buy", qty, price, amount,
        fee: fee.commission + fee.transfer, tax: 0, pnl: null, reason: order.reason || "",
      });
      return { ok: true, price, qty };
    };

    const results = [];
    for (const o of [...sells, ...buys]) {
      const r = fill(o);
      results.push({ ...o, ...r });
    }
    return results;
  }

  /* ---------------- 每日主循环 ---------------- */

  for (let i = 0; i < axis.length; i += 1) {
    const date = axis[i];

    // T+1 解禁：昨日买入的份额今天可卖
    for (const pos of positions.values()) pos.avail = pos.qty;

    // 执行上一交易日收盘生成的委托（按今日开盘价）
    const fills = pending.length ? executeOrders(date, i) : [];
    pending = [];

    // 收盘估值（停牌股沿用最近一次价格）
    for (const secid of usable) {
      const series = seriesMap[secid];
      const j = series.pos.get(date);
      if (j === undefined) continue;
      const pos = positions.get(secid);
      if (pos) pos.lastPrice = series.close[j];
    }

    const eq = equityAtClose();
    if (eq > peakEquity) peakEquity = eq;
    let benchValue = null;
    if (benchSeries) {
      const bj = benchSeries.pos.get(date);
      if (bj !== undefined) benchValue = benchSeries.close[bj];
    }
    equity.push({ date, equity: eq, cash, mv: eq - cash, benchValue });

    // 持仓快照（供前端查看）
    if (positions.size) {
      for (const [secid, pos] of positions) {
        if (pos.qty <= 0) continue;
        holdingsRows.push({
          date, secid, qty: pos.qty,
          price: roundPrice(pos.lastPrice || 0),
          value: pos.qty * pos.lastPrice,
          weight: eq > 0 ? (pos.qty * pos.lastPrice) / eq : 0,
        });
      }
    }

    // 最后一天只结算，不再下单
    if (i === axis.length - 1) break;

    // 策略决策（收盘后）
    const ctx = {
      date,
      i,
      symbols: usable,
      params,
      state: strategyState,
      series: (secid) => seriesMap[secid] || emptySeries(),
      idx: (secid) => {
        const s = seriesMap[secid];
        if (!s) return -1;
        const j = s.pos.get(date);
        return j === undefined ? -1 : j;
      },
      currentWeights,
      holdingWeight,
    };

    let target = {};
    if (def.custom) {
      // 自定义策略：任何异常都只影响当天信号，不能让整个回测崩掉
      const res = safeDecide(def, ctx, prepared, params, strategyState);
      target = res.weights || {};
      if (res.error) {
        strategyErrors.push(res.error);
        if (strategyErrors.length > 5) strategyErrors.length = 5;
      }
    } else {
      target = def.decide(ctx, prepared, params, strategyState) || {};
    }

    // 参数化风控：止损 / 最大持仓数
    let weights = {};
    for (const [secid, w] of Object.entries(target)) {
      const ww = Number(w);
      if (!Number.isFinite(ww) || ww <= 0) continue;
      weights[secid] = Math.min(1, ww);
    }
    if (stopLossPct > 0) {
      for (const [secid, pos] of positions) {
        if (pos.qty <= 0 || !(pos.avgCost > 0)) continue;
        const series = seriesMap[secid];
        const j = series.pos.get(date);
        if (j === undefined) continue;
        if (series.close[j] <= pos.avgCost * (1 - stopLossPct)) weights[secid] = 0;
      }
    }
    if (maxPositions > 0) {
      const sorted = Object.entries(weights).sort((a, b) => b[1] - a[1]).slice(0, maxPositions);
      for (const key of Object.keys(weights)) weights[key] = 0;
      for (const [secid, w] of sorted) weights[secid] = w;
    }
    // 权重和不得超过 1
    const sum = Object.values(weights).reduce((a, b) => a + b, 0);
    if (sum > 1) for (const k of Object.keys(weights)) weights[k] /= sum;

    // ---- 组合风控层（可选）----
    if (riskConfig) {
      const idxMap = {};
      for (const secid of usable) {
        const j = seriesMap[secid].pos.get(date);
        idxMap[secid] = j === undefined ? -1 : j;
      }
      const applied = applyRisk({
        weights,
        risk: riskConfig,
        seriesMap,
        idxMap,
        industryMap,
        equity: eq,
        peakEquity,
      });
      weights = applied.weights;
      for (const adj of applied.adjustments) {
        riskCounts[adj.type] = (riskCounts[adj.type] || 0) + 1;
      }
      riskExposure.push({
        date,
        exposure: applied.stats.grossExposure,
        positions: applied.stats.positions,
        vol: applied.stats.estimatedVol,
        industries: applied.stats.industries,
      });
    }

    // 目标权重 → 次日开盘委托
    const eqNow = equityAtClose();
    const allSecids = new Set([...Object.keys(weights), ...positions.keys()]);
    const orders = [];
    for (const secid of allSecids) {
      const series = seriesMap[secid];
      const j = series.pos.get(date);
      const pos = positions.get(secid);
      const curQty = pos ? pos.qty : 0;
      if (j === undefined) continue; // 停牌当日无法定价，放弃本次调仓
      const price = series.close[j];
      const targetW = weights[secid] || 0;
      const targetValue = eqNow * targetW;
      let targetQty = Math.floor(targetValue / price / 100) * 100;
      if (targetW <= 0) targetQty = 0;

      let diff = targetQty - curQty;
      if (diff === 0) continue;
      // 阈值带：只在偏离足够大时才调仓，避免价格波动带来的日常摩擦成本
      const drift = Math.abs(targetValue - curQty * price);
      const band = targetValue * rebalanceBand;
      if (targetW > 0 && curQty > 0 && drift < band) continue;
      if (diff > 0) {
        diff = Math.floor(diff / 100) * 100;
        if (diff < 100) continue;
        if (diff * price < minTradeAmount && targetW > 0 && curQty > 0) continue;
        orders.push({ secid, side: "buy", qty: diff, reason: "调仓买入" });
      } else {
        let sellQty = Math.min(curQty, -diff);
        // 清仓卖出允许零股
        if (targetQty === 0) sellQty = curQty;
        else sellQty = Math.floor(sellQty / 100) * 100;
        if (sellQty <= 0) continue;
        if (sellQty * price < minTradeAmount && targetW > 0) continue;
        orders.push({ secid, side: "sell", qty: sellQty, reason: targetQty === 0 ? "清仓/止损" : "调仓卖出" });
      }
    }
    // 先卖后买
    orders.sort((a, b) => (a.side === b.side ? 0 : a.side === "sell" ? -1 : 1));
    pending = orders;
  }

  /* ---------------- 汇总 ---------------- */

  for (const e of strategyErrors) warnings.push("自定义策略运行异常：" + e);

  const lastEquity = equity[equity.length - 1].equity;
  const benchCurve = benchSeries
    ? equity.map((row) => {
      const bj = benchSeries.pos.get(row.date);
      return { date: row.date, value: bj === undefined ? null : benchSeries.close[bj] };
    })
    : null;
  // 基准前向填充
  if (benchCurve) {
    let lastVal = null;
    for (const row of benchCurve) {
      if (row.value === null) row.value = lastVal;
      else lastVal = row.value;
    }
  }
  const benchFirst = benchCurve?.find((r) => r.value > 0)?.value || null;
  const benchNormalized = benchCurve && benchFirst
    ? benchCurve.map((r) => ({ date: r.date, value: r.value ? (initialCash * r.value) / benchFirst : null }))
    : null;

  const metrics = computeMetrics({
    equity: equity.map((r) => ({ date: r.date, equity: r.equity })),
    bench: benchNormalized,
    trades,
    initialCash,
  });
  const dd = drawdownSeries(equity.map((r) => ({ date: r.date, equity: r.equity })));

  const sellTrades = trades.filter((t) => t.side === "sell" && Number.isFinite(t.pnl));
  const wins = sellTrades.filter((t) => t.pnl > 0);

  return {
    config: {
      from, to, loadFrom, warmupDays: warmupBars, initialCash, symbols, benchSecid,
      fees, slippage, minTradeAmount, maxPositions, stopLossPct, rebalanceBand,
      strategy: { kind: strategyKind, params },
      risk: riskConfig,
      universe: config.universe || null,
    },
    strategy: { kind: strategyKind, name: def.name, params },
    symbolNames: Object.fromEntries(Object.entries(metaMap).map(([k, v]) => [k, v.name])),
    days: axis.length,
    missing,
    warnings,
    risk: riskConfig
      ? {
        config: riskConfig,
        counts: riskCounts,
        exposure: riskExposure,
        avgExposure: riskExposure.length
          ? riskExposure.reduce((a, r) => a + r.exposure, 0) / riskExposure.length
          : 0,
        maxExposure: riskExposure.reduce((a, r) => Math.max(a, r.exposure), 0),
        avgPositions: riskExposure.length
          ? riskExposure.reduce((a, r) => a + r.positions, 0) / riskExposure.length
          : 0,
      }
      : null,
    metrics,
    final: {
      cash,
      positions: [...positions.entries()]
        .filter(([, pos]) => pos.qty > 0)
        .map(([secid, pos]) => ({
          secid,
          qty: pos.qty,
          avgCost: roundPrice(pos.avgCost || 0),
          price: roundPrice(pos.lastPrice || 0),
        })),
    },
    equity: equity.map((row, idx) => ({
      date: row.date,
      equity: row.equity,
      bench: benchNormalized ? benchNormalized[idx].value : null,
      cash: row.cash,
      mv: row.mv,
      dd: dd[idx] ? dd[idx].dd : 0,
    })),
    trades,
    holdings: holdingsRows,
    summary: {
      finalEquity: lastEquity,
      totalReturn: lastEquity / initialCash - 1,
      tradeCount: trades.length,
      closedTrades: sellTrades.length,
      winTrades: wins.length,
      avgHoldWeight: holdingsRows.length ? holdingsRows.reduce((a, b) => a + b.weight, 0) / holdingsRows.length : 0,
    },
  };
}
