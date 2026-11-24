import test from "node:test";
import assert from "node:assert/strict";

import {
  factorTypes,
  factorValue,
  crossSection,
  winsorize,
  zscore,
  rankNormalize,
  normalizeFactor,
  combineFactors,
  selectTop,
} from "../quant/factors.mjs";
import { rsi as indicatorRsi } from "../quant/indicators.mjs";

// 断言单个取值：只能是 null 或有限数字
function assertValue(value, label = "") {
  const ok = value === null || (typeof value === "number" && Number.isFinite(value));
  assert.ok(ok, `${label} 出现非法值：${String(value)}`);
}

// 断言一维结果：数组、长度对齐、元素只能是 null 或有限数字
function assertSeries(series, length, label = "") {
  assert.ok(Array.isArray(series), `${label} 应返回数组`);
  assert.equal(series.length, length, `${label} 长度应为 ${length}`);
  for (let i = 0; i < series.length; i += 1) assertValue(series[i], `${label}[${i}]`);
}

// 断言数组逐项近似相等（null 必须一致）
function assertClose(actual, expected, eps = 1e-9, label = "") {
  assertSeries(actual, expected.length, label);
  for (let i = 0; i < expected.length; i += 1) {
    const target = expected[i];
    const got = actual[i];
    if (target === null) {
      assert.equal(got, null, `${label}[${i}] 应为 null，实际 ${String(got)}`);
    } else {
      assert.ok(typeof got === "number", `${label}[${i}] 应为数字，实际 ${String(got)}`);
      assert.ok(Math.abs(got - target) <= eps, `${label}[${i}] 期望 ${target}，实际 ${got}`);
    }
  }
}

// 生成指定长度的全 null 序列
function nullSeries(length) {
  return new Array(length).fill(null);
}

test("factorTypes：6 个内置因子的元信息完整", () => {
  const types = factorTypes();
  assert.equal(types.length, 6);
  assert.deepEqual(
    types.map((item) => item.key),
    ["momentum", "reversal", "volatility", "liquidity", "ma_distance", "rsi"]
  );
  for (const item of types) {
    assert.equal(typeof item.label, "string");
    assert.ok(item.label.length > 0, `${item.key} 缺少中文标签`);
    assert.equal(typeof item.description, "string");
    assert.ok(item.description.length > 0, `${item.key} 缺少描述`);
    assert.equal(Number.isInteger(item.defaultWindow), true, `${item.key} defaultWindow 应为整数`);
    assert.equal(Number.isInteger(item.minWindow), true, `${item.key} minWindow 应为整数`);
    assert.equal(Number.isInteger(item.maxWindow), true, `${item.key} maxWindow 应为整数`);
    assert.ok(item.minWindow <= item.defaultWindow && item.defaultWindow <= item.maxWindow);
    assert.equal(item.needsExternal, false, `${item.key} 不需要外部字段`);
  }
  assert.equal(types.find((item) => item.key === "volatility").defaultWindow, 20);
  assert.equal(types.find((item) => item.key === "rsi").defaultWindow, 14);
  // 返回副本：外部修改不会污染库内元信息
  types.find((item) => item.key === "momentum").defaultWindow = 1;
  assert.equal(factorTypes().find((item) => item.key === "momentum").defaultWindow, 20);
});

test("momentum：累计涨幅手算值", () => {
  const series = { close: [10, 11, 12, 13, 14, 15] };
  // 15/12-1 = 0.25
  assertClose([factorValue({ type: "momentum", window: 3 }, series, 5)], [0.25], 1e-12, "momentum-i5");
  // 13/10-1 = 0.3
  assertClose([factorValue({ type: "momentum", window: 3 }, series, 3)], [0.3], 1e-12, "momentum-i3");
  // window=1 时即单日收益 11/10-1
  assertClose([factorValue({ type: "momentum", window: 1 }, series, 1)], [0.1], 1e-12, "momentum-w1");
  // i - window < 0：窗口不完整
  assert.equal(factorValue({ type: "momentum", window: 3 }, series, 2), null);
  // 缺省窗口取 defaultWindow = 20：25/5-1 = 4
  const long = { close: Array.from({ length: 25 }, (_, i) => i + 1) };
  assertClose([factorValue({ type: "momentum" }, long, 24)], [4], 1e-12, "momentum-default");
  assert.equal(factorValue({ type: "momentum" }, long, 19), null, "i-20 为负时应为 null");
  // 显式 window 覆盖默认值：25/15-1
  assertClose([factorValue({ type: "momentum", window: 10 }, long, 24)], [2 / 3], 1e-12, "momentum-override");
  // 小数窗口向下取整：等价于 window=2 → 15/13-1
  assertClose([factorValue({ type: "momentum", window: 2.9 }, series, 5)], [15 / 13 - 1], 1e-12, "momentum-floor");
});

