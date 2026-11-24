import test from "node:test";
import assert from "node:assert/strict";

import {
  sma,
  ema,
  rsi,
  macd,
  trueRange,
  atr,
  boll,
  roc,
  stdev,
  zscore,
  highest,
  lowest,
  crossOver,
  crossUnder,
  addIndicators,
} from "../quant/indicators.mjs";

// 断言一维结果：数组、长度对齐、元素只能是 null 或有限数字
function assertSeries(series, length, label = "") {
  assert.ok(Array.isArray(series), `${label} 应返回数组`);
  assert.equal(series.length, length, `${label} 长度应为 ${length}`);
  for (let i = 0; i < series.length; i += 1) {
    const v = series[i];
    const ok = v === null || (typeof v === "number" && Number.isFinite(v));
    assert.ok(ok, `${label}[${i}] 出现非法值：${String(v)}`);
  }
}

// 断言数组逐项近似相等（null 必须一致）
function assertClose(actual, expected, eps = 1e-9, label = "") {
  assert.ok(Array.isArray(actual), `${label} 应返回数组`);
  assert.equal(actual.length, expected.length, `${label} 长度不一致`);
  for (let i = 0; i < expected.length; i += 1) {
    const e = expected[i];
    const a = actual[i];
    if (e === null) {
      assert.equal(a, null, `${label}[${i}] 应为 null，实际 ${String(a)}`);
    } else {
      assert.ok(typeof a === "number" && Number.isFinite(a), `${label}[${i}] 应为有限数字`);
      assert.ok(Math.abs(a - e) <= eps, `${label}[${i}] 期望 ${e}，实际 ${a}`);
    }
  }
}

// 断言结果全为 null（预热/非法参数场景）
function assertAllNull(series, length, label = "") {
  assertSeries(series, length, label);
  for (const v of series) assert.equal(v, null, `${label} 应全为 null`);
}

