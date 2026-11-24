/**
 * 真实数据全链路验证：选股池 → 多因子 → 回测（含风控）→ 归因
 * 用法：node tests/manual/real-factor.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, listUniverse } from "../../quant/db.mjs";
import { ensureCalendar } from "../../quant/calendar.mjs";
import { ensureBarsMany } from "../../quant/sync.mjs";
import { syncPool, poolSnapshot, POOL_NAME } from "../../quant/pool.mjs";
import { screenPool } from "../../quant/screen.mjs";
import { runBacktest } from "../../quant/engine.mjs";
import { computeAttribution } from "../../quant/attribution.mjs";

const root = process.env.QUANT_DATA || fs.mkdtempSync(path.join(os.tmpdir(), "quant-factor-"));
fs.mkdirSync(root, { recursive: true });
const db = openDb(root);
const t0 = Date.now();
console.log("数据目录:", root);

const cal = await ensureCalendar(db);
console.log("日历:", cal.days, "天", cal.first, "→", cal.last);

const pool = await syncPool(db);
console.log("选股池:", pool.valid, "只有效 / 覆盖", pool.industries, "个行业");

const members = listUniverse(db, POOL_NAME).map((r) => r.secid);
console.log("同步行情:", members.length, "只（3 年）…");
const t1 = Date.now();
const fill = await ensureBarsMany(db, members, { years: 3 });
console.log("同步完成:", ((Date.now() - t1) / 1000).toFixed(1) + "s，失败", fill.failed || 0);
// 基准单独补，失败要显式报出来（东财限流时容易静默丢数据）
const { ensureBarsFor } = await import("../../quant/sync.mjs");
try {
  const bench = await ensureBarsFor(db, "1.000300", { years: 3 });
  console.log("基准 沪深300:", (bench.bars || []).length, "根 K 线");
} catch (err) {
  console.log("基准同步失败：", err.message);
}

const screen = screenPool(db, { topN: 10, lookback: 60 });
console.log("\n多因子选股 Top10（池内 " + screen.universe + " 只，跳过 " + screen.skipped + "）:");
for (const [i, r] of screen.rows.entries()) {
  console.log(
    "  " + String(i + 1).padStart(2) + ". " + (r.name + "          ").slice(0, 10) +
    " 得分 " + String(r.score).padStart(6) +
    "  动量 " + ((r.momentum * 100).toFixed(1) + "%").padStart(7) +
    "  年化波动 " + ((r.volatility * 100).toFixed(1) + "%").padStart(6) +
    "  均线偏离 " + ((r.maDistance * 100).toFixed(1) + "%").padStart(7)
  );
}

const from = "2025-01-01";
const to = cal.last;
const base = {
  from, to, symbols: members, initialCash: 500000, benchSecid: "1.000300",
  strategy: { kind: "factor_rank", params: { lookback: 60, topN: 8, rebalance: 10 } },
};

async function run(label, config) {
  const t = Date.now();
  const res = await runBacktest(db, config);
  const m = res.metrics;
  console.log("\n[" + label + "] " + (Date.now() - t) + "ms  " + res.equity.length + " 天  成交 " + res.trades.length + " 笔");
  console.log(
    "  总收益 " + (m.totalReturn * 100).toFixed(2) + "%  年化 " + (m.cagr * 100).toFixed(2) +
    "%  回撤 " + (m.maxDrawdown * 100).toFixed(2) + "%  夏普 " + m.sharpe.toFixed(2) +
    "  基准 " + (m.benchmarkReturn * 100).toFixed(2) + "%  超额 " + (m.excessReturn * 100).toFixed(2) + "%"
  );
  if (res.risk) {
    console.log(
      "  风控：平均敞口 " + (res.risk.avgExposure * 100).toFixed(1) + "%  平均持仓 " +
      res.risk.avgPositions.toFixed(1) + " 只  触发 " + JSON.stringify(res.risk.counts)
    );
  }
  return res;
}

const plain = await run("因子选股 · 无风控", base);
const guarded = await run("因子选股 · 启用组合风控", Object.assign({}, base, {
  risk: {
    maxWeight: 0.2, maxPositions: 8, industryCap: 0.35,
    targetVol: 0.25, volLookback: 20, corrCap: 0.85, maxDrawdown: 0.12, drawdownScale: 0.5,
  },
}));

console.log("\n=== 归因（带风控版本）===");
const attr = computeAttribution({
  equity: guarded.equity,
  trades: guarded.trades,
  holdings: guarded.holdings,
  initialCash: 500000,
  bench: guarded.equity.map((r) => ({ date: r.date, value: r.bench })),
});
const s = attr.summary;
console.log("已实现盈亏", Math.round(s.realizedPnl), "元  成本", Math.round(s.totalFees + s.totalTax),
  "元  成本占比", (s.costRatio * 100).toFixed(2) + "%");
console.log("平均仓位", (attr.exposure.avgWeight * 100).toFixed(1) + "%  在场时间",
  (attr.exposure.timeInMarket * 100).toFixed(1) + "%  平均持股", attr.byTrade.avgHoldDays.toFixed(1), "天");
console.log("胜率", (attr.byTrade.winRate * 100).toFixed(1) + "%  盈亏比", attr.byTrade.payoffRatio.toFixed(2));
console.log("标的贡献 Top5:");
for (const x of attr.bySymbol.slice(0, 5)) {
  console.log("  " + x.secid + "  " + Math.round(x.realizedPnl) + " 元  占比 " + (x.share * 100).toFixed(1) + "%");
}
console.log("行情环境:", JSON.stringify(attr.byRegime.up), "|", JSON.stringify(attr.byRegime.down));

console.log("\n总耗时", ((Date.now() - t0) / 1000).toFixed(1) + "s");
process.exit(0);
