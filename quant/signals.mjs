/**
 * 实时信号与晨报
 *
 * 目标：把"每天收盘后该关注什么"变成可落库、可推送、可被 Agent 读取的东西。
 *
 * 信号来源与回测同一套因子口径（screen.mjs），所以不会出现"选股页推荐 A、信号说 B"的分裂。
 * 三类信号：
 * - buy   因子打分靠前且分数为正
 * - exit  模拟盘持有、但已跌出候选区的标的
 * - watch 分数为负但仍在池内（只提示，不推荐）
 */
import fs from "node:fs";
import path from "node:path";
import { listUniverse, getSymbol, nowIso, todayStr } from "./db.mjs";
import { POOL_NAME } from "./pool.mjs";
import { screenPool } from "./screen.mjs";
import { allTradingDays, marketClock } from "./calendar.mjs";

/**
 * 生成某日信号。
 * @param {object} db
 * @param {object} options { topN, lookback, reportsDir, asOf }
 */
export async function generateSignals(db, { topN = 10, lookback = 60, reportsDir = null, asOf = null } = {}) {
  const candidateCount = Math.max(topN * 2, topN + 5);
  const screen = screenPool(db, { topN: candidateCount, lookback });
  if (!screen.rows.length) {
    return { ok: false, error: "选股池没有足够行情，无法生成信号", date: null, buys: [], exits: [] };
  }
  const date = String(asOf || screen.rows[0].date || "").slice(0, 10) || todayStr();

  // 当前模拟盘持仓：用于判断"该不该走了"
  const held = db.prepare(
    "SELECT DISTINCT p.secid FROM paper_positions p JOIN accounts a ON a.id = p.account_id " +
    "WHERE p.qty > 0 AND a.status = 'running'"
  ).all().map((r) => r.secid);

  const rows = screen.rows;
  const scoreMap = new Map(rows.map((r) => [r.secid, r.score]));
  const top = rows.slice(0, topN);
  const buys = top.filter((r) => r.score > 0).map((r) => ({
    secid: r.secid,
    code: r.code,
    name: r.name,
    industry: r.industry,
    score: r.score,
    momentum: r.momentum,
    volatility: r.volatility,
    close: r.close,
    reason: "多因子得分 " + r.score + "（动量 " + pct(r.momentum) + "，低波动权重 0.5）",
  }));

  // 退出条件：跌出候选区（快照里没有分数）或分数已经转负
  const exits = held
    .filter((secid) => {
      const score = scoreMap.get(secid);
      return score === undefined || score <= 0;
    })
    .map((secid) => {
      const info = getSymbol(db, secid) || {};
      const score = scoreMap.get(secid);
      return {
        secid,
        code: info.code || secid.split(".")[1],
        name: info.name || secid,
        industry: info.industry || "",
        reason: score === undefined
          ? "已跌出候选区（前 " + candidateCount + " 名）"
          : "得分为负（" + score + "），趋势走弱",
      };
    });

  const watches = rows
    .filter((r) => r.score <= 0 && !buys.some((b) => b.secid === r.secid))
    .slice(0, 5)
    .map((r) => ({ secid: r.secid, code: r.code, name: r.name, score: r.score, reason: "得分为负，仅观察" }));

  // 落库（同一交易日重复生成会覆盖）
  const ts = nowIso();
  const stmt = db.prepare(
    "INSERT INTO signals (trade_date, secid, action, score, price, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(trade_date, secid, action) DO UPDATE SET score = excluded.score, price = excluded.price, " +
    "reason = excluded.reason, created_at = excluded.created_at"
  );
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM signals WHERE trade_date = ?").run(date);
    for (const b of buys) stmt.run(date, b.secid, "buy", b.score, b.close, b.reason, ts);
    for (const e of exits) stmt.run(date, e.secid, "exit", null, null, e.reason, ts);
    for (const w of watches) stmt.run(date, w.secid, "watch", w.score, null, w.reason, ts);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  // 生成 Markdown 晨报，方便 Agent 直接读
  let reportPath = null;
  if (reportsDir) {
    try {
      fs.mkdirSync(reportsDir, { recursive: true });
      reportPath = path.join(reportsDir, "signals-" + date + ".md");
      fs.writeFileSync(reportPath, buildReport({ date, lookback, topN, buys, exits, watches, universe: screen.universe }), "utf8");
      db.prepare(
        "INSERT INTO reports (kind, trade_date, path, summary, created_at) VALUES ('signals', ?, ?, ?, ?) " +
        "ON CONFLICT(kind, trade_date) DO UPDATE SET path = excluded.path, summary = excluded.summary, created_at = excluded.created_at"
      ).run(date, reportPath, "买入 " + buys.length + " / 退出 " + exits.length, ts);
    } catch (err) {
      reportPath = null;
    }
  }

  return {
    ok: true,
    date,
    lookback,
    topN,
    universe: screen.universe,
    skipped: screen.skipped,
    buys,
    exits,
    watches,
    reportPath,
  };
}

