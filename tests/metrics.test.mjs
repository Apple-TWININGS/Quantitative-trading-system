// 回测绩效指标库单元测试。
import test from "node:test";
import assert from "node:assert/strict";
import {
  annualReturn,
  annualVolatility,
  computeMetrics,
  dailyReturns,
  drawdownSeries,
  maxDrawdown,
  monthlyReturns,
  sharpeRatio,
  sortinoRatio,
} from "../quant/metrics.mjs";

const EPSILON = 1e-9;
const DAY_MS = 24 * 60 * 60 * 1000;

const EXPECTED_KEYS = [
  "totalReturn",
  "cagr",
  "annualVol",
  "sharpe",
  "sortino",
  "calmar",
  "maxDrawdown",
  "maxDrawdownPeak",
  "maxDrawdownTrough",
  "maxDrawdownDays",
  "recoverDate",
  "winRate",
  "profitFactor",
  "avgWin",
  "avgLoss",
  "payoffRatio",
  "tradeCount",
  "totalFees",
  "totalTurnover",
  "days",
  "bestDay",
  "worstDay",
  "benchmarkReturn",
  "excessReturn",
  "alpha",
  "beta",
  "monthly",
];
const DATE_KEYS = [
  "maxDrawdownPeak",
  "maxDrawdownTrough",
  "recoverDate",
];
const NUMERIC_KEYS = EXPECTED_KEYS.filter(
  (key) => key !== "monthly" && !DATE_KEYS.includes(key),
);