test("reversal：反转因子是动量的相反数", () => {
  const series = { close: [10, 11, 12, 13, 14, 15] };
  assertClose([factorValue({ type: "reversal", window: 3 }, series, 5)], [-0.25], 1e-12, "reversal-i5");
  // 默认窗口 5：-(25/20-1) = -0.25
  const long = { close: Array.from({ length: 25 }, (_, i) => i + 1) };
  assertClose([factorValue({ type: "reversal" }, long, 24)], [-0.25], 1e-12, "reversal-default");
  // 与 momentum 逐点互为相反数，缺失位置保持一致
  for (let i = 0; i <= 5; i += 1) {
    const momentum = factorValue({ type: "momentum", window: 2 }, series, i);
    const reversal = factorValue({ type: "reversal", window: 2 }, series, i);
    if (momentum === null) assert.equal(reversal, null, `reversal[${i}] 应为 null`);
    else assertClose([reversal], [-momentum], 1e-12, `reversal[${i}]`);
  }
});

test("volatility：日收益恒定时波动为 0", () => {
  // 日收益恒为 100%（1→2→4→8→16），样本标准差恰为 0
  assert.equal(factorValue({ type: "volatility", window: 4 }, { close: [1, 2, 4, 8, 16] }, 4), 0);
  // 日收益恒定 +1%：只剩浮点误差
  const growth = Array.from({ length: 6 }, (_, i) => 100 * 1.01 ** i);
  const value = factorValue({ type: "volatility", window: 5 }, { close: growth }, 5);
  assert.ok(value !== null && Math.abs(value) < 1e-12, `恒涨序列波动应约为 0，实际 ${String(value)}`);
  // 单个日收益无法估计样本标准差
  assert.equal(factorValue({ type: "volatility", window: 1 }, { close: [1, 2, 3] }, 2), null);
});

test("volatility：交替涨跌手算年化波动", () => {
  // 日收益依次 +1%、-1%、+1%、-1%；样本方差 = 4*0.0001/3，再 ×√252 年化
  const returns = [0.01, -0.01, 0.01, -0.01];
  const close = [100];
  for (const one of returns) close.push(close[close.length - 1] * (1 + one));
  const value = factorValue({ type: "volatility", window: 4 }, { close }, 4);
  assertClose([value], [Math.sqrt((0.0004 * 252) / 3)], 1e-9, "volatility-alt");
  assert.ok(value > 0, "交替涨跌的波动应大于 0");
  // 窗口内出现缺口 → null
  const gapped = { close: [100, 101, null, 102, 103] };
  assert.equal(factorValue({ type: "volatility", window: 3 }, gapped, 4), null);
});

test("liquidity：成交额均值取 log10", () => {
  // 均值 1000 → log10 = 3
  assertClose(
    [factorValue({ type: "liquidity", window: 2 }, { amount: [1000, 1000, 1000] }, 2)],
    [3],
    1e-12,
    "liquidity-const"
  );
  // 窗口内部分为 0，但均值 (1000+2000+0)/3 = 1000 > 0 时仍用成交额
  assertClose(
    [factorValue({ type: "liquidity", window: 3 }, { amount: [0, 1000, 2000, 0] }, 3)],
    [3],
    1e-12,
    "liquidity-zero-mix"
  );
  // 缺省窗口 20：成交额恒为 1e6 → log10 = 6
  const amount = new Array(25).fill(1e6);
  assertClose([factorValue({ type: "liquidity" }, { amount }, 24)], [6], 1e-12, "liquidity-default");
});

