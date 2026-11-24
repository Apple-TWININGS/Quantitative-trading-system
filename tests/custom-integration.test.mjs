/**
 * 自定义策略与回测引擎的集成测试（合成数据，离线）
 *
 * 依赖 custom-strategies.mjs 的沙箱加载能力：
 * 文件 → 校验 → 注册 → 被回测引擎当成普通策略调用。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb, upsertBars, upsertSymbols, closeDb } from "../quant/db.mjs";
import { invalidateCalendar } from "../quant/calendar.mjs";
import { runBacktest } from "../quant/engine.mjs";
import { scanStrategyDir } from "../quant/custom-strategies.mjs";
import { setCustomStrategies, clearCustomStrategies, isCustomStrategy, getStrategyDef, listStrategyMeta } from "../quant/strategies.mjs";

const MA_STRATEGY = `({
  kind: "custom_ma_hold",
  name: "均线持有",
  description: "价格在均线之上就持有，等权分配",
  params: [{ key: "window", label: "均线窗口", type: "number", default: 10, min: 3, max: 60, step: 1 }],
  decide(ctx, prepared, params) {
    var out = {};
    for (var s = 0; s < ctx.symbols.length; s += 1) {
      var secid = ctx.symbols[s];
      var i = ctx.idx(secid);
      if (i < params.window) continue;
      var series = ctx.series(secid);
      var sum = 0;
      for (var k = i - params.window + 1; k <= i; k += 1) sum += series.close[k];
      var ma = sum / params.window;
      if (series.close[i] > ma) out[secid] = 1;
    }
    var keys = Object.keys(out);
    if (!keys.length) return out;
    var w = 1 / keys.length;
    for (var j = 0; j < keys.length; j += 1) out[keys[j]] = w;
    return out;
  }
})`;

const BAD_STRATEGY = `({
  kind: "custom_boom",
  name: "会抛异常的策略",
  params: [],
  decide() { throw new Error("boom"); }
})`;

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

function bars(dates, { start = 10, drift = 0.001, noise = 0.006, seed = 1 } = {}) {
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
      high: +(Math.max(open, close) * 1.004).toFixed(2),
      low: +(Math.min(open, close) * 0.996).toFixed(2),
      close: +close.toFixed(2),
      volume: 150000,
      amount: 3e8,
    };
  });
}

function setup() {
  const dates = weekdays(200);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-custom-"));
  const db = openDb(dir);
  upsertBars(db, "1.000001", "1d", "qfq", bars(dates, { start: 3000, noise: 0.004, seed: 51 }));
  upsertBars(db, "1.000300", "1d", "qfq", bars(dates, { start: 4000, noise: 0.005, seed: 52 }));
  const symbols = [];
  for (let i = 0; i < 4; i += 1) {
    const secid = "1.60" + String(3000 + i);
    upsertBars(db, secid, "1d", "qfq", bars(dates, { start: 12 + i, drift: 0.002 - i * 0.0008, seed: 60 + i }));
    symbols.push(secid);
  }
  upsertSymbols(db, symbols.map((secid, i) => ({
    secid, code: secid.split(".")[1], market: 1, name: "测" + i, board: "main", industry: "行业" + (i % 2),
  })));
  invalidateCalendar();
  const strategyDir = path.join(dir, "strategies");
  fs.mkdirSync(strategyDir, { recursive: true });
  fs.writeFileSync(path.join(strategyDir, "ma_hold.js"), MA_STRATEGY, "utf8");
  fs.writeFileSync(path.join(strategyDir, "boom.js"), BAD_STRATEGY, "utf8");
  return { db, dir, dates, symbols, strategyDir };
}

function cleanup(env) {
  clearCustomStrategies();
  closeDb();
  try { fs.rmSync(env.dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

test("扫描目录：好策略与坏策略分别被识别", () => {
  const env = setup();
  try {
    const items = scanStrategyDir(env.strategyDir);
    assert.equal(items.length, 2);
    const ok = items.find((i) => i.basename === "ma_hold.js");
    const bad = items.find((i) => i.basename === "boom.js");
    assert.equal(ok.ok, true, JSON.stringify(ok.errors));
    assert.equal(ok.definition.kind, "custom_ma_hold");
    // 抛异常的策略在加载阶段仍是合法的（异常发生在 decide 时）
    assert.equal(bad.ok, true);
    assert.equal(scanStrategyDir(path.join(env.dir, "nope")).length, 0);
  } finally {
    cleanup(env);
  }
});

test("自定义策略注册后能被回测引擎调用", async () => {
  const env = setup();
  try {
    const items = scanStrategyDir(env.strategyDir);
    const defs = items.filter((i) => i.ok).map((i) => Object.assign({}, i.definition, { file: i.basename }));
    setCustomStrategies(defs);

    assert.equal(isCustomStrategy("custom_ma_hold"), true);
    assert.ok(getStrategyDef("custom_ma_hold"));
    const meta = listStrategyMeta().find((m) => m.kind === "custom_ma_hold");
    assert.ok(meta, "自定义策略应出现在策略列表里");
    assert.equal(meta.custom, true);
    assert.ok(Array.isArray(meta.params));

    const res = await runBacktest(env.db, {
      from: env.dates[0],
      to: env.dates[env.dates.length - 1],
      symbols: env.symbols,
      initialCash: 300000,
      strategy: { kind: "custom_ma_hold", params: { window: 10 } },
    });
    assert.ok(res.equity.length > 100);
    assert.ok(res.trades.length > 0, "自定义策略应该产生成交");
    assert.ok(Number.isFinite(res.metrics.totalReturn));
  } finally {
    cleanup(env);
  }
});

test("自定义策略抛异常：回测不崩，只在 warnings 里报告", async () => {
  const env = setup();
  try {
    const items = scanStrategyDir(env.strategyDir);
    setCustomStrategies(items.filter((i) => i.ok).map((i) => Object.assign({}, i.definition, { file: i.basename })));

    const res = await runBacktest(env.db, {
      from: env.dates[0],
      to: env.dates[env.dates.length - 1],
      symbols: env.symbols,
      initialCash: 100000,
      strategy: { kind: "custom_boom", params: {} },
    });
    assert.ok(res.equity.length > 100, "回测应照常跑完");
    assert.equal(res.trades.length, 0, "策略每天都抛错，不应产生成交");
    assert.ok(res.warnings.some((w) => w.includes("自定义策略运行异常")), "warnings 应记录策略异常");
  } finally {
    cleanup(env);
  }
});

test("停用自定义策略后不再出现在策略列表", () => {
  const env = setup();
  try {
    const items = scanStrategyDir(env.strategyDir);
    setCustomStrategies(items.filter((i) => i.ok).map((i) => Object.assign({}, i.definition, { file: i.basename })));
    assert.ok(listStrategyMeta().some((m) => m.kind === "custom_ma_hold"));
    clearCustomStrategies();
    assert.equal(isCustomStrategy("custom_ma_hold"), false);
    assert.ok(!listStrategyMeta().some((m) => m.kind === "custom_ma_hold"));
    assert.equal(getStrategyDef("custom_ma_hold"), null);
  } finally {
    cleanup(env);
  }
});
