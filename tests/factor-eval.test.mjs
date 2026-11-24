// 因子有效性检验库单元测试。
// 覆盖 spearman / rankIC / evaluatePanel / layeredReturns / icSummary /
// quantileLabels / turnoverProxy，重点校验手算结果与数值安全边界。
import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluatePanel,
  icSummary,
  layeredReturns,
  quantileLabels,
  rankIC,
  spearman,
  turnoverProxy,
} from "../quant/factor-eval.mjs";

const EPSILON = 1e-12;
const MAIN_FACTORS = [1, 2, 3, 4, 5, 6, 7, 8];
const MAIN_SECIDS = MAIN_FACTORS.map((value) => `1.60000${value}`);
const EXPECTED_KEYS = [
  "icSeries",
  "summary",
  "layered",
  "spread",
  "monotonicity",
  "coverage",
  "topTurnover",
];

/**
 * 断言数值在容差内相等；同时确认它是有限数。
 * @param {unknown} actual 实际值
 * @param {number} expected 期望值
 * @param {number} [tolerance=EPSILON] 容差
 * @param {string} [message=""] 断言提示
 */
function closeTo(actual, expected, tolerance = EPSILON, message = "") {
  assert.equal(typeof actual, "number", `${message} 应为数值`);
  assert.ok(Number.isFinite(actual), `${message} 应为有限数，实际为 ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message} 期望 ${expected}，实际 ${actual}`,
  );
}

/**
 * 递归遍历对象，断言所有数值字段都是有限数。
 * allowNull 为 false 时任何 null 都视为不合规；允许 null 的字段在用例中单独断言。
 * @param {unknown} value 待检查的值
 * @param {string} [path="value"] 路径，便于定位
 * @param {boolean} [allowNull=false] 是否允许 null
 */
