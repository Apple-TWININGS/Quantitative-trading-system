// 策略归因分析库单元测试。
import test from "node:test";
import assert from "node:assert/strict";
import {
  computeAttribution,
  monthlyAttribution,
  symbolAttribution,
  exposureStats,
  regimeAttribution,
  costAttribution,
  tradeQuality,
} from "../quant/attribution.mjs";

const INITIAL_CASH = 100000;

const SUMMARY_KEYS = [
  "initialCash",
  "finalEquity",
  "totalReturn",
  "realizedPnl",
  "unrealizedPnl",
  "grossProfit",
  "grossLoss",
  "totalFees",
  "totalTax",
  "costRatio",
  "tradingDays",
  "investedDays",
];
const SYMBOL_KEYS = [
  "secid",
  "trades",
  "buyCount",
  "sellCount",
  "buyAmount",
  "sellAmount",
  "realizedPnl",
  "share",
  "winRate",
  "avgHoldDays",
  "firstTrade",
  "lastTrade",
];
const MONTH_KEYS = [
  "month",
  "ret",
  "pnl",
  "startEquity",
  "endEquity",
  "days",
];
const TRADE_KEYS = [
  "count",
  "winRate",
  "profitFactor",
  "avgWin",
  "avgLoss",
  "payoffRatio",
  "bestTrade",
  "worstTrade",
  "maxConsecutiveLoss",
  "avgHoldDays",
];
const COST_KEYS = [
  "commission",
  "tax",
  "total",
  "grossPnl",
  "netPnl",
  "costRatio",
  "avgCostPerTrade",
];
const EXPOSURE_KEYS = [
  "avgWeight",
  "maxWeight",
  "avgPositions",
  "maxPositions",
  "timeInMarket",
];
const REGIME_KEYS = ["days", "ret", "winRate"];

// 手算场景：窗口开始前已建仓（A 1000 股成本 10，B 500 股成本 20，现金 80000），
// 窗口内只有两笔卖出：01-03 卖 A 盈利 1983，01-04 卖 B 亏损 506。
const HAND_EQUITY = [
  { date: "2024-01-02", equity: 100500, cash: 80000, mv: 20500, bench: 4000 },
  { date: "2024-01-03", equity: 101983, cash: 91983, mv: 10000, bench: 4040 },
  { date: "2024-01-04", equity: 101477, cash: 101477, mv: 0, bench: 4020 },
];
const HAND_TRADES = [
  {
    date: "2024-01-03",
    secid: "1.600000",
    side: "sell",
    qty: 1000,
    price: 12,
    amount: 12000,
    fee: 5,
    tax: 12,
    pnl: 1983,
    reason: "止盈",
  },
  {
    date: "2024-01-04",
    secid: "0.000001",
    side: "sell",
    qty: 500,
    price: 19,
    amount: 9500,
    fee: 6,
    tax: 0,
    pnl: -506,
    reason: "止损",
  },
];
const HAND_HOLDINGS = [
  {
    date: "2024-01-02",
    secid: "1.600000",
    qty: 1000,
    price: 10.5,
    value: 10500,
    weight: 10500 / 100500,
  },
  {
    date: "2024-01-02",
    secid: "0.000001",
    qty: 500,
    price: 20,
    value: 10000,
    weight: 10000 / 100500,
  },
  {
    date: "2024-01-03",
    secid: "0.000001",
    qty: 500,
    price: 20,
    value: 10000,
    weight: 10000 / 101983,
  },
];

// 跨月、跨年、单日月份：2023-12 只有 1 天，2024-02 与 2024-04 也是单日月份。
const MONTHLY_EQUITY = [
  { date: "2023-12-29", equity: 100000 },
  { date: "2024-01-02", equity: 101000 },
  { date: "2024-01-31", equity: 102000 },
  { date: "2024-02-01", equity: 103000 },
  { date: "2024-03-01", equity: 104000 },
  { date: "2024-03-04", equity: 105000 },
  { date: "2024-04-01", equity: 106000 },
];

const COST_TRADES = [
  {
    date: "2024-01-02",
    secid: "1.600000",
    side: "buy",
    qty: 100,
    price: 10,
    amount: 1000,
    fee: 5,
    tax: 0,
    pnl: null,
  },
  {
    date: "2024-01-03",
    secid: "1.600000",
    side: "buy",
    qty: 200,
    price: 10,
    amount: 2000,
    fee: 6,
    tax: 0,
    pnl: null,
  },
  {
    date: "2024-01-04",
    secid: "1.600000",
    side: "sell",
    qty: 100,
    price: 11,
    amount: 1100,
    fee: 5,
    tax: 11,
    pnl: 89,
  },
  {
    date: "2024-01-05",
    secid: "0.000001",
    side: "sell",
    qty: 100,
    price: 9,
    amount: 900,
    fee: 5,
    tax: 9,
    pnl: -106,
  },
];

