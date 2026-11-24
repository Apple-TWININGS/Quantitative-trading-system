/**
 * 信号生成测试（合成数据，离线）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb, upsertBars, upsertSymbols, addUniverse, closeDb, getMeta } from "../quant/db.mjs";
import { invalidateCalendar } from "../quant/calendar.mjs";
import { POOL_NAME } from "../quant/pool.mjs";
import { generateSignals, listSignals, latestReport } from "../quant/signals.mjs";
import { createAccount, accountDetail } from "../quant/paper.mjs";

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

function bars(dates, { start = 10, drift = 0.001, noise = 0.005, seed = 1 } = {}) {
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
      volume: 100000,
      amount: 3e8,
    };
  });
}

function setup() {
  const dates = weekdays(160);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-sig-"));
  const db = openDb(dir);
  upsertBars(db, "1.000001", "1d", "qfq", bars(dates, { start: 3000, noise: 0.003, seed: 77 }));
  upsertBars(db, "1.000300", "1d", "qfq", bars(dates, { start: 4000, noise: 0.004, seed: 78 }));
  const symbols = [];
  const weak = [];
  for (let i = 0; i < 8; i += 1) {
    const secid = (i % 2 === 0 ? "1.60" : "0.00") + String(2000 + i);
    const drift = i < 4 ? 0.004 : -0.003;
    upsertBars(db, secid, "1d", "qfq", bars(dates, { start: 12 + i, drift, seed: 30 + i }));
    symbols.push(secid);
    if (i >= 4) weak.push(secid);
  }
  upsertSymbols(db, symbols.map((secid, i) => ({
    secid,
    code: secid.split(".")[1],
    market: Number(secid.split(".")[0]),
    name: "标的" + i,
    board: "main",
    industry: i < 4 ? "强势行业" : "弱势行业",
  })));
  addUniverse(db, POOL_NAME, symbols);
  invalidateCalendar();
  return { db, dir, dates, symbols, weak };
}

function cleanup(env) {
  closeDb();
  try { fs.rmSync(env.dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

test("generateSignals：选出强势标的并落库、写晨报", async () => {
  const env = setup();
  const reportsDir = path.join(env.dir, "reports");
  try {
    const res = await generateSignals(env.db, { topN: 3, lookback: 30, reportsDir });
    assert.equal(res.ok, true);
    assert.ok(res.date, "应带交易日");
    assert.ok(res.buys.length > 0, "应选出买入候选");
    assert.ok(res.buys.length <= 3, "买入数不应超过 topN");
    // 强势组（drift 为正）应占据绝大多数
    const strongCodes = env.symbols.slice(0, 4).map((s) => s.split(".")[1]);
    const strongCount = res.buys.filter((b) => strongCodes.includes(b.code)).length;
    assert.ok(strongCount >= Math.min(2, res.buys.length), "强势标的应占多数，实际 " + strongCount);

    const stored = listSignals(env.db, res.date);
    assert.equal(stored.buys.length, res.buys.length);
    assert.equal(stored.date, res.date);

    assert.ok(fs.existsSync(res.reportPath), "晨报文件应存在");
    const content = fs.readFileSync(res.reportPath, "utf8");
    assert.match(content, /多因子信号/);
    assert.match(content, new RegExp(res.date));

    const report = latestReport(env.db);
    assert.ok(report && report.content && report.content.includes(res.date));
  } finally {
    cleanup(env);
  }
});

test("generateSignals：模拟盘持仓跌出候选区时给出退出提醒", async () => {
  const env = setup();
  try {
    // 建一个持有弱势股的模拟盘
    const account = createAccount(env.db, {
      name: "测试账户", initialCash: 100000, symbols: [env.weak[0]],
      strategy: { kind: "buy_hold", params: {} },
    });
    const { replayAccount } = await import("../quant/paper.mjs");
    await replayAccount(env.db, account.id, { from: env.dates[0], to: env.dates[env.dates.length - 1] });
    const detail = accountDetail(env.db, account.id);
    assert.ok(detail.positions.length > 0, "账户应有持仓");

    const res = await generateSignals(env.db, { topN: 2, lookback: 30 });
    assert.equal(res.ok, true);
    const held = detail.positions.map((p) => p.secid);
    const exits = res.exits.map((e) => e.secid);
    assert.ok(exits.some((s) => held.includes(s)), "持仓跌出候选区应出现在退出提醒里");
  } finally {
    cleanup(env);
  }
});

test("generateSignals：池子没行情时安全失败", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-sig-empty-"));
  const db = openDb(dir);
  try {
    const dates = weekdays(30);
    upsertBars(db, "1.000001", "1d", "qfq", bars(dates, { seed: 5 }));
    invalidateCalendar();
    const res = await generateSignals(db, { topN: 3, lookback: 20 });
    assert.equal(res.ok, false);
    assert.match(res.error, /行情/);
  } finally {
    closeDb();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