test("liquidity：成交额全 0 退化成交量，都不可用返回 null", () => {
  const volume = [200, 200, 200, 200];
  // 成交额全 0 → 用成交量均值 200
  assertClose(
    [factorValue({ type: "liquidity", window: 3 }, { amount: [0, 0, 0, 0], volume }, 3)],
    [Math.log10(200)],
    1e-12,
    "liquidity-volume-fallback"
  );
  // 两者都全 0 → 无法取 log10
  assert.equal(
    factorValue({ type: "liquidity", window: 3 }, { amount: [0, 0, 0, 0], volume: [0, 0, 0, 0] }, 3),
    null
  );
  // 完全没有成交额字段 → 直接用成交量
  assertClose(
    [factorValue({ type: "liquidity", window: 2 }, { volume: [300, 300, 300] }, 2)],
    [Math.log10(300)],
    1e-12,
    "liquidity-only-volume"
  );
  // 两个字段都缺失 → null
  assert.equal(factorValue({ type: "liquidity", window: 2 }, { close: [1, 1, 1] }, 2), null);
  // 成交额窗口含缺口 → 退化到成交量
  assert.equal(
    factorValue({ type: "liquidity", window: 3 }, { amount: [0, null, 0, 0], volume: [100, 100, 100, 100] }, 3),
    2
  );
});

test("ma_distance：相对均线的乖离手算值", () => {
  const series = { close: [10, 20, 30, 40] };
  // SMA(30,40) = 35 → 40/35-1
  assertClose([factorValue({ type: "ma_distance", window: 2 }, series, 3)], [40 / 35 - 1], 1e-12, "ma-2");
  // SMA(20,30,40) = 30 → 40/30-1
  assertClose([factorValue({ type: "ma_distance", window: 3 }, series, 3)], [40 / 30 - 1], 1e-12, "ma-3");
  // 均线为 0 → 相对偏离无定义
  assert.equal(factorValue({ type: "ma_distance", window: 2 }, { close: [-1, 1, -1] }, 2), null);
  // 窗口内缺失 → null
  assert.equal(factorValue({ type: "ma_distance", window: 2 }, { close: [10, null, 40] }, 2), null);
  // 缺省窗口 20：SMA(6..25) = 15.5 → 25/15.5-1
  const long = { close: Array.from({ length: 25 }, (_, i) => i + 1) };
  assertClose([factorValue({ type: "ma_distance" }, long, 24)], [25 / 15.5 - 1], 1e-12, "ma-default");
});

test("rsi：RSI 映射到 (rsi-50)/50", () => {
  const series = { close: [10, 11, 10, 11, 10] };
  // Wilder RSI(2) 依次为 50、75、37.5
  assert.equal(factorValue({ type: "rsi", window: 2 }, series, 2), 0);
  assertClose([factorValue({ type: "rsi", window: 2 }, series, 3)], [0.5], 1e-12, "rsi-75");
  assertClose([factorValue({ type: "rsi", window: 2 }, series, 4)], [-0.25], 1e-12, "rsi-37.5");
  // 预热不足
  assert.equal(factorValue({ type: "rsi", window: 2 }, series, 1), null);
  // 与 indicators.rsi 口径一致
  const closes = [10, 11, 10, 11, 10, 11, 10];
  const line = indicatorRsi(closes, 3);
  for (let i = 0; i < closes.length; i += 1) {
    const got = factorValue({ type: "rsi", window: 3 }, { close: closes }, i);
    if (line[i] === null) assert.equal(got, null, `rsi[${i}] 应为 null`);
    else assertClose([got], [(line[i] - 50) / 50], 1e-12, `rsi[${i}]`);
  }
  // 缺省窗口 14：单边上涨 → RSI 100 → 1；i=13 时预热不足
  const long = { close: Array.from({ length: 25 }, (_, i) => i + 1) };
  assert.equal(factorValue({ type: "rsi" }, long, 14), 1);
  assert.equal(factorValue({ type: "rsi" }, long, 13), null);
});

