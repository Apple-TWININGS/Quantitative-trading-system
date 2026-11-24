/**
 * 多因子策略 + 组合风控的引擎级集成测试（合成数据，不联网）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb, upsertBars, upsertSymbols, closeDb } from "../quant/db.mjs";
import { invalidateCalendar } from "../quant/calendar.mjs";
import { runBacktest } from "../quant/engine.mjs";
import { computeAttribution } from "../quant/attribution.mjs";

function weekdays(n, start = "2024-01-02") {
  const out = [];
  const d = new Date(start + "T00:00:00");
  while (out.length < n) {
    const day = d.getDay();
    if (day !== 0 && day !== 6) out.push(d.toISOString().slice(0, 10));
    d.setDate(d.getDate() + 1);
  }
  return out;
}

/** 生成带行业的标的序列：drift 决定趋势，noise 决定波动 */
function seriesFrom(dates, { start = 10, drift = 0, noise = 0.004, seed = 1 } = {}) {
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  let close = start;
  return dates.map((date) => {
    const open = close * (1 + (rand() - 0.5) * 0.002);
    close = close * (1 + drift + (rand() - 0.5) * noise * 2);
    return {
      date,
      open: +open.toFixed(2),
      high: +(Math.max(open, close) * 1.003).toFixed(2),
      low: +(Math.min(open, close) * 0.997).toFixed(2),
      close: +close.toFixed(2),
      volume: 150000,
      amount: 200000000,
    };
  });
}

function setup() {
  const dates = weekdays(160);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-fac-"));
  const db = openDb(dir);
  upsertBars(db, "1.000001", "1d", "qfq", seriesFrom(dates, { start: 3000, drift: 0.0002, noise: 0.003, seed: 99 }));
  upsertBars(db, "1.000300", "1d", "qfq", seriesFrom(dates, { start: 4000, drift: 0.0003, noise: 0.004, seed: 98 }));

  const symbols = [];
  const strong = [];
  for (let i = 0; i < 12; i += 1) {
    const secid = (i % 2 === 0 ? "1.60" : "0.00") + String(1000 + i);
    const group = i < 4 ? "strong" : i < 8 ? "flat" : "weak";
    const drift = group === "strong" ? 0.0035 : group === "flat" ? 0.0001 : -0.0025;
    upsertBars(db, secid, "1d", "qfq", seriesFrom(dates, {
      start: 8 + i, drift, noise: 0.005, seed: 10 + i,
    }));
    symbols.push(secid);
    if (group === "strong") strong.push(secid);
  }
  upsertSymbols(db, symbols.map((secid, i) => ({
    secid,
    code: secid.split(".")[1],
    market: Number(secid.split(".")[0]),
    name: "测试" + i,
    board: "main",
    industry: i < 6 ? "甲行业" : "乙行业",
  })));
  invalidateCalendar();
  return { db, dir, dates, symbols, strong };
}

