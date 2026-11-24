/**
 * 组合风控测试（纯函数，不联网）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyRisk, annualizedVol, correlation, DEFAULT_RISK, riskRules } from "../quant/risk.mjs";

/** 生成一段确定性的价格序列 */
function seriesFrom(closes) {
  return { close: closes, open: closes, high: closes, low: closes, volume: closes.map(() => 1000), amount: closes.map(() => 1e7) };
}

/** 稳定上涨、低波动的序列 */
function steadySeries(n, start, drift, vol) {
  const out = [start];
  for (let i = 1; i < n; i += 1) {
    out.push(out[i - 1] * (1 + drift + (i % 3 === 0 ? vol : -vol / 2)));
  }
  return seriesFrom(out);
}

function makeUniverse(count, n = 80) {
  const seriesMap = {};
  const idxMap = {};
  const industryMap = {};
  const weights = {};
  for (let i = 0; i < count; i += 1) {
    const secid = "1." + (600000 + i);
    seriesMap[secid] = steadySeries(n, 10 + i, 0.002, 0.004);
    idxMap[secid] = n - 1;
    industryMap[secid] = "行业" + (i % 3);
    weights[secid] = 1 / count;
  }
  return { seriesMap, idxMap, industryMap, weights };
}

test("缺省配置：走 DEFAULT_RISK（单票/持仓数/行业上限仍然生效）", () => {
  const u = makeUniverse(6);
  const res = applyRisk({ weights: u.weights, risk: {}, seriesMap: u.seriesMap, idxMap: u.idxMap, industryMap: u.industryMap });
  // DEFAULT_RISK 的 maxWeight/maxPositions/industryCap 仍然生效，这是预期行为
  assert.ok(res.weights);
  const sum = Object.values(res.weights).reduce((a, b) => a + b, 0);
  assert.ok(sum <= 1 + 1e-9);
  assert.ok(res.stats.positions > 0);
});

test("单票上限：超限权重被压到上限", () => {
  const u = makeUniverse(4);
  const weights = Object.fromEntries(Object.keys(u.weights).map((s, i) => [s, i === 0 ? 0.7 : 0.1]));
  const res = applyRisk({
    weights, risk: { maxWeight: 0.25, maxPositions: 10, industryCap: 1 },
    seriesMap: u.seriesMap, idxMap: u.idxMap, industryMap: u.industryMap,
  });
  const values = Object.values(res.weights);
  assert.ok(Math.max(...values) <= 0.25 + 1e-9, "最大权重 " + Math.max(...values));
  assert.ok(res.adjustments.some((a) => a.type === "maxWeight"));
});

test("持仓数上限：只保留权重最高的 N 只", () => {
  const u = makeUniverse(8);
  const weights = {};
  Object.keys(u.weights).forEach((s, i) => { weights[s] = 0.1 * (i + 1); });
  const res = applyRisk({
    weights, risk: { maxPositions: 3, maxWeight: 1, industryCap: 1 },
    seriesMap: u.seriesMap, idxMap: u.idxMap, industryMap: u.industryMap,
  });
  assert.equal(Object.keys(res.weights).length, 3);
  assert.ok(res.adjustments.some((a) => a.type === "maxPositions"));
});

test("行业上限：同行业总权重被压缩到上限", () => {
  const u = makeUniverse(6);
  // 全部塞进同一个行业
  const industryMap = {};
  const weights = {};
  Object.keys(u.weights).forEach((s, i) => { industryMap[s] = "银行"; weights[s] = 1 / 6; });
  const res = applyRisk({
    weights, risk: { industryCap: 0.3, maxWeight: 1, maxPositions: 10 },
    seriesMap: u.seriesMap, idxMap: u.idxMap, industryMap,
  });
  const bankWeight = res.stats.industries.find((x) => x.name === "银行").weight;
  assert.ok(bankWeight <= 0.3001, "行业权重 " + bankWeight);
  const total = Object.values(res.weights).reduce((a, b) => a + b, 0);
  assert.ok(total <= 0.3001, "总权重应同步下降，实际 " + total);
  assert.ok(res.adjustments.some((a) => a.type === "industryCap"));
});

test("波动率目标：高波动组合被整体缩放", () => {
  const u = makeUniverse(4);
  // 人为放大波动
  for (const secid of Object.keys(u.seriesMap)) {
    const closes = u.seriesMap[secid].close;
    const wild = closes.map((c, i) => c * (1 + (i % 2 === 0 ? 0.05 : -0.05)));
    u.seriesMap[secid] = seriesFrom(wild);
  }
  const res = applyRisk({
    weights: u.weights, risk: { targetVol: 0.1, maxWeight: 1, maxPositions: 10, industryCap: 1 },
    seriesMap: u.seriesMap, idxMap: u.idxMap, industryMap: u.industryMap,
  });
  const total = Object.values(res.weights).reduce((a, b) => a + b, 0);
  assert.ok(total < 1 - 1e-6, "总权重应被缩放，实际 " + total);
  assert.ok(res.adjustments.some((a) => a.type === "targetVol"));
  assert.ok(res.stats.estimatedVol > 0);
});