test("factorValue：窗口不足、下标越界、series 缺字段都是 null", () => {
  const series = { close: [1, 2, 3, 4, 5, 6] };
  const keys = factorTypes().map((item) => item.key);
  for (const key of keys) {
    assert.equal(factorValue({ type: key, window: 10 }, series, 5), null, `${key} 窗口过大`);
    assert.equal(factorValue({ type: key, window: 2 }, series, 0), null, `${key} i=0`);
    assert.equal(factorValue({ type: key, window: 1 }, series, 0), null, `${key} i=0 window=1`);
    assert.equal(factorValue({ type: key, window: 2 }, series, 6), null, `${key} i 等于长度`);
    assert.equal(factorValue({ type: key, window: 2 }, series, 99), null, `${key} i 越界`);
    assert.equal(factorValue({ type: key, window: 2 }, series, -1), null, `${key} i 为负`);
    assert.equal(factorValue({ type: key, window: 2 }, series, 1.5), null, `${key} i 非整数`);
    assert.equal(factorValue({ type: key, window: 2 }, series, undefined), null, `${key} i 缺失`);
    assert.equal(factorValue({ type: key }, {}, 5), null, `${key} series 缺字段`);
    assert.equal(factorValue({ type: key }, { close: nullSeries(6) }, 5), null, `${key} 全 null`);
    assert.equal(factorValue({ type: key }, null, 5), null, `${key} series 为 null`);
  }
  // 未知类型、非法 spec、非法 series
  assert.equal(factorValue({ type: "unknown_factor" }, series, 5), null);
  assert.equal(factorValue({}, series, 5), null);
  assert.equal(factorValue({ type: 123 }, series, 5), null);
  assert.equal(factorValue(null, series, 5), null);
  assert.equal(factorValue({ type: "momentum" }, "close", 5), null);
  // 非法窗口（0、负数、NaN、字符串、Infinity）
  for (const window of [0, -2, NaN, "3", Infinity]) {
    assert.equal(factorValue({ type: "momentum", window }, series, 5), null, `window=${String(window)}`);
  }
});

test("factorValue：外部字段（marketCap/pe/pb）可直接取值", () => {
  const series = {
    close: [10, 11, 12],
    marketCap: 1.2e10,
    pe: 18.5,
    pb: 2.1,
    peHistory: [10, 20, null],
  };
  // 外部标量与下标无关，整个横截面共用
  assert.equal(factorValue({ type: "marketCap" }, series, 0), 1.2e10);
  assert.equal(factorValue({ type: "pe" }, series, 99), 18.5);
  assert.equal(factorValue({ type: "pb" }, series, 2), 2.1);
  // 忽略大小写命中驼峰字段
  assert.equal(factorValue({ type: "marketcap" }, series, 0), 1.2e10);
  // spec.field 显式指定外部字段
  assert.equal(factorValue({ type: "someExternal", field: "pe" }, series, 0), 18.5);
  // 外部序列按 i 取值，缺口或越界为 null
  assert.equal(factorValue({ type: "peHistory", window: 3 }, series, 1), 20);
  assert.equal(factorValue({ type: "peHistory" }, series, 2), null);
  assert.equal(factorValue({ type: "peHistory" }, series, 3), null);
  // 未登记的外部字段
  assert.equal(factorValue({ type: "roe" }, series, 0), null);
});

test("crossSection：保留原始 secid，非法条目为 null", () => {
  const good = { close: [10, 11, 12, 13, 14, 15] };
  const flat = { close: [1, 1, 1, 1, 1, 1] };
  const entries = [
    { secid: "600000.SH", series: good, i: 5 },
    { secid: "000001.SZ", series: flat, i: 5 },
    { secid: "300750.SZ", series: null, i: 5 },
    { secid: "BAD-IDX", series: good, i: 1.5 },
    { secid: "NO-IDX", series: good },
    { secid: 42, series: flat, i: 5 },
    null,
    { series: flat, i: 5 },
  ];
  const result = crossSection({ type: "momentum", window: 3 }, entries);
  assert.ok(result instanceof Map);
  assert.deepEqual([...result.keys()], ["600000.SH", "000001.SZ", "300750.SZ", "BAD-IDX", "NO-IDX", 42]);
  assertClose([result.get("600000.SH")], [0.25], 1e-12, "cross-good");
  assert.equal(result.get("000001.SZ"), 0);
  assert.equal(result.get("300750.SZ"), null);
  assert.equal(result.get("BAD-IDX"), null);
  assert.equal(result.get("NO-IDX"), null);
  assert.equal(result.get(42), 0);
  // 重复 secid 后者覆盖前者
  const duplicated = crossSection({ type: "momentum", window: 1 }, [
    { secid: "A", series: good, i: 5 },
    { secid: "A", series: flat, i: 5 },
  ]);
  assert.equal(duplicated.get("A"), 0);
  // 非数组 entries 返回空 Map
  assert.equal(crossSection({ type: "momentum" }, null).size, 0);
  assert.equal(crossSection({ type: "momentum" }, "entries").size, 0);
});

