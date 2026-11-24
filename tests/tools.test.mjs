/**
 * AI 投研工具测试（合成数据，不联网）
 * 只测不依赖实时接口的工具：策略列表、自选池、日线摘要、回测。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb, upsertBars, upsertSymbols, addUniverse, closeDb } from "../quant/db.mjs";
import { invalidateCalendar } from "../quant/calendar.mjs";
import { runQuantTool, QUANT_TOOL_DEFS, QUANT_TOOL_NAMES, resolveSymbols } from "../quant/tools.mjs";
import { DEFAULT_WATCHLIST } from "../quant/sync.mjs";

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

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

function bars(dates, { start = 10, drift = 0.001, vol = 0.01, seed = 1 } = {}) {
  const rand = rng(seed);
  let close = start;
  return dates.map((date) => {
    const open = close * (1 + (rand() - 0.5) * 0.004);
    close = close * (1 + drift + (rand() - 0.5) * vol * 2);
    return {
      date,
      open: +open.toFixed(2),
      high: +(Math.max(open, close) * 1.004).toFixed(2),
      low: +(Math.min(open, close) * 0.996).toFixed(2),
      close: +close.toFixed(2),
      volume: 120000,
      amount: 1500000,
    };
  });
}

function setup() {
  const dates = weekdays(300);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-tools-"));
  const db = openDb(dir);
  upsertBars(db, "1.000001", "1d", "qfq", bars(dates, { start: 3000, vol: 0.004, seed: 3 }));
  upsertBars(db, "1.000300", "1d", "qfq", bars(dates, { start: 4000, vol: 0.005, seed: 4 }));
  upsertBars(db, "1.600519", "1d", "qfq", bars(dates, { start: 1600, drift: 0.0012, vol: 0.012, seed: 5 }));
  upsertBars(db, "0.300750", "1d", "qfq", bars(dates, { start: 200, drift: -0.0004, vol: 0.016, seed: 6 }));
  upsertSymbols(db, [
    { secid: "1.600519", code: "600519", market: 1, name: "贵州茅台", board: "main" },
    { secid: "0.300750", code: "300750", market: 0, name: "宁德时代", board: "gem" },
  ]);
  addUniverse(db, DEFAULT_WATCHLIST, ["1.600519", "0.300750"]);
  invalidateCalendar();
  return { db, dir, dates };
}

function cleanup(env) {
  closeDb();
  try { fs.rmSync(env.dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

test("工具定义合法：名字唯一、有描述、参数是对象", () => {
  assert.ok(QUANT_TOOL_DEFS.length >= 5);
  const names = new Set();
  for (const def of QUANT_TOOL_DEFS) {
    assert.equal(def.type, "function");
    assert.ok(def.function.name.startsWith("quant_"));
    assert.ok(def.function.description.length > 10, def.function.name + " 缺少描述");
    assert.equal(def.function.parameters.type, "object");
    assert.ok(!names.has(def.function.name), "工具名重复：" + def.function.name);
    names.add(def.function.name);
    assert.ok(QUANT_TOOL_NAMES.has(def.function.name));
  }
});

test("quant_strategies：返回策略 ID 与参数说明", async () => {
  const env = setup();
  try {
    const res = await runQuantTool("quant_strategies", {}, { db: env.db });
    assert.equal(res.ok, true);
    assert.match(res.modelText, /ma_cross/);
    assert.match(res.modelText, /momentum_rank/);
    assert.match(res.summary, /\d+ 个策略/);
  } finally {
    cleanup(env);
  }
});

test("quant_watchlist：list 读取自选池", async () => {
  const env = setup();
  try {
    const res = await runQuantTool("quant_watchlist", { action: "list" }, { db: env.db });
    assert.equal(res.ok, true);
    assert.match(res.modelText, /贵州茅台/);
    assert.match(res.modelText, /宁德时代/);
  } finally {
    cleanup(env);
  }
});

test("quant_kline：给出日线摘要与均线位置", async () => {
  const env = setup();
  try {
    const res = await runQuantTool("quant_kline", { symbol: "600519", days: 20 }, { db: env.db });
    assert.equal(res.ok, true);
    assert.match(res.modelText, /贵州茅台/);
    assert.match(res.modelText, /MA5/);
    assert.match(res.modelText, /MA20/);
    assert.match(res.summary, /日线摘要/);
  } finally {
    cleanup(env);
  }
});

test("quant_backtest：返回收益/回撤/夏普且数值自洽", async () => {
  const env = setup();
  try {
    const res = await runQuantTool("quant_backtest", {
      symbols: "600519,300750",
      strategy: "momentum_rank",
      params: { lookback: 10, topN: 1, rebalance: 5 },
      from: env.dates[0],
      to: env.dates[env.dates.length - 1],
      initialCash: 100000,
    }, { db: env.db });
    assert.equal(res.ok, true, res.modelText);
    assert.match(res.modelText, /总收益/);
    assert.match(res.modelText, /最大回撤/);
    assert.match(res.modelText, /夏普/);
    assert.match(res.modelText, /成交 \d+ 笔/);
    // 收益必须是合法百分比，不能是 NaN
    assert.ok(!/NaN|undefined/.test(res.modelText), "返回文本里出现 NaN/undefined：\n" + res.modelText);
  } finally {
    cleanup(env);
  }
});

test("quant_backtest：未知策略要给出可用列表", async () => {
  const env = setup();
  try {
    const res = await runQuantTool("quant_backtest", { symbols: "600519", strategy: "no_such" }, { db: env.db });
    assert.equal(res.ok, false);
    assert.match(res.modelText, /未知策略/);
    assert.match(res.modelText, /ma_cross/);
  } finally {
    cleanup(env);
  }
});

test("未知工具与缺失参数都要安全失败", async () => {
  const env = setup();
  try {
    const r1 = await runQuantTool("quant_nope", {}, { db: env.db });
    assert.equal(r1.ok, false);
    const r2 = await runQuantTool("quant_backtest", {}, { db: env.db });
    assert.equal(r2.ok, false);
    assert.match(r2.modelText, /symbols/);
    const r3 = await runQuantTool("quant_kline", {}, { db: env.db });
    assert.equal(r3.ok, false);
    const r4 = await runQuantTool("quant_strategies", {}, { db: null });
    assert.equal(r4.ok, false);
  } finally {
    cleanup(env);
  }
});

test("resolveSymbols：六位代码直接解析，不联网", async () => {
  const r = await resolveSymbols("600519, 000001");
  assert.equal(r.symbols.length, 2);
  assert.equal(r.symbols[0].secid, "1.600519");
  assert.equal(r.symbols[1].secid, "0.000001");
  assert.equal(r.failed.length, 0);
});
