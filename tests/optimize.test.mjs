/**
 * 参数寻优测试（合成数据，离线）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb, upsertBars, upsertSymbols, closeDb } from "../quant/db.mjs";
import { invalidateCalendar } from "../quant/calendar.mjs";
import { expandGrid, objectiveValue, spearmanRank, runOptimization, startOptimization } from "../quant/optimize.mjs";
import { getJob } from "../quant/sync.mjs";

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
    const open = close * (1 + (rand() - 0.5) * 0.003);
    close = close * (1 + drift + (rand() - 0.5) * noise * 2);
    return {
      date,
      open: +open.toFixed(2),
      high: +(Math.max(open, close) * 1.004).toFixed(2),
      low: +(Math.min(open, close) * 0.996).toFixed(2),
      close: +close.toFixed(2),
      volume: 120000,
      amount: 2e8,
    };
  });
}

function setup() {
  const dates = weekdays(220);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-opt-"));
  const db = openDb(dir);
  upsertBars(db, "1.000001", "1d", "qfq", bars(dates, { start: 3000, noise: 0.004, seed: 9 }));
  upsertBars(db, "1.000300", "1d", "qfq", bars(dates, { start: 4000, noise: 0.005, seed: 8 }));
  const symbols = [];
  for (let i = 0; i < 4; i += 1) {
    const secid = "1.60" + String(1000 + i);
    upsertBars(db, secid, "1d", "qfq", bars(dates, { start: 15 + i, drift: 0.0015 - i * 0.0005, seed: 20 + i }));
    symbols.push(secid);
  }
  upsertSymbols(db, symbols.map((secid, i) => ({
    secid, code: secid.split(".")[1], market: 1, name: "测试" + i, board: "main", industry: "行业" + (i % 2),
  })));
  invalidateCalendar();
  return { db, dir, dates, symbols };
}

function cleanup(env) {
  closeDb();
  try { fs.rmSync(env.dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

test("expandGrid：笛卡尔积、去重与上限", () => {
  const combos = expandGrid({ fast: [3, 5], slow: [10, 20, 30] });
  assert.equal(combos.length, 6);
  assert.ok(combos.some((c) => c.fast === 3 && c.slow === 20));
  assert.throws(() => expandGrid({}), /不能为空/);
  assert.throws(() => expandGrid({ fast: [1, 2, 3], slow: Array.from({ length: 40 }, (_, i) => i + 1) }, 2), /过多/);
  // 字符串形式也支持
  assert.equal(expandGrid({ fast: "3,5", slow: "10,20" }).length, 4);
});

test("objectiveValue 与 spearmanRank", () => {
  assert.equal(objectiveValue({ sharpe: 1.2 }, "sharpe"), 1.2);
  assert.equal(objectiveValue({ excessReturn: 0.3 }, "excess"), 0.3);
  assert.equal(objectiveValue({}, "sharpe"), 0);
  assert.equal(spearmanRank([1, 2, 3], [10, 20, 30]), 1);
  assert.equal(spearmanRank([1, 2, 3], [30, 20, 10]), -1);
  assert.equal(spearmanRank([1, 1, 1], [1, 2, 3]), null);
  assert.equal(spearmanRank([1, 2], [1, 2]), null);
});

test("runOptimization：样本内外分割、诊断与排名", async () => {
  const env = setup();
  try {
    const res = await runOptimization(env.db, {
      symbols: env.symbols,
      strategy: { kind: "ma_cross", params: {} },
      ranges: { fast: [3, 5], slow: [10, 20] },
      from: env.dates[0],
      to: env.dates[env.dates.length - 1],
      objective: "sharpe",
      splitRatio: 0.7,
      initialCash: 200000,
    });
    assert.equal(res.config.combos, 4);
    assert.equal(res.config.valid, 4);
    assert.ok(res.results.length === 4);
    for (const row of res.results) {
      assert.ok(row.is && row.oos, "每组都应有样本内/外结果");
      assert.ok(Number.isFinite(row.is.objective));
      assert.ok(Number.isFinite(row.oos.objective));
      assert.ok(row.is.trades >= 0);
    }
    assert.ok(res.bestByIS && res.bestByOOS);
    assert.ok(res.config.from <= res.config.splitDate && res.config.splitDate <= res.config.to);
    assert.ok(typeof res.diagnostics.isOosCorr === "number" || res.diagnostics.isOosCorr === null);
    assert.ok(res.diagnostics.bestISRankOOS >= 1);
    assert.ok(res.diagnostics.notes.length > 0, "应给出过拟合诊断文字");
    // 参数边际统计
    assert.ok(res.marginal.fast.length === 2);
    assert.ok(res.marginal.slow.length === 2);
    for (const m of res.marginal.fast) {
      assert.ok(Number.isFinite(m.meanIS));
      assert.ok(Number.isFinite(m.meanOOS));
    }
  } finally {
    cleanup(env);
  }
});

test("runOptimization：非法输入给出可读错误", async () => {
  const env = setup();
  try {
    await assert.rejects(
      () => runOptimization(env.db, { symbols: [], strategy: { kind: "ma_cross" }, ranges: { fast: [3] } }),
      /至少需要 1 个标的/
    );
    await assert.rejects(
      () => runOptimization(env.db, { symbols: env.symbols, strategy: { kind: "nope" }, ranges: { fast: [3] } }),
      /未知策略/
    );
    await assert.rejects(
      () => runOptimization(env.db, {
        symbols: env.symbols, strategy: { kind: "ma_cross" }, ranges: { fast: [3] },
        from: env.dates[0], to: env.dates[10],
      }),
      /至少需要 80 个交易日/
    );
  } finally {
    cleanup(env);
  }
});

test("后台任务：startOptimization 能完成并带回结果", async () => {
  const env = setup();
  try {
    const job = startOptimization(env.db, {
      symbols: env.symbols,
      strategy: { kind: "ma_cross", params: {} },
      ranges: { fast: [3, 5] },
      from: env.dates[0],
      to: env.dates[env.dates.length - 1],
      objective: "sharpe",
      splitRatio: 0.7,
    });
    assert.ok(job.id);
    let final = null;
    for (let i = 0; i < 100; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      final = getJob(job.id);
      if (final && final.status !== "running") break;
    }
    assert.ok(final, "任务应存在");
    assert.equal(final.status, "done", final.message);
    assert.ok(final.result);
    assert.equal(final.result.config.combos, 2);
  } finally {
    cleanup(env);
  }
});