test("winsorize：极端值截断到分位边界", () => {
  const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 100];
  // p=0.1 → 1*0.1+2*0.9 = 1.9；p=0.9 → 9*0.9+100*0.1 = 18.1
  const clipped = winsorize(values, 0.1, 0.9);
  assertClose(clipped, [1.9, 2, 3, 4, 5, 6, 7, 8, 9, 18.1], 1e-12, "winsor-basic");
  assert.notStrictEqual(clipped, values, "应返回新数组");
  assert.equal(clipped.length, values.length);
  // 缺失保持 null，分位只在有效值上计算
  assertClose(winsorize([null, 1, 2, 3, 100], 0.1, 0.9), [null, 1.3, 2, 3, 70.9], 1e-12, "winsor-null");
  // 默认分位 0.01 / 0.99
  assertClose(winsorize(values), [1.09, 2, 3, 4, 5, 6, 7, 8, 9, 91.81], 1e-12, "winsor-default");
  // 有效值不足 3 个：原值副本
  assert.deepEqual(winsorize([1, null, 100], 0.1, 0.9), [1, null, 100]);
  // lower >= upper：原值副本
  assert.deepEqual(winsorize([1, 2, 3, 4], 0.9, 0.1), [1, 2, 3, 4]);
  assert.deepEqual(winsorize([1, 2, 3, 4], 0.5, 0.5), [1, 2, 3, 4]);
  // 非数组 / 空数组
  assert.deepEqual(winsorize(null), []);
  assert.deepEqual(winsorize([]), []);
});

test("zscore：按均值与样本标准差归一化，σ=0 输出 0", () => {
  // 均值 3，样本标准差 √2.5
  assertClose(
    zscore([1, 2, 3, 4, 5]),
    [-1.2649110640673518, -0.6324555320336759, 0, 0.6324555320336759, 1.2649110640673518],
    1e-12,
    "zscore-basic"
  );
  // 缺失不参与统计，输出保持 null
  assertClose(zscore([null, 2, 4, 6]), [null, -1, 0, 1], 1e-12, "zscore-null");
  // σ=0：全等值 → 有效位置全 0
  assert.deepEqual(zscore([5, 5, 5]), [0, 0, 0]);
  // 只有一个有效值：没有离散度可言，输出 0
  assert.deepEqual(zscore([null, 7, null]), [null, 0, null]);
  // 非有限值按缺失处理
  assertClose(zscore([1, NaN, 2]), [-0.7071067811865475, null, 0.7071067811865475], 1e-12, "zscore-nan");
  // 空输入
  assert.deepEqual(zscore([]), []);
  assert.deepEqual(zscore(null), []);
  assert.deepEqual(zscore([null, null]), [null, null]);
});

test("rankNormalize：分位归一与并列平均秩", () => {
  assert.deepEqual(rankNormalize([10, 20, 30, 40, 50]), [0, 0.25, 0.5, 0.75, 1]);
  assert.deepEqual(rankNormalize([50, 40, 30, 20, 10]), [1, 0.75, 0.5, 0.25, 0]);
  assert.deepEqual(rankNormalize([null, 10, 20]), [null, 0, 1]);
  // 并列取平均秩：两个 10 占第 1、2 名 → 1.5，归一为 (1.5-1)/3
  assert.deepEqual(rankNormalize([10, 10, 20, 30]), [1 / 6, 1 / 6, 2 / 3, 1]);
  assert.deepEqual(rankNormalize([1, 2, 2, 3]), [0, 0.5, 0.5, 1]);
  // 全部并列 → 全部 0.5
  assert.deepEqual(rankNormalize([5, 5, 5]), [0.5, 0.5, 0.5]);
  // 只有一个有效值
  assert.deepEqual(rankNormalize([7]), [0]);
  assert.deepEqual(rankNormalize([]), []);
  assert.deepEqual(rankNormalize([null, null]), [null, null]);
});

