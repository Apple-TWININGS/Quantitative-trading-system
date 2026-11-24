/**
 * 回测引擎规则测试（全部用合成数据，不联网）
 *
 * 重点验证 A 股规则：T+1、涨跌停、停牌、费用、权重调仓、现金不为负。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb, upsertBars, upsertSymbols, readBars, closeDb } from "../quant/db.mjs";
import { invalidateCalendar } from "../quant/calendar.mjs";
import { runBacktest } from "../quant/engine.mjs";

/* ---------------- 合成数据工具 ---------------- */

/** 确定性伪随机（LCG），保证每次测试结果一致 */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** 生成 n 个工作日（跳过周末），从 2024-01-02 开始 */
function weekdays(n, start = "2024-01-02") {
  const out = [];
  const d = new Date(start + "T00:00:00");
  while (out.length < n) {
    const day = d.getDay();
    if (day !== 0 && day !== 6) {
      out.push(d.toISOString().slice(0, 10));
    }
    d.setDate(d.getDate() + 1);
  }
  return out;
}

function makeBars(dates, { start = 10, drift = 0.0005, vol = 0.012, seed = 1 } = {}) {
  const rand = rng(seed);
  let close = start;
  const bars = [];
  for (const date of dates) {
    const open = close * (1 + (rand() - 0.5) * 0.004);
    close = close * (1 + drift + (rand() - 0.5) * vol * 2);
    const high = Math.max(open, close) * (1 + rand() * 0.006);
    const low = Math.min(open, close) * (1 - rand() * 0.006);
    bars.push({
      date,
      open: +open.toFixed(2),
      high: +high.toFixed(2),
      low: +low.toFixed(2),
      close: +close.toFixed(2),
      volume: 100000 + Math.floor(rand() * 50000),
      amount: 1000000,
    });
  }
  return bars;
}

function seedDb({ dates, barsBySecid, symbols }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-test-"));
  const db = openDb(dir);
  // 交易日历来自上证指数
  upsertBars(db, "1.000001", "1d", "qfq", makeBars(dates, { start: 3000, drift: 0.0002, vol: 0.006, seed: 7 }));
  upsertBars(db, "1.000300", "1d", "qfq", makeBars(dates, { start: 4000, drift: 0.0003, vol: 0.007, seed: 8 }));
  for (const [secid, bars] of Object.entries(barsBySecid)) {
    upsertBars(db, secid, "1d", "qfq", bars);
  }
  upsertSymbols(db, (symbols || Object.keys(barsBySecid).map((secid) => ({
    secid,
    code: secid.split(".")[1],
    market: Number(secid.split(".")[0]),
    name: "测试" + secid.split(".")[1],
    board: "main",
  }))));
  invalidateCalendar();
  return { db, dir };
}