function cleanup(env) {
  closeDb();
  try { fs.rmSync(env.dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

test("factor_rank：趋势最强的标的被选中", async () => {
  const env = setup();
  try {
    const res = await runBacktest(env.db, {
      from: env.dates[0],
      to: env.dates[env.dates.length - 1],
      symbols: env.symbols,
      initialCash: 500000,
      strategy: { kind: "factor_rank", params: { lookback: 20, topN: 4, rebalance: 5 } },
    });
    assert.ok(res.trades.length > 0, "应该有成交");
    const bought = new Set(res.trades.filter((t) => t.side === "buy").map((t) => t.secid));
    assert.ok(bought.size > 0, "应该有买入标的");
    // 合成数据里强势组只有 4 只；允许噪声让震荡组偶尔挤进前 N，但强势组必须占绝对多数
    const strongBought = [...bought].filter((s) => env.strong.includes(s)).length;
    assert.ok(strongBought >= 3, "强势组至少应有 3 只被买入，实际 " + strongBought + " 只（共买 " + bought.size + " 只）");
    // 同时持有数不应超过 topN（停牌导致卖不掉时允许 +1 的余量）
    const perDate = {};
    for (const h of res.holdings) {
      if (!perDate[h.date]) perDate[h.date] = new Set();
      perDate[h.date].add(h.secid);
    }
    const maxHoldings = Object.values(perDate).reduce((m, s) => Math.max(m, s.size), 0);
    assert.ok(maxHoldings <= 5, "同时持仓不应超过 topN+1，实际 " + maxHoldings);
    assert.ok(Number.isFinite(res.metrics.totalReturn));
    assert.ok(res.metrics.totalReturn > 0, "强趋势行情下因子策略应为正收益，实际 " + res.metrics.totalReturn);
  } finally {
    cleanup(env);
  }
});

test("factor_rank + 组合风控：集中度受限、敞口下降、指标仍有效", async () => {
  const env = setup();
  try {
    const config = {
      from: env.dates[0],
      to: env.dates[env.dates.length - 1],
      symbols: env.symbols,
      initialCash: 500000,
      strategy: { kind: "factor_rank", params: { lookback: 20, topN: 6, rebalance: 5 } },
    };
    const plain = await runBacktest(env.db, config);
    const guarded = await runBacktest(env.db, Object.assign({}, config, {
      risk: { maxWeight: 0.2, maxPositions: 4, industryCap: 0.3, targetVol: 0.2, corrCap: 0.9 },
    }));

    assert.ok(guarded.risk, "结果里应包含风控信息");
    assert.ok(guarded.risk.avgExposure <= plain.risk?.avgExposure || guarded.risk.avgExposure <= 1);
    assert.ok(guarded.risk.avgExposure < 1, "风控后平均敞口应小于 100%，实际 " + guarded.risk.avgExposure);
    assert.ok(guarded.risk.avgPositions <= 4.001, "平均持仓不应超过 4 只：" + guarded.risk.avgPositions);
    assert.ok(Object.keys(guarded.risk.counts).length > 0, "应至少触发一类风控规则");
    for (const v of Object.values(guarded.metrics)) {
      if (typeof v === "number") assert.ok(Number.isFinite(v));
    }
    // 风控版本的归因必须能算通
    const attr = computeAttribution({
      equity: guarded.equity,
      trades: guarded.trades,
      holdings: guarded.holdings,
      initialCash: 500000,
      bench: guarded.equity.map((r) => ({ date: r.date, value: r.bench })),
    });
    assert.ok(Number.isFinite(attr.summary.totalReturn));
    assert.ok(attr.bySymbol.length > 0);
  } finally {
    cleanup(env);
  }
});

test("factor_rank 在标的最少时也能安全降级", async () => {
  const env = setup();
  try {
    const res = await runBacktest(env.db, {
      from: env.dates[0],
      to: env.dates[env.dates.length - 1],
      symbols: [env.symbols[0]],
      initialCash: 100000,
      strategy: { kind: "factor_rank", params: { lookback: 20, topN: 3, rebalance: 5 } },
    });
    assert.equal(res.equity.length, env.dates.length);
    assert.ok(Number.isFinite(res.metrics.totalReturn));
  } finally {
    cleanup(env);
  }
});

test("风控参数缺失或为 0 时不改变策略行为", async () => {
  const env = setup();
  try {
    const base = {
      from: env.dates[0],
      to: env.dates[env.dates.length - 1],
      symbols: env.symbols.slice(0, 8),
      initialCash: 300000,
      strategy: { kind: "momentum_rank", params: { lookback: 20, topN: 3, rebalance: 10 } },
    };
    const a = await runBacktest(env.db, base);
    const b = await runBacktest(env.db, Object.assign({}, base, {
      risk: { maxWeight: 1, maxPositions: 0, industryCap: 0, targetVol: 0, corrCap: 0, maxDrawdown: 0 },
    }));
    assert.equal(a.trades.length, b.trades.length, "空风控不应改变成交笔数");
    assert.ok(Math.abs(a.metrics.totalReturn - b.metrics.totalReturn) < 1e-9);
  } finally {
    cleanup(env);
  }
});