test("normalizeFactor：先缩尾再标准化，direction=-1 取反", () => {
  const values = [null, 1, 2, 3, 4, 5];
  assertClose(
    normalizeFactor(values),
    [null, -1.2649110640673518, -0.6324555320336759, 0, 0.6324555320336759, 1.2649110640673518],
    1e-12,
    "normalize-default"
  );
  // direction = -1：数值取反，null 保持 null
  assertClose(
    normalizeFactor(values, { direction: -1 }),
    [null, 1.2649110640673518, 0.6324555320336759, 0, -0.6324555320336759, -1.2649110640673518],
    1e-12,
    "normalize-flip"
  );
  // rank 方法 + 反向
  assert.deepEqual(normalizeFactor([10, 20, 30], { method: "rank" }), [0, 0.5, 1]);
  assert.deepEqual(normalizeFactor([10, 20, 30], { method: "rank", direction: -1 }), [0, -0.5, -1]);
  // 先 winsorize 再 zscore
  const raw = [1, 2, 3, 4, 100];
  const winsorized = winsorize(raw, 0.1, 0.9);
  assertClose(normalizeFactor(raw, { winsor: [0.1, 0.9] }), zscore(winsorized), 1e-12, "normalize-winsor");
  assert.notDeepEqual(normalizeFactor(raw, { winsor: [0.1, 0.9] }), zscore(raw));
  // 无效的 winsor 配置按“不缩尾”处理
  assertClose(normalizeFactor(raw, { winsor: [0.1] }), zscore(raw), 1e-12, "normalize-winsor-invalid");
  assert.deepEqual(normalizeFactor(null), []);
});

test("combineFactors：等权合成两个标准化因子", () => {
  const result = combineFactors(
    { momentum: [1, 2, 3], volatility: [3, 2, 1] },
    { momentum: 1, volatility: 1 }
  );
  assert.deepEqual(result.usedFactors, ["momentum", "volatility"]);
  assert.deepEqual(result.coverage, [1, 1, 1]);
  // 两列 z 分数分别为 [-1,0,1] 与 [1,0,-1]，等权平均后全 0
  assertClose(result.scores, [0, 0, 0], 1e-12, "combine-equal");
  // method: rank → 两个分位序列的均值
  const ranked = combineFactors({ a: [10, 20, 30], b: [10, 20, 30] }, { a: 1, b: 1 }, { method: "rank" });
  assertClose(ranked.scores, [0, 0.5, 1], 1e-12, "combine-rank");
});

test("combineFactors：部分缺失按覆盖率过滤", () => {
  const maps = { momentum: [1, 2, 3, null], volatility: [4, null, 6, 8] };
  const weights = { momentum: 1, volatility: 1 };
  // 默认 minCoverage = 0.6：单因子位置覆盖率 0.5 被过滤
  const strict = combineFactors(maps, weights);
  assert.deepEqual(strict.coverage, [1, 0.5, 1, 0.5]);
  assertClose([strict.scores[0]], [-1], 1e-12, "coverage-s0");
  assert.equal(strict.scores[1], null);
  assertClose([strict.scores[2]], [0.5], 1e-12, "coverage-s2");
  assert.equal(strict.scores[3], null);
  // 放宽阈值后单因子位置也参与（只除以实际参与权重）
  const loose = combineFactors(maps, weights, { minCoverage: 0.5 });
  assertClose([loose.scores[1]], [0], 1e-12, "coverage-loose-1");
  assertClose([loose.scores[3]], [1], 1e-12, "coverage-loose-3");
  assert.deepEqual(loose.coverage, [1, 0.5, 1, 0.5]);
  // 阈值高于 1：全部为 null，但覆盖率仍如实返回
  const impossible = combineFactors(maps, weights, { minCoverage: 1.1 });
  assert.deepEqual(impossible.scores, [null, null, null, null]);
  assert.deepEqual(impossible.coverage, [1, 0.5, 1, 0.5]);
});