function assertSafeNumbers(value, path = "value", allowNull = false) {
  if (value === null) {
    assert.ok(allowNull, `${path} 不应为 null`);
    return;
  }
  if (typeof value === "number") {
    assert.ok(Number.isFinite(value), `${path} 应为有限数，实际为 ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      assertSafeNumbers(item, `${path}[${index}]`, allowNull);
    });
    return;
  }
  if (typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      assert.notEqual(item, undefined, `${path}.${key} 不应为 undefined`);
      assertSafeNumbers(item, `${path}.${key}`, allowNull);
    }
  }
}

/**
 * 构造某个交易日的记录；factors、secids 可用 options 覆盖。
 * @param {string} date 交易日
 * @param {number[]} forwards 未来收益
 * @param {{factors?: number[], secids?: string[]}} [options] 覆盖项
 * @returns {Array<object>} 记录数组
 */
function makeRecords(date, forwards, options = {}) {
  const factors = options.factors ?? MAIN_FACTORS;
  const secids = options.secids ?? MAIN_SECIDS;
  return forwards.map((forward, index) => ({
    date,
    secid: secids[index],
    factor: factors[index],
    forward,
  }));
}

// 手工设计的基准面板：因子 1..8 固定，三天的未来收益分别为
// 完全同序（IC = 1）、完全反序（IC = -1）与名次差平方和为 10 的排列
// （IC = 1 - 6 * 10 / 504）。
const MAIN_DAY1 = [-0.03, -0.02, 0, 0.01, 0.02, 0.03, 0.04, 0.05];
const MAIN_DAY2 = [0.05, 0.04, 0.03, 0.02, 0.01, 0, -0.02, -0.03];
const MAIN_DAY3 = [-0.02, 0, -0.03, 0.02, 0.01, 0.04, 0.03, 0.05];
const MAIN_DAY3_IC = 1 - (6 * 10) / (8 * (8 * 8 - 1));
const MAIN_PANEL = [
  ...makeRecords("2024-01-02", MAIN_DAY1),
  ...makeRecords("2024-01-03", MAIN_DAY2),
  ...makeRecords("2024-01-04", MAIN_DAY3),
];

test("spearman：完全正相关为 1、完全负相关为 -1", () => {
  assert.equal(spearman([1, 2, 3, 4, 5], [2, 4, 6, 8, 10]), 1);
  assert.equal(spearman([1, 2, 3, 4, 5], [10, 8, 6, 4, 2]), -1);
  assert.equal(
    spearman([1, 2, 3, 4, 5], [1, 8, 27, 64, 125]),
    1,
    "单调变换不改变秩相关",
  );
  // 名次差 d = 0,1,1,-1,-1,0，平方和 4：1 - 6 * 4 / (6 * 35)
  closeTo(
    spearman([1, 2, 3, 4, 5, 6], [1, 3, 2, 5, 4, 6]),
    1 - (6 * 4) / (6 * 35),
  );
});

test("spearman：并列值取平均名次", () => {
  // 左侧名次 [1, 2.5, 2.5, 4, 5, 6]、右侧 [1, 2, 3, 4, 5, 6]，
  // 协方差和 17、方差和 17 与 17.5 → 17 / sqrt(17 * 17.5)。
  const tied = spearman([1, 2, 2, 3, 4, 5], [1, 2, 3, 4, 5, 6]);
  closeTo(tied, 17 / Math.sqrt(17 * 17.5));
  assert.ok(tied < 1, "并列取平均秩后不应等于 1（按出现顺序编号会得到 1）");
  // 两侧并列位置对称时为完全负相关。
  assert.equal(spearman([1, 2, 2, 3, 4, 5], [5, 4, 4, 3, 2, 1]), -1);
  assert.equal(spearman([1, 2, 2, 3, 4, 5], [1, 2, 2, 3, 4, 5]), 1);
});

test("spearman：有效样本不足 5 个返回 null", () => {
  assert.equal(spearman([1, 2, 3, 4], [1, 2, 3, 4]), null);
  assert.equal(spearman([1, 2, 3, 4, 5], [1, 2, null, 4, 5]), null);
  assert.equal(spearman([1, 2, 3, 4, 5, 6], [null, null, null, null, null, null]), null);
  assert.equal(spearman(null, [1, 2, 3, 4, 5]), null);
  assert.equal(spearman([1, 2, 3, 4, 5], undefined), null);
  // 无效配对整对剔除后仍有 5 个有效样本，可以正常计算。
  assert.equal(spearman([1, 2, 3, 4, 5, 6], [1, 2, null, 4, 5, 6]), 1);
});

test("spearman：任一侧方差为 0 返回 null", () => {
  assert.equal(spearman([2, 2, 2, 2, 2], [1, 2, 3, 4, 5]), null);
  assert.equal(spearman([1, 2, 3, 4, 5], [7, 7, 7, 7, 7]), null);
  assert.equal(spearman([0, 0, 0, 0, 0], [0, 0, 0, 0, 0]), null);
});

test("rankIC：完全同序为 1、反向为 -1、null 记录被剔除", () => {
  const aligned = MAIN_FACTORS.map((factor, index) => ({
    factor,
    forward: MAIN_DAY1[index],
  }));
  assert.equal(rankIC(aligned), 1);

  const reversed = MAIN_FACTORS.map((factor, index) => ({
    factor,
    forward: MAIN_DAY2[index],
  }));
  assert.equal(rankIC(reversed), -1);

  const withInvalid = [
    { factor: null, forward: 0.5 },
    { factor: 0.5, forward: null },
    { factor: Number.NaN, forward: 0.1 },
    { factor: 0.1, forward: Number.POSITIVE_INFINITY },
    { factor: "0.2", forward: 0.2 },
    { factor: 0.2 },
    ...aligned,
  ];
  assert.equal(rankIC(withInvalid), 1, "无效记录应被整条剔除");
});

test("rankIC：有效样本不足 5 个返回 null", () => {
  const aligned = MAIN_FACTORS.map((factor, index) => ({
    factor,
    forward: MAIN_DAY1[index],
  }));
  assert.equal(rankIC(aligned.slice(0, 4)), null);
  assert.equal(rankIC([]), null);
  assert.equal(rankIC(null), null);
  // 因子值全相同 → 名次方差为 0，IC 无定义。
  const constant = aligned.map((item) => ({ factor: 1, forward: item.forward }));
  assert.equal(rankIC(constant), null);
});

test("evaluatePanel：3 个交易日 × 8 只标的的 IC 与分层手算结果", () => {
  const snapshot = JSON.stringify(MAIN_PANEL);
  const result = evaluatePanel(MAIN_PANEL);
  assert.equal(JSON.stringify(MAIN_PANEL), snapshot, "不应修改入参");
  assert.deepEqual(Object.keys(result), EXPECTED_KEYS);
  assert.deepEqual(Object.keys(result.summary), [
    "mean",
    "std",
    "ir",
    "positiveRate",
    "samples",
  ]);
  assert.deepEqual(Object.keys(result.spread), ["topMinusBottom", "longShortIR"]);
  assert.deepEqual(Object.keys(result.coverage), ["dates", "avgCrossSection"]);

  // IC 序列：1、-1、1 - 60/504。
  assert.deepEqual(
    result.icSeries.map((item) => item.date),
    ["2024-01-02", "2024-01-03", "2024-01-04"],
  );
  const expectedIcs = [1, -1, MAIN_DAY3_IC];
  result.icSeries.forEach((item, index) => {
    closeTo(item.ic, expectedIcs[index], EPSILON, `第 ${index + 1} 日 IC`);
    assert.equal(item.n, 8);
  });

  // 均值 = (1 - 1 + 0.880952) / 3；样本标准差用 n - 1 = 2。
  closeTo(result.summary.mean, 0.29365079365079366, EPSILON, "mean");
  closeTo(result.summary.std, 1.1219145982806458, EPSILON, "std");
  closeTo(result.summary.ir, 0.26174077251585703, EPSILON, "ir");
  closeTo(result.summary.positiveRate, 2 / 3, EPSILON, "positiveRate");
  assert.equal(result.summary.samples, 3);
  assert.deepEqual(result.summary, icSummary(result.icSeries));

  // 分层：8 条记录按名次分箱为 2/2/1/2/1 条，三天累计 6/6/3/6/3 条。
  assert.deepEqual(
    result.layered.map((layer) => layer.count),
    [6, 6, 3, 6, 3],
  );
  assert.equal(
    result.layered.reduce((sum, layer) => sum + layer.count, 0),
    24,
    "分层样本数之和应等于 3 天 × 8 条有效记录",
  );
  assert.deepEqual(
    result.layered.map((layer) => layer.label),
    ["Q1", "Q2", "Q3", "Q4", "Q5"],
  );
  // 各层未来收益和分别为 0.02、0.05、0.04、0.12、0.07。
  const expectedMeans = [1 / 300, 1 / 120, 1 / 75, 1 / 50, 7 / 300];
  const expectedWinRates = [1 / 3, 2 / 3, 1, 2 / 3, 2 / 3];
  result.layered.forEach((layer, index) => {
    closeTo(layer.meanForward, expectedMeans[index], EPSILON, `Q${index + 1} 均值`);
    closeTo(layer.winRate, expectedWinRates[index], EPSILON, `Q${index + 1} 胜率`);
  });
  assert.deepEqual(result.layered, layeredReturns(MAIN_PANEL));

  // 最高层 7/300 减最低层 1/300。
  closeTo(result.spread.topMinusBottom, 0.02, EPSILON, "topMinusBottom");
  // 逐日 Q5 - Q1：0.075、-0.075、0.06 → 0.02 / sqrt(0.01365 / 2)。
  closeTo(
    result.spread.longShortIR,
    0.02 / Math.sqrt((0.055 ** 2 + 0.095 ** 2 + 0.04 ** 2) / 2),
    EPSILON,
    "longShortIR",
  );
  closeTo(result.monotonicity, 1, EPSILON, "单调性");
  assert.deepEqual(result.coverage, { dates: 3, avgCrossSection: 8 });
  assert.equal(result.topTurnover, 1, "三天使用同一批标的与同一因子顺序");
});

test("分层边界：quantiles=3 时 8 条记录分箱为 3/3/2", () => {
  const forwards = [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08];
  const panel = makeRecords("2024-02-01", forwards);
  const layers = layeredReturns(panel, 3);

  assert.deepEqual(layers.map((layer) => layer.count), [3, 3, 2]);
  assert.equal(
    layers.reduce((sum, layer) => sum + layer.count, 0),
    8,
    "各层样本数之和应等于有效记录数",
  );
  assert.deepEqual(layers.map((layer) => layer.quantile), [1, 2, 3]);
  assert.deepEqual(layers.map((layer) => layer.label), ["Q1", "Q2", "Q3"]);
  closeTo(layers[0].meanForward, 0.02);
  closeTo(layers[1].meanForward, 0.05);
  closeTo(layers[2].meanForward, 0.075);
  layers.forEach((layer) => closeTo(layer.winRate, 1));

  // 与 evaluatePanel 的分层口径一致。
  assert.deepEqual(evaluatePanel(panel, { quantiles: 3 }).layered, layers);
  assert.deepEqual(evaluatePanel(panel).layered, layeredReturns(panel));
});

test("分层边界：quantiles 大于样本数时保留空层", () => {
  const panel = makeRecords("2024-02-02", [0.01, 0.02, 0.03, 0.04]);
  const layers = layeredReturns(panel, 10);

  assert.equal(layers.length, 10);
  assert.equal(
    layers.reduce((sum, layer) => sum + layer.count, 0),
    4,
  );
  const emptyLayers = layers.filter((layer) => layer.count === 0);
  assert.equal(emptyLayers.length, 6);
  for (const layer of emptyLayers) {
    assert.equal(layer.meanForward, 0);
    assert.equal(layer.winRate, 0);
  }
  assert.equal(layers[9].label, "Q10");
  assertSafeNumbers(layers, "layers", false);
});

test("monotonicity：完全单调递增接近 1、反向接近 -1", () => {
  const factors = Array.from({ length: 25 }, (_, index) => index + 1);
  const secids = factors.map((value) => `1.60${String(value).padStart(4, "0")}`);
  const ascending = factors.map((factor) => ({
    date: "2024-03-01",
    secid: secids[factor - 1],
    factor,
    forward: factor / 1000,
  }));
  const up = evaluatePanel(ascending);
  closeTo(up.monotonicity, 1);
  closeTo(up.layered[0].meanForward, 0.003);
  closeTo(up.layered[4].meanForward, 0.023);
  closeTo(up.spread.topMinusBottom, 0.02);
  assert.equal(up.topTurnover, null, "单期无法计算换手");

  const descending = ascending.map((record) => ({
    ...record,
    forward: (26 - record.factor) / 1000,
  }));
  const down = evaluatePanel(descending);
  closeTo(down.monotonicity, -1);
  closeTo(down.spread.topMinusBottom, -0.02);
  assert.ok(
    down.monotonicity >= -1 && up.monotonicity <= 1,
    "单调性必须落在 [-1, 1]",
  );
});

test("topTurnover：名单完全重合为 1、完全换掉为 0", () => {
  const descendingFactors = [5, 4, 3, 2, 1, 0, -1, -2];
  const forwards = [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08];
  const same = [
    ...makeRecords("2024-04-01", forwards, { factors: descendingFactors }),
    ...makeRecords("2024-04-02", forwards, { factors: descendingFactors }),
  ];
  assert.equal(turnoverProxy(same), 1);
  assert.equal(evaluatePanel(same).topTurnover, 1);

  const otherSecids = MAIN_SECIDS.map((secid) => `9.${secid.slice(2)}`);
  const different = [
    ...makeRecords("2024-04-01", forwards, {
      factors: descendingFactors,
      secids: MAIN_SECIDS,
    }),
    ...makeRecords("2024-04-02", forwards, {
      factors: descendingFactors,
      secids: otherSecids,
    }),
  ];
  assert.equal(turnoverProxy(different), 0);
  assert.equal(evaluatePanel(different).topTurnover, 0);

  assert.equal(turnoverProxy(makeRecords("2024-04-03", forwards)), null);
  assert.equal(evaluatePanel(makeRecords("2024-04-03", forwards)).topTurnover, null);
});

test("turnoverProxy：topN 名单部分重合按比例计算", () => {
  const day1 = [
    { date: "2024-05-01", secid: "S1", factor: 5, forward: 0.01 },
    { date: "2024-05-01", secid: "S2", factor: 4, forward: 0.02 },
    { date: "2024-05-01", secid: "S3", factor: 3, forward: 0.03 },
    { date: "2024-05-01", secid: "S4", factor: 2, forward: 0.04 },
    { date: "2024-05-01", secid: "S5", factor: 1, forward: 0.05 },
  ];
  const day2 = [
    { date: "2024-05-02", secid: "S1", factor: 5, forward: 0.01 },
    { date: "2024-05-02", secid: "S3", factor: 4, forward: 0.02 },
    { date: "2024-05-02", secid: "S4", factor: 3, forward: 0.03 },
    { date: "2024-05-02", secid: "S5", factor: 2, forward: 0.04 },
    { date: "2024-05-02", secid: "S2", factor: 1, forward: 0.05 },
  ];
  const panel = [...day1, ...day2];
  // day1 前 2 名是 S1、S2，day2 前 2 名是 S1、S3 → 重合 1 / 2。
  closeTo(turnoverProxy(panel, 2), 0.5);
  const value = turnoverProxy(panel, 2);
  assert.ok(value >= 0 && value <= 1, "重合度必须落在 0~1");
  assert.equal(turnoverProxy(panel, 50), turnoverProxy(panel));
  // 没有可用 secid 时无法形成名单。
  const withoutSecid = panel.map((record) => ({ ...record, secid: null }));
  assert.equal(turnoverProxy(withoutSecid), null);
});

test("icSummary：均值、样本标准差、IR 与正 IC 占比", () => {
  const series = [
    { date: "2024-01-02", ic: 0.1, n: 30 },
    { date: "2024-01-03", ic: 0.2, n: 30 },
    { date: "2024-01-04", ic: -0.1, n: 30 },
    { date: "2024-01-05", ic: 0.4, n: 30 },
  ];
  const summary = icSummary(series);
  assert.deepEqual(Object.keys(summary), [
    "mean",
    "std",
    "ir",
    "positiveRate",
    "samples",
  ]);
  // 均值 0.15；离差平方和 0.13，样本标准差 sqrt(0.13 / 3)。
  closeTo(summary.mean, 0.15);
  closeTo(summary.std, Math.sqrt(0.13 / 3));
  closeTo(summary.ir, 0.15 / Math.sqrt(0.13 / 3));
  closeTo(summary.positiveRate, 3 / 4);
  assert.equal(summary.samples, 4);
  assertSafeNumbers(summary, "summary", false);

  // null/非法 ic 被跳过；ic 为 0 不计入 positiveRate。
  const withInvalid = [...series, { date: "2024-01-06", ic: null, n: 30 }];
  assert.equal(icSummary(withInvalid).samples, 4);
  assert.equal(icSummary([{ date: "d", ic: 0, n: 5 }]).positiveRate, 0);

  // 空序列、单条与常数序列的安全值。
  assert.deepEqual(icSummary([]), {
    mean: 0,
    std: 0,
    ir: 0,
    positiveRate: 0,
    samples: 0,
  });
  assert.deepEqual(icSummary(null), {
    mean: 0,
    std: 0,
    ir: 0,
    positiveRate: 0,
    samples: 0,
  });
  const single = icSummary([{ date: "d", ic: 0.2, n: 5 }]);
  closeTo(single.std, 0);
  closeTo(single.ir, 0);
  const constant = icSummary([
    { date: "d1", ic: 0.2, n: 5 },
    { date: "d2", ic: 0.2, n: 5 },
    { date: "d3", ic: 0.2, n: 5 },
  ]);
  closeTo(constant.std, 0);
  assert.equal(constant.ir, 0, "标准差为 0 时 IR 按约定返回 0");
});

test("quantileLabels：从低到高生成 Q 标签", () => {
  assert.deepEqual(quantileLabels(5), ["Q1", "Q2", "Q3", "Q4", "Q5"]);
  assert.deepEqual(quantileLabels(1), ["Q1"]);
  assert.deepEqual(quantileLabels(3.9), ["Q1", "Q2", "Q3"]);
  assert.deepEqual(quantileLabels(0), []);
  assert.deepEqual(quantileLabels(-2), []);
  assert.deepEqual(quantileLabels(Number.NaN), []);
  assert.deepEqual(quantileLabels("5"), []);
  assert.deepEqual(quantileLabels(), []);
});

test("空面板与非法输入：结构完整、数值安全、不抛错", () => {
  const mixedJunk = [
    null,
    undefined,
    1,
    "x",
    {},
    { date: "2024-01-02" },
    { date: 20240102, factor: 1, forward: 0.1 },
    { date: "2024-01-03", factor: Number.NaN, forward: 0.1 },
    { date: "2024-01-03", factor: 1, forward: Number.POSITIVE_INFINITY },
  ];
  const cases = [
    evaluatePanel(),
    evaluatePanel([]),
    evaluatePanel(null),
    evaluatePanel(mixedJunk),
  ];
  for (const result of cases) {
    assert.deepEqual(Object.keys(result), EXPECTED_KEYS);
    assert.deepEqual(result.icSeries, []);
    assert.deepEqual(result.summary, {
      mean: 0,
      std: 0,
      ir: 0,
      positiveRate: 0,
      samples: 0,
    });
    assert.equal(result.layered.length, 5);
    for (const layer of result.layered) {
      assert.equal(layer.count, 0);
      assert.equal(layer.meanForward, 0);
      assert.equal(layer.winRate, 0);
    }
    assert.deepEqual(result.spread, { topMinusBottom: 0, longShortIR: 0 });
    assert.equal(result.monotonicity, 0);
    assert.deepEqual(result.coverage, { dates: 0, avgCrossSection: 0 });
    assert.equal(result.topTurnover, null);
    assertSafeNumbers(result, "result", true);
  }

  const emptyLayers = quantileLabels(5).map((label, index) => ({
    quantile: index + 1,
    label,
    meanForward: 0,
    count: 0,
    winRate: 0,
  }));
  assert.deepEqual(layeredReturns([]), emptyLayers);
  assert.deepEqual(layeredReturns(undefined), emptyLayers);
  assert.equal(turnoverProxy([]), null);
  assert.equal(turnoverProxy(), null);
  assert.deepEqual(quantileLabels(0), []);
  // 非法的 options 回退到默认参数，不抛错。
  assert.deepEqual(evaluatePanel(MAIN_PANEL, null), evaluatePanel(MAIN_PANEL));
  assert.deepEqual(evaluatePanel(MAIN_PANEL, 5), evaluatePanel(MAIN_PANEL));
  // 非法 quantiles 回退到默认 5 层。
  assert.deepEqual(layeredReturns([], 0), emptyLayers);
  assert.deepEqual(layeredReturns([], Number.NaN), emptyLayers);
});

test("单日面板：IC 可算、标准差为 0、换手为 null", () => {
  const panel = makeRecords("2024-02-01", [
    0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08,
  ]);
  const result = evaluatePanel(panel);

  assert.equal(result.icSeries.length, 1);
  closeTo(result.icSeries[0].ic, 1);
  assert.equal(result.icSeries[0].n, 8);
  assert.deepEqual(result.summary, {
    mean: 1,
    std: 0,
    ir: 0,
    positiveRate: 1,
    samples: 1,
  });
  assert.deepEqual(
    result.layered.map((layer) => layer.count),
    [2, 2, 1, 2, 1],
  );
  // 最低层 (0.01 + 0.02) / 2，最高层 0.08。
  closeTo(result.spread.topMinusBottom, 0.08 - 0.015);
  assert.equal(result.spread.longShortIR, 0, "单日没有日序列波动");
  assert.equal(result.monotonicity, 1);
  assert.deepEqual(result.coverage, { dates: 1, avgCrossSection: 8 });
  assert.equal(result.topTurnover, null);
  assertSafeNumbers(result, "result", true);
  assert.equal(result.topTurnover, null, "允许 null 的字段单独断言");
});

test("全 null 因子与缺失 forward：全部剔除但结构完整", () => {
  const panel = [
    ...MAIN_FACTORS.map((factor) => ({
      date: "2024-06-03",
      secid: MAIN_SECIDS[factor - 1],
      factor: null,
      forward: 0.01,
    })),
    ...MAIN_FACTORS.map((factor) => ({
      date: "2024-06-03",
      secid: MAIN_SECIDS[factor - 1],
      factor,
      forward: null,
    })),
    ...MAIN_FACTORS.map((factor) => ({
      date: "2024-06-03",
      secid: MAIN_SECIDS[factor - 1],
      factor: Number.NaN,
      forward: Number.NaN,
    })),
  ];
  const result = evaluatePanel(panel);
  assert.deepEqual(result.icSeries, []);
  assert.equal(result.summary.samples, 0);
  assert.equal(
    result.layered.reduce((sum, layer) => sum + layer.count, 0),
    0,
  );
  assert.deepEqual(result.coverage, { dates: 0, avgCrossSection: 0 });
  assert.equal(result.topTurnover, null);
  assertSafeNumbers(result, "result", true);

  const singleNull = evaluatePanel([
    { date: "2024-06-04", secid: "1.600001", factor: 0.3, forward: 0.01 },
    { date: "2024-06-04", secid: "1.600002", factor: null, forward: 0.02 },
    { date: "2024-06-04", secid: "1.600003", factor: 0.5, forward: null },
  ]);
  assert.equal(singleNull.icSeries.length, 0, "有效样本 1 个，不足 minCrossSection");
  assert.equal(
    singleNull.layered.reduce((sum, layer) => sum + layer.count, 0),
    1,
    "分层只统计有效记录",
  );
  assert.deepEqual(singleNull.coverage, { dates: 1, avgCrossSection: 1 });
});

test("minCrossSection：小截面跳过 IC，但仍计入分层与覆盖度", () => {
  const panel = [
    ...makeRecords("2024-07-01", MAIN_DAY1),
    ...makeRecords("2024-07-02", MAIN_DAY1.slice(0, 5)),
    ...makeRecords("2024-07-03", MAIN_DAY2),
  ];

  const relaxed = evaluatePanel(panel);
  assert.equal(relaxed.icSeries.length, 3);
  assert.deepEqual(relaxed.coverage, { dates: 3, avgCrossSection: 21 / 3 });
  assert.equal(
    relaxed.layered.reduce((sum, layer) => sum + layer.count, 0),
    21,
  );
  assert.equal(relaxed.summary.samples, 3);

  const strict = evaluatePanel(panel, { minCrossSection: 7 });
  assert.deepEqual(
    strict.icSeries.map((item) => item.date),
    ["2024-07-01", "2024-07-03"],
  );
  assert.equal(strict.summary.samples, 2);
  assert.equal(
    strict.layered.reduce((sum, layer) => sum + layer.count, 0),
    21,
    "分层不受 minCrossSection 过滤",
  );
  assert.deepEqual(strict.coverage, { dates: 3, avgCrossSection: 21 / 3 });

  // minCrossSection = 1 时 IC 仍受 rankIC 的 5 个样本下限约束。
  const single = evaluatePanel(
    makeRecords("2024-07-04", MAIN_DAY1.slice(0, 4)),
    { minCrossSection: 1 },
  );
  assert.deepEqual(single.icSeries, []);
  assert.deepEqual(
    single.layered.map((layer) => layer.count),
    [1, 1, 1, 1, 0],
  );
});

test("乱序输入按日期升序统计，极端数值保持有限", () => {
  const outOfOrder = [
    { date: "2024-03-01", secid: "A", factor: 3, forward: 0.03 },
    { date: "2024-03-01", secid: "B", factor: 1, forward: 0.01 },
    { date: "2024-03-01", secid: "C", factor: 2, forward: 0.02 },
    { date: "2024-03-01", secid: "D", factor: 4, forward: 0.04 },
    { date: "2024-03-01", secid: "E", factor: 5, forward: 0.05 },
    { date: "2024-01-05", secid: "A", factor: 1, forward: 0.01 },
    { date: "2024-01-05", secid: "B", factor: 2, forward: 0.02 },
    { date: "2024-01-05", secid: "C", factor: 3, forward: 0.03 },
    { date: "2024-01-05", secid: "D", factor: 4, forward: 0.04 },
    { date: "2024-01-05", secid: "E", factor: 5, forward: 0.05 },
  ];
  const result = evaluatePanel(outOfOrder);
  assert.deepEqual(
    result.icSeries.map((item) => item.date),
    ["2024-01-05", "2024-03-01"],
    "IC 序列应按日期升序",
  );
  assert.equal(result.topTurnover, 1, "两天都是同一批名字");
  assertSafeNumbers(result, "outOfOrder", true);

  // 1e308 级数值累加会溢出，输出仍必须是有限数。
  const extreme = MAIN_FACTORS.map((factor) => ({
    date: "2024-08-01",
    secid: `1.60000${factor}`,
    factor: 1e308,
    forward: 1e308,
  }));
  const extremeResult = evaluatePanel(extreme);
  assertSafeNumbers(extremeResult, "extreme", true);
  assert.deepEqual(extremeResult.icSeries, [], "因子值全相同，IC 无定义");
  assert.equal(extremeResult.summary.samples, 0);
});

test("所有数值字段均为有限数（允许 null 的字段单独断言）", () => {
  const result = evaluatePanel(MAIN_PANEL);
  assertSafeNumbers(result, "evaluatePanel", false);
  assertSafeNumbers(result.icSeries, "icSeries", false);
  for (const item of result.icSeries) {
    assert.deepEqual(Object.keys(item), ["date", "ic", "n"]);
    assert.match(item.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(typeof item.n, "number");
    assert.ok(Number.isInteger(item.n) && item.n >= 0);
  }
  for (const layer of result.layered) {
    assert.deepEqual(Object.keys(layer), [
      "quantile",
      "label",
      "meanForward",
      "count",
      "winRate",
    ]);
    assert.ok(Number.isInteger(layer.count) && layer.count >= 0);
    assert.match(layer.label, /^Q\d+$/);
  }
  assert.ok(Number.isInteger(result.coverage.dates));
  assert.ok(Number.isInteger(result.summary.samples));
  assert.ok(result.topTurnover >= 0 && result.topTurnover <= 1);

  const singleDay = evaluatePanel(makeRecords("2024-02-01", MAIN_DAY1));
  assertSafeNumbers(singleDay, "singleDay", true);
  assert.equal(singleDay.topTurnover, null);

  for (const value of [spearman(MAIN_FACTORS, MAIN_DAY1), rankIC([]), rankIC(MAIN_PANEL)]) {
    assert.ok(
      value === null || Number.isFinite(value),
      `秩相关应为有限数或 null，实际为 ${value}`,
    );
  }
  assert.equal(rankIC([{ foo: 1 }, { bar: 2 }]), null, "缺少 factor/forward 字段时无有效样本");
});