function closeTo(actual, expected, tolerance = EPSILON) {
  assert.equal(typeof actual, "number");
  assert.ok(Number.isFinite(actual), `期望有限数，实际为 ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `期望 ${expected}，实际 ${actual}`,
  );
}

function makeEquity(values, startDate = "2024-01-01") {
  const [year, month, day] = startDate.split("-").map(Number);
  return values.map((equity, index) => {
    const date = new Date(
      Date.UTC(year, month - 1, day) + index * DAY_MS,
    )
      .toISOString()
      .slice(0, 10);
    return { date, equity };
  });
}

function sampleStandardDeviation(values) {
  const average = values.reduce((sum, value) => sum + value, 0) / values.length;
  const squared = values.reduce(
    (sum, value) => sum + (value - average) ** 2,
    0,
  );
  return Math.sqrt(squared / (values.length - 1));
}

function assertFiniteMetrics(metrics) {
  for (const key of NUMERIC_KEYS) {
    assert.equal(typeof metrics[key], "number", `${key} 应为数值`);
    assert.ok(Number.isFinite(metrics[key]), `${key} 应为有限数`);
  }
  for (const key of DATE_KEYS) {
    assert.ok(
      metrics[key] === null || typeof metrics[key] === "string",
      `${key} 应为日期字符串或 null`,
    );
  }
  assert.ok(Array.isArray(metrics.monthly));
  for (const item of metrics.monthly) {
    assert.match(item.month, /^\d{4}-\d{2}$/);
    assert.equal(typeof item.ret, "number");
    assert.ok(Number.isFinite(item.ret), "monthly.ret 应为有限数");
  }
}

test("已知 4 天净值：总收益、日收益与最大回撤", () => {
  const equity = makeEquity([1.0, 1.1, 1.05, 1.2]);
  const returns = dailyReturns(equity);

  assert.equal(returns.length, 4);
  assert.equal(returns[0].ret, 0);
  closeTo(returns[1].ret, 0.1);
  closeTo(returns[2].ret, 1.05 / 1.1 - 1);
  closeTo(returns[3].ret, 1.2 / 1.05 - 1);

  const drawdowns = drawdownSeries(equity);
  assert.equal(drawdowns[0].dd, 0);
  assert.equal(drawdowns[1].dd, 0);
  closeTo(drawdowns[2].dd, 1.05 / 1.1 - 1);
  assert.equal(drawdowns[3].dd, 0);

  const drawdown = maxDrawdown(equity);
  closeTo(drawdown.mdd, 1 - 1.05 / 1.1);
  assert.equal(drawdown.peakDate, equity[1].date);
  assert.equal(drawdown.troughDate, equity[2].date);
  assert.equal(drawdown.recoverDate, equity[3].date);
  assert.equal(drawdown.durationDays, 1);

  const metrics = computeMetrics({ equity, initialCash: 1 });
  closeTo(metrics.totalReturn, 0.2);
  closeTo(metrics.maxDrawdown, 1 - 1.05 / 1.1);
  assert.equal(metrics.maxDrawdownPeak, equity[1].date);
  assert.equal(metrics.maxDrawdownTrough, equity[2].date);
  assert.equal(metrics.recoverDate, equity[3].date);
  assert.equal(metrics.days, 3);
  closeTo(metrics.bestDay, 1.2 / 1.05 - 1);
  closeTo(metrics.worstDay, 1.05 / 1.1 - 1);
});

test("未恢复的回撤 recoverDate 为 null", () => {
  const equity = [
    { date: "2024-01-01", equity: 100 },
    { date: "2024-01-02", equity: 120 },
    { date: "2024-01-05", equity: 90 },
  ];
  const drawdown = maxDrawdown(equity);

  closeTo(drawdown.mdd, 0.25);
  assert.equal(drawdown.peakDate, "2024-01-02");
  assert.equal(drawdown.troughDate, "2024-01-05");
  assert.equal(drawdown.durationDays, 3);
  assert.equal(drawdown.recoverDate, null);
});

test("空数组与单点序列返回全 0 安全对象", () => {
  const empty = computeMetrics({ equity: [] });
  assert.deepEqual(Object.keys(empty), EXPECTED_KEYS);
  assert.deepEqual(empty.monthly, []);
  for (const key of NUMERIC_KEYS) {
    assert.equal(empty[key], 0, `${key} 应为 0`);
  }
  for (const key of DATE_KEYS) {
    assert.equal(empty[key], null, `${key} 应为 null`);
  }

  assert.deepEqual(dailyReturns([]), []);
  assert.deepEqual(drawdownSeries([]), []);
  assert.deepEqual(maxDrawdown([]), {
    mdd: 0,
    peakDate: null,
    troughDate: null,
    recoverDate: null,
    durationDays: 0,
  });
  assert.deepEqual(monthlyReturns([]), []);
  assert.equal(annualReturn([]), 0);
  assert.equal(annualVolatility([]), 0);
  assert.equal(sharpeRatio([]), 0);
  assert.equal(sortinoRatio([]), 0);

  const single = [{ date: "2024-01-01", equity: 1 }];
  assert.deepEqual(dailyReturns(single), [
    { date: "2024-01-01", ret: 0 },
  ]);
  assert.deepEqual(monthlyReturns(single), [
    { month: "2024-01", ret: 0 },
  ]);

  const noInput = computeMetrics();
  assert.deepEqual(noInput.monthly, []);
  const onePoint = computeMetrics({ equity: single });
  assert.deepEqual(onePoint.monthly, [{ month: "2024-01", ret: 0 }]);
  for (const key of NUMERIC_KEYS) {
    assert.equal(onePoint[key], 0, `${key} 应为 0`);
  }
  for (const key of DATE_KEYS) {
    assert.equal(onePoint[key], null, `${key} 应为 null`);
  }
});

test("全平净值时 sharpe、sortino、calmar 为有限数", () => {
  const equity = makeEquity([1, 1, 1, 1, 1]);
  const metrics = computeMetrics({ equity });
  const returns = dailyReturns(equity).map((item) => item.ret);

  closeTo(metrics.totalReturn, 0);
  closeTo(metrics.annualVol, 0);
  closeTo(metrics.sharpe, 0);
  closeTo(metrics.sortino, 0);
  closeTo(metrics.calmar, 0);
  closeTo(metrics.maxDrawdown, 0);
  assertFiniteMetrics(metrics);

  assert.equal(annualVolatility(returns), 0);
  assert.equal(sharpeRatio(returns), 0);
  assert.equal(sortinoRatio(returns), 0);
});

test("sharpeRatio 与手算样本标准差一致", () => {
  const periods = 252;
  const firstReturns = [0.01, 0.02, -0.01, 0.03, 0];
  const firstRf = 0.02;
  const firstMean = 0.01;
  const firstVariance = 0.00025;
  const firstExpected =
    ((firstMean - firstRf / periods) * periods) /
    (Math.sqrt(firstVariance) * Math.sqrt(periods));

  closeTo(sharpeRatio(firstReturns, firstRf, periods), firstExpected);
  closeTo(
    annualVolatility(firstReturns, periods),
    Math.sqrt(firstVariance * periods),
  );

  const secondReturns = [0.002, 0.001, -0.001, 0.003];
  const secondMean = 0.00125;
  const secondVariance = 8.75e-6 / 3;
  const secondExpected =
    (secondMean * periods) /
    (Math.sqrt(secondVariance) * Math.sqrt(periods));

  closeTo(sharpeRatio(secondReturns, 0, periods), secondExpected);
  closeTo(
    annualVolatility(secondReturns, periods),
    sampleStandardDeviation(secondReturns) * Math.sqrt(periods),
  );
});

test("sortinoRatio 只用日度无风险收益下方的下行偏差", () => {
  const returns = [0.02, -0.01, 0.03, -0.02];
  const periods = 252;
  const dailyRiskFree = 0.01 / periods;
  const excess = returns.map((value) => value - dailyRiskFree);
  const averageExcess =
    excess.reduce((sum, value) => sum + value, 0) / excess.length;
  const downsideSquares =
    excess.reduce(
      (sum, value) => sum + Math.min(value, 0) ** 2,
      0,
    ) / excess.length;
  const annualDownside =
    Math.sqrt(downsideSquares) * Math.sqrt(periods);
  const expected =
    (averageExcess * periods) / annualDownside;

  closeTo(sortinoRatio(returns, 0.01, periods), expected);
  assert.equal(sortinoRatio([0.01, 0.02], 0, periods), 0);
  assert.equal(sortinoRatio([0, 0, 0], 0, periods), 0);
});

test("annualReturn 按日历天数年化，annualVolatility 使用样本标准差", () => {
  const equity = [
    { date: "2023-01-01", equity: 100 },
    { date: "2024-01-01", equity: 121 },
  ];
  const expectedCagr = Math.pow(1.21, 365.25 / 365) - 1;

  closeTo(annualReturn(equity), expectedCagr, 1e-12);
  const metrics = computeMetrics({ equity });
  assert.equal(metrics.days, 365);
  closeTo(metrics.cagr, expectedCagr, 1e-12);

  const returns = [0.01, -0.01, 0.02];
  closeTo(
    annualVolatility(returns, 252),
    sampleStandardDeviation(returns) * Math.sqrt(252),
  );
});

test("monthlyReturns 处理月末、月初、跨年与不足一个月", () => {
  const equity = [
    { date: "2023-12-29", equity: 100 },
    { date: "2023-12-31", equity: 110 },
    { date: "2024-01-31", equity: 121 },
    { date: "2024-02-01", equity: 132 },
    { date: "2024-02-29", equity: 145.2 },
  ];
  const monthly = monthlyReturns(equity);

  assert.deepEqual(
    monthly.map((item) => item.month),
    ["2023-12", "2024-01", "2024-02"],
  );
  closeTo(monthly[0].ret, 0);
  closeTo(monthly[1].ret, 0.1);
  closeTo(monthly[2].ret, 0.2);
  for (const item of monthly) {
    assert.ok(Number.isFinite(item.ret));
  }

  const partial = [
    { date: "2024-01-05", equity: 1 },
    { date: "2024-01-20", equity: 1.05 },
    { date: "2024-01-31", equity: 1.1 },
  ];
  const partialMonthly = monthlyReturns(partial);
  assert.deepEqual(
    partialMonthly.map((item) => item.month),
    ["2024-01"],
  );
  closeTo(partialMonthly[0].ret, 0);

  const boundary = [
    { date: "2024-01-31", equity: 1 },
    { date: "2024-02-01", equity: 1.1 },
  ];
  const boundaryMonthly = monthlyReturns(boundary);
  assert.deepEqual(
    boundaryMonthly.map((item) => item.month),
    ["2024-01", "2024-02"],
  );
  closeTo(boundaryMonthly[0].ret, 0);
  closeTo(boundaryMonthly[1].ret, 0.1);
});

test("交易统计：胜率、盈亏比、费用与换手", () => {
  const equity = makeEquity([1, 1.1, 1.05, 1.2]);
  const trades = [
    { pnl: 100, fee: 1, amount: 1000, side: "sell" },
    { pnl: -50, fee: 2, amount: 500, side: "SELL" },
    { pnl: 50, fee: 3, amount: 400, side: "sell" },
    { pnl: 0, fee: 4, amount: 600, side: "sell" },
    { pnl: 999, fee: 5, amount: 300, side: "buy" },
    { fee: 6, amount: 200, side: "buy" },
  ];
  const metrics = computeMetrics({ equity, trades });

  closeTo(metrics.winRate, 0.5);
  closeTo(metrics.profitFactor, 3);
  closeTo(metrics.avgWin, 75);
  closeTo(metrics.avgLoss, -50);
  assert.ok(metrics.avgLoss < 0);
  closeTo(metrics.payoffRatio, 1.5);
  assert.equal(metrics.tradeCount, 4);
  closeTo(metrics.totalFees, 21);
  closeTo(metrics.totalTurnover, 3000);

  const onlyWins = computeMetrics({
    equity,
    trades: [{ pnl: 20, fee: 1, amount: 100, side: "sell" }],
  });
  assert.equal(onlyWins.winRate, 1);
  assert.equal(onlyWins.profitFactor, 0);
  assert.equal(onlyWins.avgLoss, 0);
  assert.equal(onlyWins.payoffRatio, 0);
  assert.equal(onlyWins.tradeCount, 1);
});

test("带 bench 的 beta：收益相同为 1，两倍收益为 2", () => {
  const benchValues = [100, 110, 99, 108.9, 103.455];
  const sameEquity = makeEquity([10, 11, 9.9, 10.89, 10.3455]);
  const bench = benchValues.map((value, index) => ({
    date: sameEquity[index].date,
    value,
  }));

  const same = computeMetrics({ equity: sameEquity, bench });
  closeTo(same.beta, 1);
  closeTo(same.benchmarkReturn, 103.455 / 100 - 1);
  closeTo(same.excessReturn, 0, 1e-12);

  const doubleEquity = makeEquity([50, 60, 48, 57.6, 51.84]);
  const doubled = computeMetrics({ equity: doubleEquity, bench });
  closeTo(doubled.beta, 2);

  const withoutBench = computeMetrics({ equity: sameEquity });
  assert.equal(withoutBench.benchmarkReturn, 0);
  assert.equal(withoutBench.excessReturn, 0);
  assert.equal(withoutBench.alpha, 0);
  assert.equal(withoutBench.beta, 0);
});

test("computeMetrics 字段完整且所有数值与月度收益有限", () => {
  const equity = [
    { date: "2024-01-02", equity: 100 },
    { date: "2024-01-31", equity: 108 },
    { date: "2024-02-01", equity: 105 },
    { date: "2024-02-29", equity: 112 },
    { date: "2024-03-01", equity: 109 },
    { date: "2024-03-29", equity: 119 },
  ];
  const benchValues = [1000, 1010, 1005, 1030, 1020, 1040];
  const bench = benchValues.map((value, index) => ({
    date: equity[index].date,
    value,
  }));
  const trades = [
    { pnl: 120, fee: 1.5, amount: 2000, side: "sell" },
    { pnl: -80, fee: 2.5, amount: 1500, side: "sell" },
    { pnl: 30, fee: 1, amount: 500, side: "sell" },
    { pnl: 10, fee: 0.5, amount: 300, side: "buy" },
  ];
  const metrics = computeMetrics({
    equity,
    bench,
    trades,
    initialCash: 100000,
    rf: 0.02,
    periodsPerYear: 252,
  });

  assert.deepEqual(Object.keys(metrics), EXPECTED_KEYS);
  assertFiniteMetrics(metrics);
  assert.equal(typeof metrics.maxDrawdownPeak, "string");
  assert.equal(typeof metrics.maxDrawdownTrough, "string");
  assert.equal(typeof metrics.recoverDate, "string");
  assert.equal(metrics.monthly.length, 3);
  assert.equal(metrics.tradeCount, 3);
});

test("零或负净值不抛错且所有输出有限", () => {
  const equity = [
    { date: "2024-01-01", equity: 0 },
    { date: "2024-01-02", equity: 1 },
    { date: "2024-01-03", equity: -0.5 },
    { date: "2024-01-04", equity: 0.8 },
  ];

  assert.doesNotThrow(() => computeMetrics({ equity }));
  assert.doesNotThrow(() => dailyReturns(equity));
  assert.doesNotThrow(() => drawdownSeries(equity));
  assert.doesNotThrow(() => maxDrawdown(equity));

  const metrics = computeMetrics({ equity });
  assertFiniteMetrics(metrics);
  for (const item of dailyReturns(equity)) {
    assert.ok(Number.isFinite(item.ret));
  }
  for (const item of drawdownSeries(equity)) {
    assert.ok(Number.isFinite(item.dd));
  }
});