function cleanup({ db, dir }) {
  closeDb();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

/* ---------------- 用例 ---------------- */

test("回测基本不变量：净值长度、现金非负、买入整手、指标有限", async () => {
  const dates = weekdays(180);
  const a = makeBars(dates, { start: 20, drift: 0.0012, vol: 0.014, seed: 3 });
  const b = makeBars(dates, { start: 50, drift: -0.0004, vol: 0.016, seed: 4 });
  const env = seedDb({ dates, barsBySecid: { "1.600001": a, "0.000002": b } });
  try {
    const res = await runBacktest(env.db, {
      from: dates[0],
      to: dates[dates.length - 1],
      symbols: ["1.600001", "0.000002"],
      strategy: { kind: "ma_cross", params: { fast: 3, slow: 10 } },
      initialCash: 100000,
    });
    assert.equal(res.equity.length, dates.length, "净值曲线应覆盖每个交易日");
    for (const row of res.equity) {
      assert.ok(Number.isFinite(row.equity), "净值必须是有限数");
      assert.ok(row.cash >= -1e-6, "现金不能为负：" + row.cash);
    }
    assert.ok(res.trades.length > 0, "双均线在 180 天里应该产生交易");
    for (const t of res.trades) {
      if (t.side === "buy") {
        assert.equal(t.qty % 100, 0, "买入必须是 100 股整数倍");
        assert.ok(t.fee >= 5, "佣金最低 5 元，实际 " + t.fee);
      } else {
        assert.ok(t.tax > 0, "卖出必须收印花税");
      }
      assert.ok(t.price > 0);
    }
    for (const key of ["totalReturn", "cagr", "maxDrawdown", "sharpe", "volatility"]) {
      const v = res.metrics[key];
      if (v !== undefined) assert.ok(Number.isFinite(v), key + " 必须是有限数");
    }
    assert.ok(Math.abs(res.summary.finalEquity - res.equity[res.equity.length - 1].equity) < 1e-6);
  } finally {
    cleanup(env);
  }
});

test("T+1：同一交易日卖出的数量不能超过日初持仓", async () => {
  const dates = weekdays(120);
  const a = makeBars(dates, { start: 30, drift: 0.002, vol: 0.02, seed: 11 });
  const env = seedDb({ dates, barsBySecid: { "1.600010": a } });
  try {
    const res = await runBacktest(env.db, {
      from: dates[0], to: dates[dates.length - 1], symbols: ["1.600010"],
      strategy: { kind: "ma_cross", params: { fast: 2, slow: 5 } }, initialCash: 50000,
    });
    // 逐日核对持仓变化：日初持仓 = 前一日收盘持仓，当日卖出不得超过它
    const byDate = new Map();
    for (const t of res.trades) {
      if (!byDate.has(t.date)) byDate.set(t.date, { buys: 0, sells: 0 });
      const row = byDate.get(t.date);
      if (t.side === "buy") row.buys += t.qty; else row.sells += t.qty;
    }
    // 用净值曲线的 pos 变化无法直接得到，改为：任何一天的成交量都不应超过当日可用的持股
    // 这里用成交序列构造持仓，若当日有买入又有卖出且卖出量超过日初持仓则视为违规。
    let qty = 0;
    const sorted = [...res.trades].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.id - y.id));
    const dayStart = new Map();
    let curDate = "";
    for (const t of sorted) {
      if (t.date !== curDate) { curDate = t.date; dayStart.set(curDate, qty); }
      if (t.side === "buy") qty += t.qty;
      else {
        assert.ok(t.qty <= dayStart.get(curDate) + 1e-9, t.date + " 卖出了 " + t.qty + " 股，日初只有 " + dayStart.get(curDate));
        qty -= t.qty;
      }
      assert.ok(qty >= -1e-9, "持仓不能为负");
    }
  } finally {
    cleanup(env);
  }
});

test("一字涨停买不进：开盘即涨停的委托被拒绝", async () => {
  const dates = weekdays(40);
  const bars = makeBars(dates, { start: 10, drift: 0.001, vol: 0.005, seed: 21 });
  // buy_hold 在 dates[0] 收盘出信号，dates[1] 开盘执行——把那天做成一字涨停
  const prevClose = bars[0].close;
  const limitUp = Math.round(prevClose * 1.1 * 100) / 100;
  bars[1] = { ...bars[1], open: limitUp, high: limitUp, low: limitUp, close: limitUp };
  const env = seedDb({ dates, barsBySecid: { "1.600020": bars } });
  try {
    const res = await runBacktest(env.db, {
      from: dates[0], to: dates[dates.length - 1], symbols: ["1.600020"],
      strategy: { kind: "buy_hold", params: {} }, initialCash: 100000,
    });
    const firstBuy = res.trades.find((t) => t.side === "buy");
    assert.ok(firstBuy, "应该最终还是买到了");
    assert.notEqual(firstBuy.date, dates[1], "涨停日不能成交");
    // 涨停当日现金应保持初始值
    const row = res.equity.find((r) => r.date === dates[1]);
    assert.ok(row.cash > 99000, "涨停日不应消耗现金，实际 cash=" + row.cash);
  } finally {
    cleanup(env);
  }
});