test("sma：已知数列精确值", () => {
  assert.deepEqual(sma([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
  assert.deepEqual(sma([1, 2, 3, 4, 5], 2), [null, 1.5, 2.5, 3.5, 4.5]);
  assert.deepEqual(sma([1, 2, 3, 4, 5], 5), [null, null, null, null, 3]);
  // 窗口里出现 null 时整窗作废
  assert.deepEqual(sma([1, null, 3, 4], 2), [null, null, null, 3.5]);
});

test("ema：预热为 null，首个值等于 SMA，之后按 k 递推", () => {
  // k = 2/(3+1) = 0.5；种子 = (10+20+30)/3 = 20
  // 50*0.5 + 20*0.5 = 35；40*0.5 + 35*0.5 = 37.5
  assertClose(ema([10, 20, 30, 50, 40], 3), [null, null, 20, 35, 37.5], 1e-9, "ema-3");

  // k = 0.4；种子 = (1+3+5+7)/4 = 4；9*0.4 + 4*0.6 = 6
  assertClose(ema([1, 3, 5, 7, 9], 4), [null, null, null, 4, 6], 1e-9, "ema-4");

  // 预热期长度 = period - 1
  const got = ema([1, 2, 3, 4, 5, 6], 3);
  assert.deepEqual(got.slice(0, 2), [null, null]);
  assert.equal(got[2], 2);
});

test("ema：中间 null 不推进状态，输出保持 null", () => {
  // 有效值依次为 1、2、3、4：种子在 2 处 = 1.5，之后 2.5、3.5
  assertClose(ema([1, null, 2, 3, 4], 2), [null, null, 1.5, 2.5, 3.5], 1e-9, "ema-null");
});

test("rsi：单调上涨 100、单调下跌 0、全平 50", () => {
  const up = [1, 2, 3, 4, 5, 6, 7];
  assertClose(rsi(up, 3), [null, null, null, 100, 100, 100, 100], 1e-9, "rsi-up");

  const down = [7, 6, 5, 4, 3, 2, 1];
  assertClose(rsi(down, 3), [null, null, null, 0, 0, 0, 0], 1e-9, "rsi-down");

  const flat = [5, 5, 5, 5, 5, 5, 5];
  assertClose(rsi(flat, 3), [null, null, null, 50, 50, 50, 50], 1e-9, "rsi-flat");

  // 默认 period = 14：需要 15 根数据，首个值出现在下标 14
  const longUp = Array.from({ length: 16 }, (_, i) => 10 + i);
  const got = rsi(longUp);
  assert.equal(got[13], null);
  assert.equal(got[14], 100);
  assert.equal(got[15], 100);
});

test("rsi：Wilder 平滑（不是简单均值）手算值", () => {
  // 涨跌依次为 +1、-1、+1、-1，period = 2
  // 首值 avgGain = avgLoss = 0.5 → 50
  // 之后 avgGain = (0.5+1)/2 = 0.75、avgLoss = (0.5+0)/2 = 0.25 → 75
  // 再后 avgGain = (0.75+0)/2 = 0.375、avgLoss = (0.25+1)/2 = 0.625 → 37.5
  assertClose(rsi([10, 11, 10, 11, 10], 2), [null, null, 50, 75, 37.5], 1e-12, "rsi-wilder");
});

test("macd：dif 与 ema 差值一致，dea 为 dif 有效段的 ema，hist = 2*(dif-dea)", () => {
  const values = Array.from({ length: 60 }, (_, i) => 100 + Math.sin(i / 4) * 12 + i * 0.3);
  const fast = 12;
  const slow = 26;
  const signal = 9;
  const { dif, dea, hist } = macd(values, fast, slow, signal);

  assertSeries(dif, values.length, "dif");
  assertSeries(dea, values.length, "dea");
  assertSeries(hist, values.length, "hist");

  // 慢线在 slow-1 处才有种子，因此 dif 在此之前应为 null
  assert.equal(dif[slow - 2], null);
  assert.ok(dif[slow - 1] !== null, "dif 首个有效值应在 slow-1 处");

  const fastLine = ema(values, fast);
  const slowLine = ema(values, slow);
  for (let i = 0; i < values.length; i += 1) {
    if (fastLine[i] === null || slowLine[i] === null) {
      assert.equal(dif[i], null, `dif[${i}] 应为 null`);
    } else {
      assertClose([dif[i]], [fastLine[i] - slowLine[i]], 1e-12, `dif[${i}]`);
    }
  }

  // dea 用 dif 的有效段做 ema(signal)，跳过前导 null
  const deaCheck = ema(dif, signal);
  for (let i = 0; i < values.length; i += 1) {
    if (deaCheck[i] === null) {
      assert.equal(dea[i], null, `dea[${i}] 应为 null`);
    } else {
      assertClose([dea[i]], [deaCheck[i]], 1e-12, `dea[${i}]`);
    }
  }
  assert.equal(dea[slow - 1 + signal - 2], null);
  assert.ok(dea[slow - 1 + signal - 1] !== null, "dea 首个有效值应在 dif 首个有效值之后 signal-1 处");

  // 柱体按 A 股口径 = 2*(dif-dea)
  for (let i = 0; i < values.length; i += 1) {
    if (dif[i] === null || dea[i] === null) {
      assert.equal(hist[i], null, `hist[${i}] 应为 null`);
    } else {
      assertClose([hist[i]], [(dif[i] - dea[i]) * 2], 1e-12, `hist[${i}]`);
    }
  }
});

const BARS = [
  { high: 10, low: 8, close: 9 },
  { high: 13, low: 11, close: 12 },
  { high: 16, low: 10, close: 13 },
  { high: 14, low: 12, close: 12.5 },
];

test("trueRange：已知 bar 序列手算", () => {
  // TR0 = 10-8 = 2
  // TR1 = max(13-11, |13-9|, |11-9|) = max(2, 4, 2) = 4
  // TR2 = max(16-10, |16-12|, |10-12|) = max(6, 4, 2) = 6
  // TR3 = max(14-12, |14-13|, |12-13|) = max(2, 1, 1) = 2
  assert.deepEqual(trueRange(BARS), [2, 4, 6, 2]);
});

test("atr：首值取前 period 个 TR 的 SMA，之后 Wilder 平滑", () => {
  // period = 2：首值 = (2+4)/2 = 3
  // 之后 = (3*1 + 6)/2 = 4.5；(4.5*1 + 2)/2 = 3.25
  assertClose(atr(BARS, 2), [null, 3, 4.5, 3.25], 1e-12, "atr-2");
});

test("boll：全等值窗口 upper == lower == mid，width == 0", () => {
  const values = [7.5, 7.5, 7.5, 7.5, 7.5, 7.5];
  const { mid, upper, lower, width } = boll(values, 5);
  assert.equal(mid[4], 7.5);
  assert.equal(upper[4], 7.5);
  assert.equal(lower[4], 7.5);
  assert.equal(width[4], 0);
  assert.equal(mid[3], null, "预热期应为 null");
  assert.equal(width[3], null, "预热期 width 应为 null");
});

test("boll：已知窗口按样本标准差计算", () => {
  const values = [1, 2, 3, 4, 5];
  const one = boll(values, 5, 2);
  // 均值 3，样本方差 (1+1+0+1+4)/(5-1) = 2.5
  const sd = Math.sqrt(2.5);
  assertClose([one.mid[4]], [3], 1e-12, "boll-mid");
  assertClose([one.upper[4]], [3 + 2 * sd], 1e-9, "boll-upper");
  assertClose([one.lower[4]], [3 - 2 * sd], 1e-9, "boll-lower");
  assertClose([one.width[4]], [(4 * sd) / 3], 1e-9, "boll-width");
  assert.equal(one.mid[3], null, "预热期应为 null");

  // 中轨为 0 时 width 无定义
  const zeroMid = boll([-2, -1, 0, 1, 2], 3);
  assert.equal(zeroMid.mid[3], 0);
  assert.equal(zeroMid.width[3], null);
  assert.ok(typeof zeroMid.upper[3] === "number");
});

test("stdev：样本标准差（除以 n-1）", () => {
  assertClose(stdev([1, 2, 3, 4, 5], 5), [null, null, null, null, Math.sqrt(2.5)], 1e-12, "stdev-5");
  // 窗口 [1,2,3,4] 均值 2.5、离差平方和 5、除以 3；窗口 [2,3,4,5] 同为 5/3
  assertClose(stdev([1, 2, 3, 4, 5], 4), [null, null, null, Math.sqrt(5 / 3), Math.sqrt(5 / 3)], 1e-12, "stdev-4");
  // period = 1 时样本标准差无定义
  assertAllNull(stdev([1, 2, 3], 1), 3, "stdev-1");
});

test("zscore：均值与样本标准差归一化，标准差为 0 时为 null", () => {
  const got = zscore([1, 2, 3, 4, 5], 5);
  assert.equal(got[3], null);
  assertClose([got[4]], [(5 - 3) / Math.sqrt(2.5)], 1e-12, "zscore");
  assert.deepEqual(zscore([2, 2, 2, 2], 2), [null, null, null, null]);
});

test("roc / highest / lowest：窗口口径与除零", () => {
  assertClose(roc([1, 2, 4, 8], 3), [null, null, null, 7], 1e-12, "roc");
  // 基数为 0 时输出 null
  assertClose(roc([10, 0, 5], 1), [null, -1, null], 1e-12, "roc-zero");

  assert.deepEqual(highest([1, 3, 2, 5, 4], 3), [null, null, 3, 5, 5]);
  assert.deepEqual(lowest([1, 3, 2, 5, 4], 3), [null, null, 1, 2, 2]);
  // 窗口含 null → null
  assert.deepEqual(highest([1, null, 2], 2), [null, null, null]);
  assert.deepEqual(lowest([1, null, 2], 2), [null, null, null]);
});

test("长度对齐、预热期 null、无 NaN：所有函数安全处理含 null 序列", () => {
  const values = [null, 10, 11, 12, null, 13, 14, 15, 16, 15, null, 14, 13, 14, 15, 16, 17, 16, 15, 14];
  const bars = values.map((close) => (close === null ? null : { high: close + 1, low: close - 1, close }));

  const cases = [
    ["sma", sma(values, 3)],
    ["ema", ema(values, 3)],
    ["rsi", rsi(values, 3)],
    ["roc", roc(values, 2)],
    ["stdev", stdev(values, 3)],
    ["zscore", zscore(values, 3)],
    ["highest", highest(values, 3)],
    ["lowest", lowest(values, 3)],
    ["trueRange", trueRange(bars)],
    ["atr", atr(bars, 3)],
  ];
  for (const [label, series] of cases) assertSeries(series, values.length, label);

  const { dif, dea, hist } = macd(values, 2, 4, 2);
  assertSeries(dif, values.length, "dif");
  assertSeries(dea, values.length, "dea");
  assertSeries(hist, values.length, "hist");

  const band = boll(values, 3);
  for (const field of ["mid", "upper", "lower", "width"]) {
    assertSeries(band[field], values.length, `boll.${field}`);
  }
});

test("空数组、period 大于长度、period <= 0 均安全返回", () => {
  // 空数组 → 空数组
  assert.deepEqual(sma([], 3), []);
  assert.deepEqual(ema([], 3), []);
  assert.deepEqual(rsi([], 14), []);
  assert.deepEqual(roc([], 3), []);
  assert.deepEqual(stdev([], 3), []);
  assert.deepEqual(zscore([], 3), []);
  assert.deepEqual(highest([], 3), []);
  assert.deepEqual(lowest([], 3), []);
  assert.deepEqual(trueRange([]), []);
  assert.deepEqual(atr([], 14), []);
  assert.deepEqual(crossOver([], []), []);
  assert.deepEqual(crossUnder([], []), []);
  assert.deepEqual(macd([], 2, 3, 2), { dif: [], dea: [], hist: [] });
  assert.deepEqual(boll([], 3, 2), { mid: [], upper: [], lower: [], width: [] });
  assert.deepEqual(addIndicators([], { ma: { type: "sma", period: 3 } }), { ma: [] });

  // period 大于长度 → 长度不变且全 null
  const values = [1, 2, 3];
  assertAllNull(sma(values, 5), 3, "sma-period");
  assertAllNull(ema(values, 5), 3, "ema-period");
  assertAllNull(rsi(values, 5), 3, "rsi-period");
  assertAllNull(roc(values, 5), 3, "roc-period");
  assertAllNull(stdev(values, 5), 3, "stdev-period");
  assertAllNull(zscore(values, 5), 3, "zscore-period");
  assertAllNull(highest(values, 5), 3, "highest-period");
  assertAllNull(lowest(values, 5), 3, "lowest-period");
  assertAllNull(atr(BARS, 9), BARS.length, "atr-period");
  const tooLong = macd(values, 5, 9, 3);
  assertAllNull(tooLong.dif, 3, "dif-period");
  assertAllNull(tooLong.dea, 3, "dea-period");
  assertAllNull(tooLong.hist, 3, "hist-period");
  const shortBoll = boll(values, 9);
  for (const field of ["mid", "upper", "lower", "width"]) assertAllNull(shortBoll[field], 3, `boll.${field}`);

  // period 为 0 或负数 → 全 null
  assertAllNull(sma(values, 0), 3, "sma-0");
  assertAllNull(ema(values, -2), 3, "ema-negative");
  assertAllNull(rsi(values, 0), 3, "rsi-0");
  assertAllNull(roc(values, 0), 3, "roc-0");
  assertAllNull(stdev(values, 0), 3, "stdev-0");
  assertAllNull(zscore(values, -3), 3, "zscore-negative");
  assertAllNull(highest(values, 0), 3, "highest-0");
  assertAllNull(lowest(values, -1), 3, "lowest-negative");
});

test("输入全 null 时输出全 null", () => {
  const values = [null, null, null, null, null];
  assertAllNull(sma(values, 2), 5, "sma");
  assertAllNull(ema(values, 2), 5, "ema");
  assertAllNull(rsi(values, 2), 5, "rsi");
  assertAllNull(roc(values, 2), 5, "roc");
  assertAllNull(stdev(values, 2), 5, "stdev");
  assertAllNull(zscore(values, 2), 5, "zscore");
  assertAllNull(highest(values, 2), 5, "highest");
  assertAllNull(lowest(values, 2), 5, "lowest");

  const { dif, dea, hist } = macd(values, 2, 3, 2);
  assertAllNull(dif, 5, "dif");
  assertAllNull(dea, 5, "dea");
  assertAllNull(hist, 5, "hist");

  const band = boll(values, 2);
  for (const field of ["mid", "upper", "lower", "width"]) assertAllNull(band[field], 5, `boll.${field}`);

  assertAllNull(trueRange([null, null]), 2, "tr-null");
  assertAllNull(atr([null, null], 2), 2, "atr-null");
});

test("crossOver / crossUnder：首值、相等值不算穿越", () => {
  // 上穿：pre 2 < 3、cur 4 > 3
  assert.deepEqual(crossOver([1, 2, 4, 4, 3], [3, 3, 3, 3, 3]), [false, false, true, false, false]);
  // 下穿：pre 4 > 3、cur 2 < 3
  assert.deepEqual(crossUnder([4, 4, 2, 2], [3, 3, 3, 3]), [false, false, true, false]);

  // 全程相等：任何位置都不算穿越
  assert.deepEqual(crossOver([2, 2, 2], [2, 2, 2]), [false, false, false]);
  assert.deepEqual(crossUnder([2, 2, 2], [2, 2, 2]), [false, false, false]);

  // 碰线后继续向上：上一位置相等，按“相等不算穿越”判定为 false
  assert.deepEqual(crossOver([1, 2, 3], [2, 2, 2]), [false, false, false]);

  // 首值恒为 false
  assert.deepEqual(crossOver([9, 9], [1, 2]), [false, false]);
  assert.deepEqual(crossUnder([1, 1], [9, 8]), [false, false]);

  // null 不参与穿越判断
  assert.deepEqual(crossOver([1, null, 3], [2, 2, 2]), [false, false, false]);
  assert.deepEqual(crossUnder([4, null, 1], [3, 3, 3]), [false, false, false]);

  // 长度取两个输入中较短者
  assert.equal(crossOver([1, 2, 3], [3, 3]).length, 2);
});

test("addIndicators：返回键齐全且长度对齐", () => {
  const bars = Array.from({ length: 40 }, (_, i) => {
    const close = 100 + Math.sin(i / 5) * 8 + i * 0.2;
    return { high: close + 1.2, low: close - 1.5, close };
  });
  const out = addIndicators(bars, {
    ma5: { type: "sma", period: 5 },
    ema9: { type: "ema", period: 9 },
    rsi6: { type: "rsi", period: 6 },
    ret2: { type: "roc", period: 2 },
    sd5: { type: "stdev", period: 5 },
    z5: { type: "zscore", period: 5 },
    hi4: { type: "highest", period: 4 },
    lo4: { type: "lowest", period: 4 },
    atr3: { type: "atr", period: 3 },
    tr: { type: "tr" },
    macd: { type: "macd", fast: 3, slow: 6, signal: 3 },
    boll: { type: "boll", period: 5, k: 2 },
    unknown: { type: "nope" },
  });

  const expectedKeys = [
    "ma5",
    "ema9",
    "rsi6",
    "ret2",
    "sd5",
    "z5",
    "hi4",
    "lo4",
    "atr3",
    "tr",
    "macd.dif",
    "macd.dea",
    "macd.hist",
    "boll.mid",
    "boll.upper",
    "boll.lower",
    "boll.width",
    "unknown",
  ];
  assert.deepEqual(Object.keys(out).sort(), expectedKeys.slice().sort());
  for (const key of expectedKeys) {
    assertSeries(out[key], bars.length, key);
  }

  // 指标值与直接调用对应函数的结果一致
  const closes = bars.map((bar) => bar.close);
  assert.deepEqual(out.ma5, sma(closes, 5));
  assert.equal(out.macd, undefined, "多值指标按 name.字段 展开，不保留对象键");
  assert.deepEqual(out["macd.dif"], macd(closes, 3, 6, 3).dif);
  assert.deepEqual(out["boll.mid"], boll(closes, 5, 2).mid);

  // 预热期与未知类型
  assert.deepEqual(out.ma5.slice(0, 4), [null, null, null, null]);
  assert.deepEqual(out.unknown, new Array(bars.length).fill(null));

  // spec.source 可指定价格列
  const byHigh = addIndicators(bars, { hi: { type: "sma", period: 3, source: "high" } });
  assert.deepEqual(byHigh.hi, sma(bars.map((bar) => bar.high), 3));
});