test("combineFactors：零权重、未登记因子与退化输入", () => {
  const maps = { a: [1, 2, 3], b: [3, 2, 1], c: [1000, 2000, 3000] };
  const onlyA = combineFactors(maps, { a: 1 });
  assert.deepEqual(onlyA.usedFactors, ["a"]);
  assertClose(onlyA.scores, zscore([1, 2, 3]), 1e-12, "only-a");
  assert.deepEqual(onlyA.coverage, [1, 1, 1]);
  // b 权重为 0、c 未登记：都不参与，不拉低覆盖率
  const zeroB = combineFactors(maps, { a: 1, b: 0 });
  assert.deepEqual(zeroB.usedFactors, ["a"]);
  assertClose(zeroB.scores, onlyA.scores, 1e-12, "zero-b");
  assert.deepEqual(zeroB.coverage, [1, 1, 1]);
  // usedFactors 按权重降序
  const ordered = combineFactors(maps, { a: 1, b: 3, c: 2 });
  assert.deepEqual(ordered.usedFactors, ["b", "c", "a"]);
  // 空 factorMaps
  assert.deepEqual(combineFactors({}, {}), { scores: [], coverage: [], usedFactors: [] });
  assert.deepEqual(combineFactors(null, null), { scores: [], coverage: [], usedFactors: [] });
  // 全 0 权重：scores 全 null、coverage 全 0、无参与因子
  const allZero = combineFactors({ a: [1, 2] }, { a: 0 });
  assert.deepEqual(allZero.scores, [null, null]);
  assert.deepEqual(allZero.coverage, [0, 0]);
  assert.deepEqual(allZero.usedFactors, []);
  // weights 缺失
  assert.deepEqual(combineFactors({ a: [1, 2] }, undefined).scores, [null, null]);
  // weights 里有、factorMaps 里没有的因子：不参与，也不拉低覆盖率
  const ghost = combineFactors({ a: [1, 2, 3] }, { a: 1, ghost: 2 });
  assert.deepEqual(ghost.usedFactors, ["a"]);
  assertClose(ghost.scores, zscore([1, 2, 3]), 1e-12, "ghost");
  assert.deepEqual(ghost.coverage, [1, 1, 1]);
});

test("selectTop：并列、null、n 超界", () => {
  const scores = [3, null, 1, 3, 2, undefined, NaN, Infinity];
  // 并列按原下标升序：3 在 0、3；1 在 2；2 在 4
  assert.deepEqual(selectTop(scores, 10), [0, 3, 4, 2]);
  assert.deepEqual(selectTop(scores, 2), [0, 3]);
  assert.deepEqual(selectTop(scores, 0), []);
  assert.deepEqual(selectTop(scores, -3), []);
  // n 缺省 → 全部有效下标
  assert.deepEqual(selectTop([1, 2, 3]), [2, 1, 0]);
  // n 为小数向下取整
  assert.deepEqual(selectTop([1, 2, 3], 2.9), [2, 1]);
  // 并列排序：先按分数降序，再按下标升序
  assert.deepEqual(selectTop([1, 2, 2, 1], 4), [1, 2, 0, 3]);
  assert.deepEqual(selectTop([1, 2, 2, 1], 3), [1, 2, 0]);
  // 全 null / 空输入
  assert.deepEqual(selectTop([null, null], 2), []);
  assert.deepEqual(selectTop([], 3), []);
  assert.deepEqual(selectTop(null, 3), []);
});

test("全 null 序列：所有因子与标准化输出都是 null", () => {
  const length = 10;
  const blanks = nullSeries(length);
  const series = {
    open: blanks,
    high: blanks,
    low: blanks,
    close: blanks,
    volume: nullSeries(length),
    amount: nullSeries(length),
  };
  for (const meta of factorTypes()) {
    assert.equal(factorValue({ type: meta.key, window: 3 }, series, length - 1), null, `${meta.key} 全 null`);
  }
  assert.deepEqual(zscore(blanks), blanks);
  assert.deepEqual(rankNormalize(blanks), blanks);
  assert.deepEqual(winsorize(blanks), blanks);
  assert.deepEqual(normalizeFactor(blanks), blanks);
  const combined = combineFactors({ a: blanks, b: blanks }, { a: 1, b: 1 });
  assert.deepEqual(combined.scores, blanks);
  assert.deepEqual(combined.coverage, new Array(length).fill(0));
  assert.deepEqual(combined.usedFactors, ["a", "b"]);
});

