/**
 * 真实行情端到端验证（会联网，不参与 node --test）
 * 用法：node tests/manual/real-backtest.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, listUniverse, addUniverse, getSymbol } from "../../quant/db.mjs";
import { ensureCalendar } from "../../quant/calendar.mjs";
import { ensureBarsFor } from "../../quant/sync.mjs";
import { runBacktest } from "../../quant/engine.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "quant-real-"));
const db = openDb(root);

const t0 = Date.now();
console.log("数据目录:", root);
const cal = await ensureCalendar(db);
console.log("交易日历:", cal.days, "天", cal.first, "→", cal.last);

const picks = [
  ["1.600519", "贵州茅台"],
  ["0.300750", "宁德时代"],
  ["1.600036", "招商银行"],
  ["0.002594", "比亚迪"],
  ["1.000300", "沪深300"],
];
for (const [secid] of picks) {
  const t = Date.now();
  const r = await ensureBarsFor(db, secid, { years: 5 });
  const bars = r.bars || [];
  console.log("同步", secid, getSymbol(db, secid)?.name || "", bars.length, "根", (Date.now() - t) + "ms");
}

async function bench(label, config) {
  const t = Date.now();
  const res = await runBacktest(db, config);
  const m = res.metrics;
  console.log(
    "\n[" + label + "] " + (Date.now() - t) + "ms  标的 " + res.config.symbols.length +
    "  净值 " + res.equity.length + " 天  成交 " + res.trades.length + " 笔"
  );
  console.log(
    "  总收益 " + (m.totalReturn * 100).toFixed(2) + "%  年化 " + (m.cagr * 100).toFixed(2) +
    "%  最大回撤 " + (m.maxDrawdown * 100).toFixed(2) + "%  夏普 " + m.sharpe.toFixed(2) +
    "  胜率 " + (m.winRate * 100).toFixed(1) + "%  基准 " + (m.benchmarkReturn * 100).toFixed(2) + "%"
  );
  console.log("  期末 " + res.summary.finalEquity.toFixed(0) + " 元，持仓 " + res.final.positions.map((p) => p.secid + "×" + p.qty).join(", "));
  return res;
}

const from = "2021-01-01";
await bench("双均线 MA5/MA20 · 茅台", {
  from, symbols: ["1.600519"], strategy: { kind: "ma_cross", params: { fast: 5, slow: 20 } },
  initialCash: 500000,
});
await bench("动量轮动 Top2/20日 · 四只", {
  from, symbols: picks.slice(0, 4).map((p) => p[0]),
  strategy: { kind: "momentum_rank", params: { lookback: 20, topN: 2, rebalance: 10 } },
});
const bh = await bench("买入持有 · 四只等权", {
  from, symbols: picks.slice(0, 4).map((p) => p[0]), strategy: { kind: "buy_hold", params: {} },
});
await bench("布林突破 · 宁德", {
  from, symbols: ["0.300750"], strategy: { kind: "boll_breakout", params: { period: 20, k: 2 } },
});

console.log("\n买入持有末行:", bh.equity.at(-1));
console.log("总耗时", ((Date.now() - t0) / 1000).toFixed(1) + "s");
process.exit(0);