test("相关性上限：高度同涨同跌的标的被剔除", () => {
  const n = 90;
  const base = [];
  let price = 10;
  for (let i = 0; i < n; i += 1) {
    price *= 1 + (i % 4 === 0 ? 0.02 : -0.01);
    base.push(price);
  }
  const seriesMap = {
    "1.600001": seriesFrom(base.slice()),
    "1.600002": seriesFrom(base.map((p) => p * 1.0005)), // 几乎完全相关
    "1.600003": seriesFrom(base.slice().reverse()),       // 负相关
  };
  const idxMap = { "1.600001": n - 1, "1.600002": n - 1, "1.600003": n - 1 };
  const res = applyRisk({
    weights: { "1.600001": 0.3, "1.600002": 0.3, "1.600003": 0.2 },
    risk: { corrCap: 0.9, maxWeight: 1, maxPositions: 10, industryCap: 1, corrLookback: 60 },
    seriesMap, idxMap, industryMap: {},
  });
  const kept = Object.keys(res.weights);
  assert.ok(!(kept.includes("1.600001") && kept.includes("1.600002")), "两只高相关标的不能同时保留：" + kept.join(","));
  assert.ok(res.adjustments.some((a) => a.type === "corrCap"));
});

test("回撤熔断：触及阈值后敞口按比例下降", () => {
  const u = makeUniverse(4);
  const applied = applyRisk({
    weights: u.weights, risk: { maxDrawdown: 0.1, drawdownScale: 0.5, maxWeight: 1, maxPositions: 10, industryCap: 1 },
    seriesMap: u.seriesMap, idxMap: u.idxMap, industryMap: u.industryMap,
    equity: 85000, peakEquity: 100000,
  });
  const total = Object.values(applied.weights).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - 0.5) < 1e-6, "敞口应降到 50%，实际 " + total);
  assert.ok(applied.adjustments.some((a) => a.type === "drawdownBreaker"));
});

test("回撤未触发时不做任何缩放", () => {
  const u = makeUniverse(4);
  const res = applyRisk({
    weights: u.weights, risk: { maxDrawdown: 0.2, drawdownScale: 0.5, maxWeight: 1, maxPositions: 10, industryCap: 1 },
    seriesMap: u.seriesMap, idxMap: u.idxMap, industryMap: u.industryMap,
    equity: 95000, peakEquity: 100000,
  });
  const total = Object.values(res.weights).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - 1) < 1e-6);
  assert.ok(!res.adjustments.some((a) => a.type === "drawdownBreaker"));
});

test("停牌标的（idx=-1）被剔除；空权重安全返回", () => {
  const u = makeUniverse(3);
  u.idxMap["1.600001"] = -1;
  const res = applyRisk({
    weights: u.weights, risk: { maxWeight: 1, maxPositions: 10, industryCap: 1 },
    seriesMap: u.seriesMap, idxMap: u.idxMap, industryMap: u.industryMap,
  });
  assert.ok(!("1.600001" in res.weights));
  const empty = applyRisk({ weights: {}, risk: {}, seriesMap: {}, idxMap: {}, industryMap: {} });
  assert.equal(empty.stats.positions, 0);
  assert.equal(empty.stats.grossExposure, 0);
  assert.deepEqual(empty.adjustments, []);
});

test("所有输出权重非负且总和不超过 1", () => {
  const u = makeUniverse(12);
  const weights = {};
  Object.keys(u.weights).forEach((s) => { weights[s] = 0.4; });
  const res = applyRisk({
    weights,
    risk: { maxWeight: 0.2, maxPositions: 8, industryCap: 0.4, targetVol: 0.2, corrCap: 0.95, maxDrawdown: 0.15, drawdownScale: 0.5 },
    seriesMap: u.seriesMap, idxMap: u.idxMap, industryMap: u.industryMap,
    equity: 80000, peakEquity: 100000,
  });
  const values = Object.values(res.weights);
  assert.ok(values.every((v) => v > 0 && Number.isFinite(v)));
  assert.ok(values.reduce((a, b) => a + b, 0) <= 1 + 1e-9);
});

test("annualizedVol / correlation 的边界", () => {
  assert.equal(annualizedVol(null, 10), null);
  assert.equal(annualizedVol(seriesFrom([1, 2, 3]), 2), null, "样本不足应返回 null");
  const flat = seriesFrom(new Array(40).fill(10));
  assert.equal(annualizedVol(flat, 39, 20), 0, "价格不变时波动为 0");
  assert.equal(correlation([1, 2, 3], [1, 2, 3]), null, "样本少于 10 返回 null");
  const a = Array.from({ length: 40 }, (_, i) => (i % 2 ? 0.01 : -0.01));
  const b = Array.from({ length: 40 }, (_, i) => (i % 2 ? 0.02 : -0.02));
  assert.ok(Math.abs(correlation(a, b) - 1) < 1e-9, "完全同向应接近 1");
  assert.ok(Math.abs(correlation(a, b.slice().reverse()) + 1) < 1e-9, "完全反向应接近 -1");
});

test("riskRules 暴露的规则与默认值一致", () => {
  const rules = riskRules();
  assert.ok(rules.length >= 6);
  for (const r of rules) {
    assert.ok(r.key in DEFAULT_RISK, "规则 " + r.key + " 不在默认配置里");
  }
});
