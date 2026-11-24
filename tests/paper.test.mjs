/**
 * 模拟盘回归测试（合成数据，不联网）
 *
 * 覆盖一个曾经真实发生过的 bug：getAccount() 返回的是 camelCase 的 initialCash，
 * 而 replay 里读了 account.initial_cash（undefined），导致初始资金静默退回 10 万。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb, upsertBars, upsertSymbols, closeDb } from "../quant/db.mjs";
import { invalidateCalendar } from "../quant/calendar.mjs";
import { createAccount, replayAccount, accountDetail, listAccounts, tickAccount } from "../quant/paper.mjs";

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

function makeBars(dates, { start = 10, drift = 0.001, vol = 0.01, seed = 1 } = {}) {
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
      volume: 200000,
      amount: 2000000,
    };
  });
}

function setup() {
  const dates = weekdays(140);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-paper-"));
  const db = openDb(dir);
  upsertBars(db, "1.000001", "1d", "qfq", makeBars(dates, { start: 3000, vol: 0.004, seed: 5 }));
  upsertBars(db, "1.000300", "1d", "qfq", makeBars(dates, { start: 4000, vol: 0.005, seed: 6 }));
  upsertBars(db, "1.600001", "1d", "qfq", makeBars(dates, { start: 20, drift: 0.002, vol: 0.012, seed: 7 }));
  upsertSymbols(db, [{ secid: "1.600001", code: "600001", market: 1, name: "测试一", board: "main" }]);
  invalidateCalendar();
  return { db, dir, dates };
}

function cleanup(env) {
  closeDb();
  try { fs.rmSync(env.dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

test("模拟盘回放：初始资金必须原样生效（防 initialCash/initial_cash 字段错位回归）", async () => {
  const env = setup();
  try {
    const account = createAccount(env.db, {
      name: "回放测试",
      initialCash: 200000,
      symbols: ["1.600001"],
      strategy: { kind: "buy_hold", params: {} },
    });
    assert.equal(account.initialCash, 200000);

    const res = await replayAccount(env.db, account.id, { from: env.dates[0], to: env.dates[env.dates.length - 1] });
    const detail = res.account;

    assert.equal(detail.initialCash, 200000, "账户初始资金不能丢");
    assert.ok(detail.nav.length > 100, "应该有完整的净值序列");
    assert.equal(detail.nav[0].nav, 200000, "第一天净值必须等于初始资金，实际 " + detail.nav[0].nav);
    assert.ok(Number.isFinite(detail.totalReturn), "totalReturn 不能是 NaN");
    assert.ok(detail.orders.length > 0, "回放也要写委托流水，否则前端看不到交易");
    assert.equal(detail.orders.length, detail.trades.length, "委托与成交条数应一致");
    assert.ok(Math.abs(detail.equity - detail.nav[detail.nav.length - 1].nav) < 1e-6);

    const last = detail.nav[detail.nav.length - 1];
    assert.ok(Math.abs(detail.cash - last.cash) < 1e-6);
    assert.ok(Math.abs(detail.mv - last.mv) < 1e-6);
  } finally {
    cleanup(env);
  }
});

test("模拟盘列表返回的字段与详情一致（避免前端拿到 undefined）", async () => {
  const env = setup();
  try {
    createAccount(env.db, {
      name: "列表测试", initialCash: 150000,
      symbols: ["1.600001"], strategy: { kind: "ma_cross", params: { fast: 3, slow: 8 } },
    });
    const list = listAccounts(env.db);
    assert.equal(list.length, 1);
    const a = list[0];
    assert.equal(a.initialCash, 150000);
    assert.ok(Array.isArray(a.config.symbols));
    assert.equal(typeof a.strategy.kind, "string");
    const detail = accountDetail(env.db, a.id);
    assert.equal(detail.initialCash, 150000);
    assert.ok(Number.isFinite(detail.totalReturn));
  } finally {
    cleanup(env);
  }
});

test("非交易时段 tick 只更新市值，不产生委托", async () => {
  const env = setup();
  try {
    const account = createAccount(env.db, {
      name: "tick 测试", initialCash: 100000,
      symbols: ["1.600001"], strategy: { kind: "buy_hold", params: {} },
    });
    // 2024-01-02 是周二，但构造一个凌晨时间，必然是非交易时段
    const midnight = new Date("2024-01-02T02:30:00");
    const res = await tickAccount(env.db, account.id, { now: midnight });
    assert.equal(res.skipped, true);
    assert.match(String(res.reason), /非交易时段/);
    const detail = accountDetail(env.db, account.id);
    assert.equal(detail.orders.length, 0, "非交易时段不能下单");
    assert.equal(detail.equity, 100000);
  } finally {
    cleanup(env);
  }
});
