/**
 * 手动探针：校验内置选股池代码有效性，并统计行业分布（会联网）。
 * 用法：node tests/manual/probe-pool.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, getSymbol } from "../../quant/db.mjs";
import { syncPool, poolSnapshot, POOL_NAME, POOL_CODES } from "../../quant/pool.mjs";
import { listUniverse } from "../../quant/db.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-pool-"));
const db = openDb(dir);
console.log("候选代码:", new Set(POOL_CODES).size);

const t0 = Date.now();
const res = await syncPool(db);
console.log("校验结果:", JSON.stringify(res, null, 2), (Date.now() - t0) + "ms");

const rows = poolSnapshot(db);
console.log("池内标的:", rows.length);
const byIndustry = {};
for (const r of rows) {
  const k = r.industry || "(未分类)";
  byIndustry[k] = (byIndustry[k] || 0) + 1;
}
const sorted = Object.entries(byIndustry).sort((a, b) => b[1] - a[1]);
console.log("行业数:", sorted.length);
console.log(sorted.slice(0, 18).map(([k, v]) => k + "×" + v).join("  "));

const sample = rows.filter((r) => r.name).slice(0, 8);
console.log("样例:", sample.map((r) => r.code + " " + r.name + " " + (r.industry || "-") + " PE=" + (r.pe ?? "-")).join(" | "));

if (res.invalid.length) console.log("无效代码:", res.invalid.join(","));
process.exit(0);
