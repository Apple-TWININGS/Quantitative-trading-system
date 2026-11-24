/**
 * 手动探针：验证东财接口解析是否正常（不参与 node --test）。
 * 用法：node tests/manual/probe-market.mjs
 */
import { fetchKline, fetchSnapshot, fetchList, searchSymbols, limitRatioFor, normalizeSecid } from "../../quant/market.mjs";

const out = {};

const k = await fetchKline("1.600519", { period: "1d", adjust: "qfq", limit: 5 });
out.kline = { name: k.name, count: k.bars.length, first: k.bars[0], last: k.bars.at(-1) };

// 限定区间
const k2 = await fetchKline("1.600519", { period: "1d", from: "2025-01-01", to: "2025-02-01", limit: 0 });
out.klineRange = { count: k2.bars.length, first: k2.bars[0]?.date, last: k2.bars.at(-1)?.date };

const quotes = await fetchSnapshot(["1.600519", "0.000001", "1.000300"]);
out.quotes = quotes.map((q) => ({ secid: q.secid, name: q.name, price: q.price, pct: q.pct }));

const list = await fetchList({ size: 3, sort: "f3" });
out.list = { total: list.total, items: list.items.map((i) => i.secid + " " + i.name + " " + i.pct) };

const found = await searchSymbols("茅台");
out.search = found.slice(0, 3);

out.limits = [
  ["600519", "贵州茅台"],
  ["300750", "宁德时代"],
  ["688981", "中芯国际"],
  ["000001", "*ST平安"],
  ["830799", "艾融软件"],
].map(([c, n]) => c + " " + n + " → " + (limitRatioFor(c, n) * 100) + "%");

out.secids = ["600519", "300750", "000001.SZ", "SH600000", "1.000300", "688981.SH"].map((s) => {
  try { return s + " → " + normalizeSecid(s); } catch (e) { return s + " → ERR " + e.message; }
});

console.log(JSON.stringify(out, null, 2));