const FIFO_TRADES = [
  {
    date: "2024-01-02",
    secid: "1.600000",
    side: "buy",
    qty: 100,
    price: 10,
    amount: 1000,
    fee: 5,
    tax: 0,
    pnl: null,
  },
  {
    date: "2024-01-10",
    secid: "1.600000",
    side: "sell",
    qty: 100,
    price: 12,
    amount: 1200,
    fee: 5,
    tax: 12,
    pnl: 195,
  },
];

const MULTI_LOT_FIFO = [
  {
    date: "2024-01-02",
    secid: "1.600000",
    side: "buy",
    qty: 100,
    price: 10,
    amount: 1000,
    fee: 0,
    tax: 0,
    pnl: null,
  },
  {
    date: "2024-01-06",
    secid: "1.600000",
    side: "buy",
    qty: 100,
    price: 10,
    amount: 1000,
    fee: 0,
    tax: 0,
    pnl: null,
  },
  {
    date: "2024-01-10",
    secid: "1.600000",
    side: "sell",
    qty: 150,
    price: 11,
    amount: 1650,
    fee: 0,
    tax: 0,
    pnl: 100,
  },
  {
    date: "2024-01-12",
    secid: "1.600000",
    side: "sell",
    qty: 50,
    price: 11,
    amount: 550,
    fee: 0,
    tax: 0,
    pnl: 50,
  },
];

// 有持仓/空仓交替：1/2 两只、1/3 空仓、1/4 一只、1/5 空仓、1/8 一只。
// 空仓日用 qty/value/weight 全 0 的快照行表示，给敞口统计提供交易日。
const EXPOSURE_HOLDINGS = [
  { date: "2024-01-02", secid: "1.600000", qty: 100, price: 10, value: 1000, weight: 0.1 },
  { date: "2024-01-02", secid: "0.000001", qty: 100, price: 10, value: 1000, weight: 0.2 },
  { date: "2024-01-03", secid: "", qty: 0, price: 0, value: 0, weight: 0 },
  { date: "2024-01-04", secid: "1.600000", qty: 100, price: 10, value: 1000, weight: 0.3 },
  { date: "2024-01-05", secid: "", qty: 0, price: 0, value: 0, weight: 0 },
  { date: "2024-01-08", secid: "1.600000", qty: 50, price: 10, value: 500, weight: 0.25 },
];
const EXPOSURE_EQUITY = [
  { date: "2024-01-02", equity: 10000 },
  { date: "2024-01-03", equity: 10000 },
  { date: "2024-01-04", equity: 10000 },
  { date: "2024-01-05", equity: 10000 },
  { date: "2024-01-08", equity: 10000 },
];

const REGIME_EQUITY = [
  { date: "2024-01-02", equity: 100000, bench: 4000 },
  { date: "2024-01-03", equity: 101000, bench: 4080 },
  { date: "2024-01-04", equity: 102000, bench: 4040 },
  { date: "2024-01-05", equity: 102000, bench: 4040 },
  { date: "2024-01-08", equity: 101000, bench: 4100 },
  { date: "2024-01-09", equity: 103000, bench: 4100 },
];

function closeTo(actual, expected, tolerance = 1e-9) {
  assert.equal(typeof actual, "number");
  assert.ok(Number.isFinite(actual), `期望有限数，实际为 ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `期望 ${expected}，实际 ${actual}`,
  );
}

function assertFiniteNumbers(value, path = "root") {
  if (typeof value === "number") {
    assert.ok(Number.isFinite(value), `${path} 应为有限数，实际为 ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertFiniteNumbers(item, `${path}[${index}]`),
    );
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      assertFiniteNumbers(item, `${path}.${key}`);
    }
  }
}