function pct(v) {
  if (!Number.isFinite(Number(v))) return "—";
  return (Number(v) * 100).toFixed(1) + "%";
}

function buildReport({ date, lookback, topN, buys, exits, watches, universe }) {
  const lines = [
    "# 多因子信号 · " + date,
    "",
    "池内有效标的 " + universe + " 只，回看 " + lookback + " 交易日，TopN " + topN + "。",
    "",
    "## 买入候选（" + buys.length + "）",
    "",
  ];
  if (!buys.length) lines.push("（无）");
  else {
    lines.push("| 代码 | 名称 | 行业 | 得分 | 动量 | 年化波动 | 现价 |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const b of buys) {
      lines.push("| " + b.code + " | " + b.name + " | " + (b.industry || "—") + " | " + b.score + " | " +
        pct(b.momentum) + " | " + pct(b.volatility) + " | " + (b.close ?? "—") + " |");
    }
  }
  lines.push("", "## 退出提醒（" + exits.length + "）", "");
  if (!exits.length) lines.push("（无持仓跌出候选区）");
  else for (const e of exits) lines.push("- " + e.code + " " + e.name + "：" + e.reason);
  lines.push("", "## 观察（" + watches.length + "）", "");
  if (!watches.length) lines.push("（无）");
  else for (const w of watches) lines.push("- " + w.code + " " + w.name + "：得分 " + w.score);
  lines.push("", "> 信号由多因子模型自动生成，不构成投资建议；下单前请自行复核流动性与风险。");
  return lines.join("\n") + "\n";
}

/** 读取某日信号（默认最近一个有信号的交易日） */
export function listSignals(db, date = null) {
  const target = date || db.prepare("SELECT MAX(trade_date) AS d FROM signals").get()?.d;
  if (!target) return { date: null, buys: [], exits: [], watches: [] };
  const rows = db.prepare(
    "SELECT trade_date, secid, action, score, price, reason FROM signals WHERE trade_date = ? ORDER BY id"
  ).all(target);
  const attach = (r) => {
    const info = getSymbol(db, r.secid) || {};
    return { ...r, code: info.code || r.secid.split(".")[1], name: info.name || r.secid, industry: info.industry || "" };
  };
  return {
    date: target,
    buys: rows.filter((r) => r.action === "buy").map(attach),
    exits: rows.filter((r) => r.action === "exit").map(attach),
    watches: rows.filter((r) => r.action === "watch").map(attach),
  };
}

/** 最近的晨报文件 */
export function latestReport(db) {
  const row = db.prepare("SELECT kind, trade_date, path, summary, created_at FROM reports ORDER BY trade_date DESC LIMIT 1").get();
  if (!row) return null;
  let content = null;
  try { content = fs.readFileSync(row.path, "utf8"); } catch { content = null; }
  return { ...row, content };
}

/**
 * 收盘后自动生成信号。
 * 只在交易日 15:05 之后、且当天还没生成过时触发；运行期间每 5 分钟检查一次。
 */
let signalTimer = null;

export function startSignalScheduler(db, { reportsDir = null, intervalMs = 5 * 60 * 1000, log = console.log } = {}) {
  if (signalTimer) return signalTimer;
  let lastDate = null;
  const tick = async () => {
    try {
      const today = todayStr();
      const days = allTradingDays(db);
      if (!days.includes(today)) return;
      const clock = marketClock();
      if (clock.minutes < 15 * 60 + 5) return;
      if (lastDate === today) return;
      const existing = db.prepare("SELECT COUNT(*) AS n FROM signals WHERE trade_date = ?").get(today);
      if (existing.n > 0) { lastDate = today; return; }
      const res = await generateSignals(db, { topN: 10, lookback: 60, reportsDir });
      lastDate = today;
      if (res.ok) log("[quant] 已生成 " + res.date + " 信号：买入 " + res.buys.length + "，退出 " + res.exits.length);
    } catch (err) {
      log("[quant] 信号生成失败：" + err.message);
    }
  };
  signalTimer = setInterval(tick, intervalMs);
  signalTimer.unref?.();
  setTimeout(tick, 8000).unref?.();
  log("[quant] 信号调度器已启动（收盘后自动生成，间隔 " + Math.round(intervalMs / 60000) + " 分钟）");
  return signalTimer;
}

export function stopSignalScheduler() {
  if (signalTimer) clearInterval(signalTimer);
  signalTimer = null;
}