test("停牌日（无 K 线）不成交也不崩", async () => {
  const dates = weekdays(40);
  const full = makeBars(dates, { start: 15, drift: 0.001, vol: 0.006, seed: 31 });
  const gappy = full.filter((_, i) => i !== 2 && i !== 3); // 第 2、3 天停牌
  const env = seedDb({ dates, barsBySecid: { "1.600030": gappy } });
  try {
    const res = await runBacktest(env.db, {
      from: dates[0], to: dates[dates.length - 1], symbols: ["1.600030"],
      strategy: { kind: "buy_hold", params: {} }, initialCash: 100000,
    });
    assert.equal(res.equity.length, dates.length);
    const tradesOnHalt = res.trades.filter((t) => t.date === dates[2] || t.date === dates[3]);
    assert.equal(tradesOnHalt.length, 0, "停牌日不应有成交");
    assert.ok(res.trades.length > 0, "复牌后应该补上仓位");
  } finally {
    cleanup(env);
  }
});

test("买入持有：期末净值等于持仓市值+现金，且与价格涨幅一致", async () => {
  const dates = weekdays(60);
  const bars = makeBars(dates, { start: 10, drift: 0.002, vol: 0.001, seed: 41 });
  const env = seedDb({ dates, barsBySecid: { "1.600040": bars } });
  try {
    const res = await runBacktest(env.db, {
      from: dates[0], to: dates[dates.length - 1], symbols: ["1.600040"],
      strategy: { kind: "buy_hold", params: {} }, initialCash: 100000, slippage: 0,
    });
    const last = res.equity[res.equity.length - 1];
    assert.ok(Math.abs(last.equity - (last.cash + last.mv)) < 1e-6);
    const firstTrade = res.trades.find((t) => t.side === "buy");
    assert.ok(Math.abs(firstTrade.price - bars[1].open) < 1e-6, "应以信号次日（第 2 个交易日）开盘价成交");
    // 收益率应约等于（最后价 / 买入价 - 1）
    const expected = bars[bars.length - 1].close / firstTrade.price - 1;
    assert.ok(Math.abs(res.summary.totalReturn - expected) < 0.05, "收益率偏离过大");
  } finally {
    cleanup(env);
  }
});

test("止损生效：跌破成本价的持仓被清掉", async () => {
  const dates = weekdays(80);
  // 前 30 天缓涨、之后每天 -2% 的崩盘行情
  let price = 20;
  const bars = dates.map((date, i) => {
    const prev = price;
    price = i < 30 ? price * 1.002 : price * 0.98;
    return {
      date,
      open: +(prev * 1.001).toFixed(2),
      high: +(Math.max(prev, price) * 1.003).toFixed(2),
      low: +(Math.min(prev, price) * 0.997).toFixed(2),
      close: +price.toFixed(2),
      volume: 100000,
      amount: 2000000,
    };
  });
  const env = seedDb({ dates, barsBySecid: { "1.600050": bars } });
  try {
    const res = await runBacktest(env.db, {
      from: dates[0], to: dates[dates.length - 1], symbols: ["1.600050"],
      strategy: { kind: "buy_hold", params: {} }, initialCash: 100000,
      stopLossPct: 0.01,
    });
    const sell = res.trades.find((t) => t.side === "sell");
    assert.ok(sell, "1% 止损在崩盘段应该触发");
    assert.match(sell.reason, /止损|清仓/);
  } finally {
    cleanup(env);
  }
});

test("无效参数与空数据要给出可读错误", async () => {
  const dates = weekdays(10);
  const env = seedDb({ dates, barsBySecid: { "1.600060": makeBars(dates, { seed: 61 }) } });
  try {
    await assert.rejects(
      () => runBacktest(env.db, { from: dates[0], to: dates[5], symbols: [], strategy: { kind: "ma_cross" } }),
      /至少需要 1 个标的/
    );
    await assert.rejects(
      () => runBacktest(env.db, { from: dates[0], to: dates[5], symbols: ["1.600060"], strategy: { kind: "nope" } }),
      /未知策略/
    );
    await assert.rejects(
      () => runBacktest(env.db, {
        from: dates[0], to: dates[5], symbols: ["1.600999"], strategy: { kind: "ma_cross" },
      }),
      /没有任何 K 线/
    );
  } finally {
    cleanup(env);
  }
});