function assertAllNumbersZero(value, path = "root") {
  if (typeof value === "number") {
    assert.equal(value, 0, `${path} 应为 0，实际为 ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertAllNumbersZero(item, `${path}[${index}]`),
    );
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      assertAllNumbersZero(item, `${path}.${key}`);
    }
  }
}

test("computeAttribution：3 天净值与一盈一亏两笔卖出的手算结果", () => {
  const result = computeAttribution({
    equity: HAND_EQUITY,
    trades: HAND_TRADES,
    holdings: HAND_HOLDINGS,
    initialCash: INITIAL_CASH,
  });

  assert.deepEqual(Object.keys(result).sort(), [
    "byMonth",
    "byRegime",
    "bySymbol",
    "byTrade",
    "cost",
    "exposure",
    "notes",
    "summary",
  ]);
  assert.deepEqual(Object.keys(result.summary).sort(), SUMMARY_KEYS.slice().sort());
  assert.deepEqual(Object.keys(result.byTrade).sort(), TRADE_KEYS.slice().sort());
  assert.deepEqual(Object.keys(result.cost).sort(), COST_KEYS.slice().sort());
  assert.deepEqual(
    Object.keys(result.exposure).sort(),
    EXPOSURE_KEYS.slice().sort(),
  );

  // 初始资金 100000，期末权益 101477，已实现 1983 - 506 = 1477。
  assert.equal(result.summary.initialCash, INITIAL_CASH);
  assert.equal(result.summary.finalEquity, 101477);
  closeTo(result.summary.totalReturn, 101477 / INITIAL_CASH - 1);
  assert.equal(result.summary.realizedPnl, 1477);
  assert.equal(result.summary.unrealizedPnl, 0);
  assert.equal(result.summary.grossProfit, 1983);
  assert.equal(result.summary.grossLoss, -506);
  assert.equal(result.summary.totalFees, 11);
  assert.equal(result.summary.totalTax, 12);
  closeTo(result.summary.costRatio, 23 / INITIAL_CASH);
  assert.equal(result.summary.tradingDays, 3);
  assert.equal(result.summary.investedDays, 2);

  // 交易质量：2 笔卖出，1 盈 1 亏。
  assert.equal(result.byTrade.count, 2);
  closeTo(result.byTrade.winRate, 0.5);
  closeTo(result.byTrade.profitFactor, 1983 / 506);
  assert.equal(result.byTrade.avgWin, 1983);
  assert.equal(result.byTrade.avgLoss, -506);
  closeTo(result.byTrade.payoffRatio, 1983 / 506);
  assert.deepEqual(result.byTrade.bestTrade, {
    date: "2024-01-03",
    secid: "1.600000",
    pnl: 1983,
  });
  assert.deepEqual(result.byTrade.worstTrade, {
    date: "2024-01-04",
    secid: "0.000001",
    pnl: -506,
  });
  assert.equal(result.byTrade.maxConsecutiveLoss, 1);
  assert.equal(result.byTrade.avgHoldDays, 0); // 窗口内没有买入，无法 FIFO 配对

  // 成本：手续费 5 + 6 = 11，印花税 12 + 0 = 12。
  assert.equal(result.cost.commission, 11);
  assert.equal(result.cost.tax, 12);
  assert.equal(result.cost.total, 23);
  assert.equal(result.cost.grossPnl, 1500);
  assert.equal(result.cost.netPnl, 1477);
  closeTo(result.cost.costRatio, 23 / INITIAL_CASH);
  assert.equal(result.cost.avgCostPerTrade, 11.5);

  // 敞口：净值 3 个交易日全部作为分母（1/4 已空仓）。
  closeTo(result.exposure.avgWeight, 20500 / 100500 / 3 + 10000 / 101983 / 3);
  closeTo(result.exposure.maxWeight, 20500 / 100500);
  closeTo(result.exposure.avgPositions, 1);
  assert.equal(result.exposure.maxPositions, 2);
  closeTo(result.exposure.timeInMarket, 2 / 3);

  // 与独立函数结果保持一致。
  assert.deepEqual(result.byMonth, monthlyAttribution(HAND_EQUITY));
  assert.deepEqual(result.bySymbol, symbolAttribution(HAND_TRADES));
  assert.deepEqual(result.byTrade, tradeQuality(HAND_TRADES));
  assert.deepEqual(result.byRegime, regimeAttribution(HAND_EQUITY));

  // notes 提醒：倒推未实现盈亏、FIFO 无法配对、share 口径、敞口分母。
  assert.ok(result.notes.some((note) => note.includes("未实现盈亏由期末权益倒推")));
  assert.ok(result.notes.some((note) => note.includes("FIFO")));
  assert.ok(result.notes.some((note) => note.includes("share")));
  assert.ok(result.notes.some((note) => note.includes("敞口均值")));
});

test("monthlyAttribution：跨月、跨年、单日月份与 days 合计", () => {
  const months = monthlyAttribution(MONTHLY_EQUITY);
  assert.equal(months.length, 5);
  assert.deepEqual(
    months.map((item) => item.month),
    ["2023-12", "2024-01", "2024-02", "2024-03", "2024-04"],
  );
  months.forEach((item) => {
    assert.deepEqual(Object.keys(item).sort(), MONTH_KEYS.slice().sort());
  });
  // days 合计等于净值行数，一个月都不丢。
  assert.equal(
    months.reduce((sum, item) => sum + item.days, 0),
    MONTHLY_EQUITY.length,
  );

  // 首月没有上一交易日，起点用当月第一天，ret = 0。
  assert.deepEqual(months[0], {
    month: "2023-12",
    ret: 0,
    pnl: 0,
    startEquity: 100000,
    endEquity: 100000,
    days: 1,
  });

  // 跨年：2024-01 的起点是 2023-12-29 的权益 100000。
  assert.equal(months[1].month, "2024-01");
  assert.equal(months[1].startEquity, 100000);
  assert.equal(months[1].endEquity, 102000);
  closeTo(months[1].ret, 0.02);
  assert.equal(months[1].pnl, 2000);
  assert.equal(months[1].days, 2);

  // 单日月份：起点仍取上一交易日。
  assert.equal(months[2].month, "2024-02");
  assert.equal(months[2].startEquity, 102000);
  assert.equal(months[2].endEquity, 103000);
  closeTo(months[2].ret, 103000 / 102000 - 1);
  assert.equal(months[2].pnl, 1000);
  assert.equal(months[2].days, 1);

  assert.equal(months[3].month, "2024-03");
  assert.equal(months[3].startEquity, 103000);
  assert.equal(months[3].endEquity, 105000);
  closeTo(months[3].ret, 105000 / 103000 - 1);
  assert.equal(months[3].pnl, 2000);
  assert.equal(months[3].days, 2);

  assert.equal(months[4].month, "2024-04");
  assert.equal(months[4].startEquity, 105000);
  assert.equal(months[4].endEquity, 106000);
  closeTo(months[4].ret, 106000 / 105000 - 1);
  assert.equal(months[4].pnl, 1000);
  assert.equal(months[4].days, 1);

  const result = computeAttribution({ equity: MONTHLY_EQUITY });
  assert.deepEqual(result.byMonth, months);
});

test("monthlyAttribution：首月无上一交易日时按当月第一天起算", () => {
  const months = monthlyAttribution([
    { date: "2024-01-02", equity: 100000 },
    { date: "2024-01-31", equity: 110000 },
  ]);
  assert.equal(months.length, 1);
  assert.equal(months[0].startEquity, 100000);
  assert.equal(months[0].endEquity, 110000);
  closeTo(months[0].ret, 0.1);
  assert.equal(months[0].pnl, 10000);
  assert.equal(months[0].days, 2);
  assert.deepEqual(monthlyAttribution([]), []);
});

test("symbolAttribution：两只标的有盈有亏的拆分与 share 归一", () => {
  const symbols = symbolAttribution(HAND_TRADES);
  assert.equal(symbols.length, 2);
  symbols.forEach((item) => {
    assert.deepEqual(Object.keys(item).sort(), SYMBOL_KEYS.slice().sort());
  });

  // 按 realizedPnl 从大到小排序。
  const [winSymbol, lossSymbol] = symbols;
  assert.equal(winSymbol.secid, "1.600000");
  assert.equal(winSymbol.trades, 1);
  assert.equal(winSymbol.buyCount, 0);
  assert.equal(winSymbol.sellCount, 1);
  assert.equal(winSymbol.buyAmount, 0);
  assert.equal(winSymbol.sellAmount, 12000);
  assert.equal(winSymbol.realizedPnl, 1983);
  closeTo(winSymbol.winRate, 1);
  assert.equal(winSymbol.avgHoldDays, 0); // 没有买入，FIFO 无法配对
  assert.equal(winSymbol.firstTrade, "2024-01-03");
  assert.equal(winSymbol.lastTrade, "2024-01-03");

  assert.equal(lossSymbol.secid, "0.000001");
  assert.equal(lossSymbol.realizedPnl, -506);
  closeTo(lossSymbol.winRate, 0);
  assert.equal(lossSymbol.firstTrade, "2024-01-04");

  // share = realizedPnl / Σ|realizedPnl|：绝对值合计为 1，符号与盈亏一致。
  const grossAbs = 1983 + 506;
  closeTo(winSymbol.share, 1983 / grossAbs);
  closeTo(lossSymbol.share, -506 / grossAbs);
  closeTo(Math.abs(winSymbol.share) + Math.abs(lossSymbol.share), 1);
  // 口径公式不变形时，有盈有亏的 share 直接求和 = 净额 / 绝对额合计（< 1）。
  closeTo(winSymbol.share + lossSymbol.share, 1477 / grossAbs);

  // 全为盈利时 share 直接求和为 1。
  const allGain = symbolAttribution([
    { date: "2024-01-03", secid: "A", side: "sell", qty: 1, price: 10, amount: 10, fee: 0, tax: 0, pnl: 300 },
    { date: "2024-01-04", secid: "B", side: "sell", qty: 1, price: 10, amount: 10, fee: 0, tax: 0, pnl: 100 },
  ]);
  closeTo(allGain[0].share, 0.75);
  closeTo(allGain[1].share, 0.25);
  closeTo(allGain[0].share + allGain[1].share, 1);

  // 盈亏全为 0 时 share 记 0。
  const zeroPnl = symbolAttribution([
    { date: "2024-01-03", secid: "A", side: "sell", qty: 1, price: 10, amount: 10, fee: 0, tax: 0, pnl: 0 },
    { date: "2024-01-04", secid: "B", side: "sell", qty: 1, price: 10, amount: 10, fee: 0, tax: 0, pnl: 0 },
  ]);
  assert.equal(zeroPnl[0].share, 0);
  assert.equal(zeroPnl[1].share, 0);

  // 买卖金额与 FIFO 持股天数：01-02 买入 100 股，01-04 卖出 100 股，持股 2 天。
  const costSymbols = symbolAttribution(COST_TRADES);
  const a = costSymbols.find((item) => item.secid === "1.600000");
  assert.equal(a.trades, 3);
  assert.equal(a.buyCount, 2);
  assert.equal(a.sellCount, 1);
  assert.equal(a.buyAmount, 3000);
  assert.equal(a.sellAmount, 1100);
  assert.equal(a.realizedPnl, 89);
  closeTo(a.winRate, 1);
  closeTo(a.avgHoldDays, 2);
  assert.equal(a.firstTrade, "2024-01-02");
  assert.equal(a.lastTrade, "2024-01-04");
});

test("FIFO 持股天数：1 月 2 日买入、1 月 10 日卖出得到 8 个自然日", () => {
  const quality = tradeQuality(FIFO_TRADES);
  assert.equal(quality.count, 1);
  assert.equal(quality.avgHoldDays, 8);
  // bestTrade 记录的是卖出笔的日期，不是买入日期。
  assert.equal(quality.bestTrade.date, "2024-01-10");
  assert.equal(quality.bestTrade.secid, "1.600000");
  assert.equal(quality.bestTrade.pnl, 195);

  const symbols = symbolAttribution(FIFO_TRADES);
  assert.equal(symbols.length, 1);
  assert.equal(symbols[0].avgHoldDays, 8);
  assert.equal(symbols[0].firstTrade, "2024-01-02");
  assert.equal(symbols[0].lastTrade, "2024-01-10");

  // 多批次 FIFO：150 股 = 100 股持 8 天 + 50 股持 4 天；剩余 50 股再持 6 天。
  const multiLot = tradeQuality(MULTI_LOT_FIFO);
  closeTo(multiLot.avgHoldDays, ((100 * 8 + 50 * 4) / 150 + 6) / 2);
  assert.equal(multiLot.count, 2);
});

test("tradeQuality：连续亏损与无亏损时的 profitFactor 口径", () => {
  const sequence = [
    { date: "2024-01-02", secid: "A", side: "sell", qty: 1, price: 10, amount: 10, fee: 0, tax: 0, pnl: -100 },
    { date: "2024-01-03", secid: "A", side: "sell", qty: 1, price: 10, amount: 10, fee: 0, tax: 0, pnl: -50 },
    { date: "2024-01-04", secid: "A", side: "sell", qty: 1, price: 10, amount: 10, fee: 0, tax: 0, pnl: 200 },
    { date: "2024-01-05", secid: "A", side: "sell", qty: 1, price: 10, amount: 10, fee: 0, tax: 0, pnl: -10 },
    { date: "2024-01-08", secid: "A", side: "sell", qty: 1, price: 10, amount: 10, fee: 0, tax: 0, pnl: -20 },
    { date: "2024-01-09", secid: "A", side: "sell", qty: 1, price: 10, amount: 10, fee: 0, tax: 0, pnl: -30 },
  ];
  assert.equal(tradeQuality(sequence).maxConsecutiveLoss, 3);

  // 无亏损卖出：profitFactor 与 payoffRatio 按口径返回 0，并在 notes 说明。
  const noLossTrades = [
    { date: "2024-01-03", secid: "A", side: "sell", qty: 100, price: 12, amount: 1200, fee: 5, tax: 12, pnl: 183 },
    { date: "2024-01-04", secid: "B", side: "sell", qty: 100, price: 22, amount: 2200, fee: 5, tax: 22, pnl: 173 },
  ];
  const quality = tradeQuality(noLossTrades);
  assert.equal(quality.count, 2);
  closeTo(quality.winRate, 1);
  assert.equal(quality.profitFactor, 0);
  assert.equal(quality.payoffRatio, 0);
  assert.equal(quality.avgWin, 178);
  assert.equal(quality.avgLoss, 0);

  const result = computeAttribution({
    equity: [{ date: "2024-01-03", equity: 100000 }],
    trades: noLossTrades,
    initialCash: INITIAL_CASH,
  });
  assert.equal(result.byTrade.profitFactor, 0);
  assert.ok(result.notes.some((note) => note.includes("profitFactor")));
});

test("costAttribution：多笔买卖的 fee/tax 汇总与 costRatio", () => {
  const cost = costAttribution(COST_TRADES, [{ date: "2024-01-02", equity: 50000 }], 50000);
  assert.deepEqual(Object.keys(cost).sort(), COST_KEYS.slice().sort());
  assert.equal(cost.commission, 21); // 5 + 6 + 5 + 5
  assert.equal(cost.tax, 20); // 0 + 0 + 11 + 9
  assert.equal(cost.total, 41);
  assert.equal(cost.netPnl, -17); // 89 - 106
  assert.equal(cost.grossPnl, 24); // -17 + 41
  closeTo(cost.costRatio, 41 / 50000);
  closeTo(cost.avgCostPerTrade, 41 / 4);

  // initialCash 缺失或非正时回退到首个交易日权益。
  const fallback = costAttribution(COST_TRADES, [{ date: "2024-01-02", equity: 50000 }], 0);
  closeTo(fallback.costRatio, 41 / 50000);
  const missing = costAttribution(COST_TRADES, [{ date: "2024-01-02", equity: 50000 }]);
  closeTo(missing.costRatio, 41 / 50000);

  // 没有成交时全部为 0，不出现 NaN。
  const emptyCost = costAttribution([], [], INITIAL_CASH);
  assert.deepEqual(emptyCost, {
    commission: 0,
    tax: 0,
    total: 0,
    grossPnl: 0,
    netPnl: 0,
    costRatio: 0,
    avgCostPerTrade: 0,
  });
});

test("exposureStats：有持仓与空仓交替时的 timeInMarket 与 avgWeight", () => {
  const exposure = exposureStats(EXPOSURE_HOLDINGS);
  assert.deepEqual(Object.keys(exposure).sort(), EXPOSURE_KEYS.slice().sort());
  // 权重：0.1 + 0.2 = 0.3，空仓日 0，0.3，空仓日 0，0.25。
  closeTo(exposure.avgWeight, (0.3 + 0 + 0.3 + 0 + 0.25) / 5);
  closeTo(exposure.maxWeight, 0.3);
  closeTo(exposure.avgPositions, (2 + 0 + 1 + 0 + 1) / 5);
  assert.equal(exposure.maxPositions, 2);
  closeTo(exposure.timeInMarket, 3 / 5);

  // 与 computeAttribution 在相同交易日集合下完全一致。
  const result = computeAttribution({
    equity: EXPOSURE_EQUITY,
    holdings: EXPOSURE_HOLDINGS,
    initialCash: 10000,
  });
  assert.deepEqual(result.exposure, exposure);
  assert.equal(result.summary.investedDays, 3);
  assert.equal(result.summary.tradingDays, 5);

  // 空快照：全部为 0。
  const empty = exposureStats([]);
  assert.deepEqual(empty, {
    avgWeight: 0,
    maxWeight: 0,
    avgPositions: 0,
    maxPositions: 0,
    timeInMarket: 0,
  });
});

test("regimeAttribution：bench 有涨有跌，三类天数之和等于总天数", () => {
  const regime = regimeAttribution(REGIME_EQUITY);
  assert.deepEqual(Object.keys(regime).sort(), ["down", "flat", "up"]);
  for (const key of ["up", "down", "flat"]) {
    assert.deepEqual(Object.keys(regime[key]).sort(), REGIME_KEYS.slice().sort());
  }
  assert.equal(regime.up.days, 2); // 01-03、01-08 基准上涨
  assert.equal(regime.down.days, 1); // 01-04 基准下跌
  assert.equal(regime.flat.days, 3); // 01-02 首日、01-05 持平、01-09 持平
  assert.equal(
    regime.up.days + regime.down.days + regime.flat.days,
    REGIME_EQUITY.length,
  );

  // up：01-03 收益 +1%，01-08 收益 101000/102000 - 1，复利累计。
  closeTo(regime.up.ret, 1.01 * (101000 / 102000) - 1);
  closeTo(regime.up.winRate, 0.5); // 一盈一亏
  // down：只有 01-04，收益 102000/101000 - 1。
  closeTo(regime.down.ret, 102000 / 101000 - 1);
  closeTo(regime.down.winRate, 1);
  // flat：首日无前值不计收益，剩 01-05 收益 0、01-09 收益 +，复利后为 103000/101000 - 1。
  closeTo(regime.flat.ret, 103000 / 101000 - 1);
  closeTo(regime.flat.winRate, 0.5);

  assert.deepEqual(
    computeAttribution({ equity: REGIME_EQUITY, initialCash: INITIAL_CASH }).byRegime,
    regime,
  );
});

test("regimeAttribution：整段没有 bench 时全部归入 flat 并写入 notes", () => {
  const noBench = REGIME_EQUITY.map(({ date, equity }) => ({ date, equity, bench: null }));
  const regime = regimeAttribution(noBench);
  assert.equal(regime.up.days, 0);
  assert.equal(regime.down.days, 0);
  assert.equal(regime.flat.days, noBench.length);
  // 全部有效日收益复利：103000 / 100000 - 1。
  closeTo(regime.flat.ret, 0.03);
  closeTo(regime.flat.winRate, 3 / 5);

  const result = computeAttribution({ equity: noBench, initialCash: INITIAL_CASH });
  assert.ok(result.notes.some((note) => note.includes("bench")));
  assert.equal(result.byRegime.flat.days, noBench.length);
});

test("空输入：结构完整、数值全 0、bestTrade/worstTrade 为 null", () => {
  const empty = computeAttribution({});
  assert.deepEqual(Object.keys(empty).sort(), [
    "byMonth",
    "byRegime",
    "bySymbol",
    "byTrade",
    "cost",
    "exposure",
    "notes",
    "summary",
  ]);
  assert.deepEqual(empty.bySymbol, []);
  assert.deepEqual(empty.byMonth, []);
  assert.equal(empty.byTrade.bestTrade, null);
  assert.equal(empty.byTrade.worstTrade, null);
  assert.equal(empty.byTrade.count, 0);
  assert.deepEqual(empty.byRegime, {
    up: { days: 0, ret: 0, winRate: 0 },
    down: { days: 0, ret: 0, winRate: 0 },
    flat: { days: 0, ret: 0, winRate: 0 },
  });
  assert.ok(empty.notes.length > 0);
  assertAllNumbersZero(empty);

  // 显式给了初始资金时照样回显，其余指标仍为 0。
  const withCash = computeAttribution({
    equity: [],
    trades: [],
    holdings: [],
    initialCash: INITIAL_CASH,
  });
  assert.equal(withCash.summary.initialCash, INITIAL_CASH);
  assert.equal(withCash.summary.finalEquity, 0);
  assert.equal(withCash.summary.totalReturn, 0);
  assert.equal(withCash.summary.realizedPnl, 0);
  assert.equal(withCash.summary.costRatio, 0);
  assert.equal(withCash.summary.tradingDays, 0);
  assert.equal(withCash.summary.investedDays, 0);
  assert.equal(withCash.byTrade.bestTrade, null);
  assertFiniteNumbers(withCash);
});

test("全零净值：不抛错，收益率与月度收益按 0/负数兜底", () => {
  const zeroEquity = [
    { date: "2024-01-02", equity: 0, cash: 0, mv: 0, bench: null },
    { date: "2024-01-03", equity: 0, cash: 0, mv: 0, bench: null },
  ];
  const result = computeAttribution({
    equity: zeroEquity,
    trades: [],
    holdings: [],
    initialCash: INITIAL_CASH,
  });
  assert.equal(result.summary.tradingDays, 2);
  assert.equal(result.summary.finalEquity, 0);
  closeTo(result.summary.totalReturn, -1);
  closeTo(result.summary.unrealizedPnl, -INITIAL_CASH);
  assert.equal(result.byMonth.length, 1);
  assert.equal(result.byMonth[0].startEquity, 0);
  assert.equal(result.byMonth[0].ret, 0); // 起点权益为 0，收益率按 0
  assert.equal(result.byMonth[0].pnl, 0);
  assert.equal(result.byRegime.flat.days, 2);
  assertFiniteNumbers(result);
});

test("所有导出函数的返回值中数值字段都是有限数", () => {
  const dirtyInput = {
    equity: [
      { date: "2024-01-02", equity: 100000, cash: 100000, mv: 0, bench: null },
      { date: "2024-01-03", equity: NaN, cash: 1, mv: 1, bench: 4000 },
      { date: "2024-01-04", equity: 99000, cash: 99000, mv: 0, bench: Infinity },
      { date: "2024-1-5", equity: 98000 },
    ],
    trades: [
      { date: "2024-01-03", secid: "A", side: "sell", qty: 100, price: 10, amount: Infinity, fee: Infinity, tax: NaN, pnl: undefined, reason: "" },
      { date: "2024-01-04", secid: "B", side: "sell", qty: 100, price: 10, amount: -100, fee: 5, tax: 0, pnl: -50, reason: "" },
    ],
    holdings: [
      { date: "2024-01-02", secid: "A", qty: 100, price: 10, value: 1000, weight: Infinity },
      { date: "2024-01-04", secid: "A", qty: NaN, price: 10, value: 0, weight: 0 },
    ],
    initialCash: INITIAL_CASH,
  };

  const builds = [
    () => computeAttribution(dirtyInput),
    () => computeAttribution({ equity: HAND_EQUITY, trades: HAND_TRADES, holdings: HAND_HOLDINGS, initialCash: INITIAL_CASH }),
    () => computeAttribution({}),
    () => monthlyAttribution(HAND_EQUITY),
    () => monthlyAttribution(dirtyInput.equity),
    () => symbolAttribution(HAND_TRADES),
    () => symbolAttribution(dirtyInput.trades),
    () => exposureStats(HAND_HOLDINGS),
    () => exposureStats(dirtyInput.holdings),
    () => regimeAttribution(REGIME_EQUITY),
    () => regimeAttribution(dirtyInput.equity),
    () => costAttribution(HAND_TRADES, HAND_EQUITY, INITIAL_CASH),
    () => costAttribution(dirtyInput.trades, dirtyInput.equity, 0),
    () => tradeQuality(HAND_TRADES),
    () => tradeQuality(dirtyInput.trades),
  ];
  for (const build of builds) {
    assertFiniteNumbers(build());
  }

  // NaN、Infinity 和非法日期都被过滤，剩下的净值日有 2 天。
  const dirty = computeAttribution(dirtyInput);
  assert.equal(dirty.summary.tradingDays, 2);
  assert.equal(dirty.summary.totalFees, 5); // Infinity 手续费按缺失处理
  closeTo(dirty.summary.realizedPnl, -50);
});

test("空参数与缺失字段：所有函数都不抛错", () => {
  assert.doesNotThrow(() => computeAttribution());
  assert.doesNotThrow(() => computeAttribution(null));
  assert.doesNotThrow(() => computeAttribution({}));
  assert.doesNotThrow(() => monthlyAttribution());
  assert.doesNotThrow(() => symbolAttribution());
  assert.doesNotThrow(() => exposureStats());
  assert.doesNotThrow(() => regimeAttribution());
  assert.doesNotThrow(() => costAttribution());
  assert.doesNotThrow(() => tradeQuality());

  assert.deepEqual(monthlyAttribution(), []);
  assert.deepEqual(symbolAttribution(), []);
  assert.deepEqual(exposureStats(), {
    avgWeight: 0,
    maxWeight: 0,
    avgPositions: 0,
    maxPositions: 0,
    timeInMarket: 0,
  });
  assert.deepEqual(regimeAttribution(), {
    up: { days: 0, ret: 0, winRate: 0 },
    down: { days: 0, ret: 0, winRate: 0 },
    flat: { days: 0, ret: 0, winRate: 0 },
  });
  const quality = tradeQuality();
  assert.equal(quality.count, 0);
  assert.equal(quality.bestTrade, null);
  assert.equal(quality.worstTrade, null);
  assertAllNumbersZero(quality);
  assertAllNumbersZero(costAttribution());
});