test("输出契约：遍历所有入口都不产生 NaN/Infinity/undefined", () => {
  const closes = Array.from({ length: 30 }, (_, i) =>
    i % 7 === 3 ? null : 10 + Math.sin(i / 3) * 2 + i * 0.15
  );
  const amounts = Array.from({ length: 30 }, (_, i) =>
    i % 6 === 2 ? 0 : i % 9 === 5 ? null : 1e6 + i * 1000
  );
  const volumes = Array.from({ length: 30 }, (_, i) => (i % 6 === 2 ? 0 : 1e5 + i * 10));
  const series = { open: closes, high: closes, low: closes, close: closes, volume: volumes, amount: amounts };

  // 因子：多窗口 × 全下标范围（含越界）
  for (const meta of factorTypes()) {
    for (const window of [1, 2, 3, 20, 250]) {
      for (let i = -1; i <= 31; i += 1) {
        assertValue(factorValue({ type: meta.key, window }, series, i), `${meta.key}/${window}/${i}`);
      }
    }
    for (let i = 0; i <= 31; i += 1) {
      assertValue(factorValue({ type: meta.key }, series, i), `${meta.key}/默认窗口/${i}`);
    }
  }

  // 标准化链路
  const raw = [null, 3, -1, 7, 7, 100, 0.5, null, 2];
  const outputs = [
    winsorize(raw),
    winsorize(raw, 0.2, 0.8),
    zscore(raw),
    rankNormalize(raw),
    normalizeFactor(raw),
    normalizeFactor(raw, { method: "rank" }),
    normalizeFactor(raw, { method: "rank", direction: -1 }),
    normalizeFactor(raw, { winsor: [0.1, 0.9], direction: -1 }),
  ];
  for (const output of outputs) assertSeries(output, raw.length, "标准化");

  // 合成
  const combined = combineFactors(
    { a: raw, b: [1, null, 2, 3, 4, 5, 6, 7, 8] },
    { a: 1, b: 0.5 },
    { minCoverage: 0.5 }
  );
  assertSeries(combined.scores, raw.length, "combine.scores");
  assertSeries(combined.coverage, raw.length, "combine.coverage");
  for (const value of combined.coverage) {
    assert.ok(value >= 0 && value <= 1, `coverage 越界：${String(value)}`);
  }

  // 截面
  const board = crossSection({ type: "momentum", window: 3 }, [
    { secid: "A", series, i: 10 },
    { secid: "B", series, i: 29 },
    { secid: "C", series: null, i: 5 },
  ]);
  assert.equal(board.size, 3);
  for (const value of board.values()) assertValue(value, "crossSection");

  // 选股返回的下标必须落在原数组范围内
  for (const index of selectTop(combined.scores, 100)) {
    assert.ok(Number.isInteger(index) && index >= 0 && index < raw.length, `非法下标：${String(index)}`);
  }
});

test("纯函数：不修改传入的数组（冻结输入下不抛错）", () => {
  const values = Object.freeze([null, 5, 1, 9, 3, 100, 7]);
  const momentum = Object.freeze([1, 2, 3, 4]);
  const volatility = Object.freeze([4, 3, 2, 1]);
  const maps = Object.freeze({ momentum, volatility });
  const scores = Object.freeze([1, null, 3, 2]);
  const entry = Object.freeze({
    secid: "600000.SH",
    series: Object.freeze({ close: Object.freeze([1, 2, 3, 4]) }),
    i: 3,
  });
  assert.doesNotThrow(() => {
    winsorize(values, 0.1, 0.9);
    zscore(values);
    rankNormalize(values);
    normalizeFactor(values, { winsor: [0.1, 0.9], direction: -1 });
    combineFactors(maps, { momentum: 1, volatility: 1 });
    crossSection({ type: "momentum", window: 2 }, [entry]);
    selectTop(scores, 2);
  });
  assert.deepEqual(values, [null, 5, 1, 9, 3, 100, 7]);
  assert.deepEqual(volatility, [4, 3, 2, 1]);
});
