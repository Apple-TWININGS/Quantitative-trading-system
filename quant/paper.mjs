/**
 * Paper 模拟盘
 *
 * 两种驱动方式：
 * - 实时（tick）：交易时段内按实时快照撮合，与真实下单同一套费用/T+1/涨跌停规则。
 * - 回放（replay）：用已有历史日线快速补出账户历史，用来验收策略与账户机制。
 *
 * 设计约束：决策与回测引擎完全同源（strategies.mjs），撮合规则与 engine.mjs 一致，
 * 避免出现"回测很美、模拟盘崩了"的双口径事故。
 */
import crypto from "node:crypto";
import { readBars, getSymbol, nowIso, todayStr, jsonParse } from "./db.mjs";
import { allTradingDays, marketClock } from "./calendar.mjs";
import { fetchSnapshot } from "./market.mjs";
import { getStrategyDef, normalizeParams } from "./strategies.mjs";
import { limitRatioFor } from "./market.mjs";
import { runBacktest, DEFAULT_FEES } from "./engine.mjs";

const LOOKBACK = 320;

function roundPrice(v) {
  return Math.round(v * 100) / 100;
}

function shortId() {
  return "acct_" + Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
}

/* ---------------- 账户 CRUD ---------------- */

export function listAccounts(db) {
  const rows = db.prepare(
    "SELECT id, name, status, initial_cash, cash, strategy_json, config_json, created_at, updated_at, last_tick_at " +
    "FROM accounts ORDER BY created_at DESC"
  ).all();
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    status: r.status,
    initialCash: r.initial_cash,
    cash: r.cash,
    strategy: jsonParse(r.strategy_json, {}),
    config: jsonParse(r.config_json, {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastTickAt: r.last_tick_at,
  }));
}

export function getAccount(db, id) {
  return listAccounts(db).find((a) => a.id === id) || null;
}

export function createAccount(db, body = {}) {
  const strategy = body.strategy || { kind: "ma_cross", params: {} };
  const def = getStrategyDef(strategy.kind);
  if (!def) throw new Error("未知策略：" + strategy.kind);
  const params = normalizeParams(strategy.kind, strategy.params || {});
  const initialCash = Math.max(10000, Number(body.initialCash) || 100000);
  const symbols = Array.isArray(body.symbols) ? body.symbols.map(String).filter(Boolean) : [];
  if (!symbols.length) throw new Error("模拟盘至少需要 1 个标的。");
  const id = shortId();
  const ts = nowIso();
  const config = {
    symbols,
    maxPositions: Math.max(0, Number(body.maxPositions) || 0),
    stopLossPct: Math.max(0, Number(body.stopLossPct) || 0),
    slippage: Number.isFinite(Number(body.slippage)) ? Number(body.slippage) : 0.0005,
    minTradeAmount: Number(body.minTradeAmount) || 2000,
    benchSecid: body.benchSecid || "1.000300",
    startDate: String(body.startDate || "").slice(0, 10) || null,
  };
  db.prepare(
    "INSERT INTO accounts (id, name, status, initial_cash, cash, strategy_json, config_json, created_at, updated_at, last_tick_at) " +
    "VALUES (?, ?, 'running', ?, ?, ?, ?, ?, ?, NULL)"
  ).run(id, String(body.name || "模拟盘 " + new Date().toLocaleDateString("zh-CN")).slice(0, 40),
    initialCash, initialCash, JSON.stringify({ kind: strategy.kind, params }), JSON.stringify(config), ts, ts);
  event(db, id, "info", "账户创建，初始资金 " + initialCash + " 元");
  return getAccount(db, id);
}

export function setAccountStatus(db, id, status) {
  db.prepare("UPDATE accounts SET status = ?, updated_at = ? WHERE id = ?").run(status, nowIso(), id);
}

export function deleteAccount(db, id) {
  for (const table of ["paper_positions", "paper_orders", "paper_trades", "paper_nav", "paper_events"]) {
    db.prepare("DELETE FROM " + table + " WHERE account_id = ?").run(id);
  }
  return db.prepare("DELETE FROM accounts WHERE id = ?").run(id).changes > 0;
}

/* ---------------- 事件与快照 ---------------- */

function event(db, accountId, level, message) {
  db.prepare("INSERT INTO paper_events (account_id, ts, level, message) VALUES (?, ?, ?, ?)")
    .run(accountId, nowIso(), level, String(message).slice(0, 500));
}

export function listPositions(db, accountId) {
  return db.prepare(
    "SELECT secid, qty, avail, avg_cost, last_price, updated_at FROM paper_positions WHERE account_id = ? AND qty > 0 ORDER BY secid"
  ).all(accountId).map((r) => {
    const info = getSymbol(db, r.secid);
    const price = r.last_price || r.avg_cost || 0;
    return {
      secid: r.secid,
      name: info?.name || "",
      qty: r.qty,
      avail: r.avail,
      avgCost: r.avg_cost,
      lastPrice: price,
      marketValue: r.qty * price,
      pnl: (price - r.avg_cost) * r.qty,
      pnlPct: r.avg_cost > 0 ? price / r.avg_cost - 1 : 0,
      updatedAt: r.updated_at,
    };
  });
}

export function accountDetail(db, id) {
  const account = getAccount(db, id);
  if (!account) return null;
  const positions = listPositions(db, id);
  const nav = db.prepare(
    "SELECT ts, trade_date, nav, cash, mv, benchmark FROM paper_nav WHERE account_id = ? ORDER BY ts"
  ).all(id);
  const latestNav = nav.length ? nav[nav.length - 1] : null;
  const orders = db.prepare(
    "SELECT id, ts, trade_date, secid, side, qty, status, reason, fill_price, fee FROM paper_orders " +
    "WHERE account_id = ? ORDER BY id DESC LIMIT 100"
  ).all(id).map((o) => ({ ...o, name: getSymbol(db, o.secid)?.name || "" }));
  const trades = db.prepare(
    "SELECT id, ts, trade_date, secid, side, qty, price, amount, fee, tax, pnl FROM paper_trades " +
    "WHERE account_id = ? ORDER BY id DESC LIMIT 100"
  ).all(id).map((t) => ({ ...t, name: getSymbol(db, t.secid)?.name || "" }));
  const events = db.prepare(
    "SELECT id, ts, level, message FROM paper_events WHERE account_id = ? ORDER BY id DESC LIMIT 50"
  ).all(id);
  const mv = positions.reduce((a, p) => a + p.marketValue, 0);
  const equity = account.cash + mv;
  const initialCash = Number(account.initialCash) || Number(account.initial_cash) || 0;
  return {
    ...account,
    positions,
    nav,
    orders,
    trades,
    events,
    equity,
    mv,
    totalReturn: initialCash > 0 ? equity / initialCash - 1 : 0,
    latestNav,
    clock: marketClock(),
  };
}

/* ---------------- 撮合 ---------------- */

function feeFor(side, amount, fees) {
  const commission = Math.max(amount * fees.commission, fees.minCommission);
  const transfer = amount * fees.transferFee;
  const tax = side === "sell" ? amount * fees.stampDuty : 0;
  return { commission, transfer, tax, total: commission + transfer + tax };
}

function loadPosition(db, accountId, secid) {
  return db.prepare("SELECT * FROM paper_positions WHERE account_id = ? AND secid = ?").get(accountId, secid);
}

function savePosition(db, accountId, secid, pos) {
  if (!pos || pos.qty <= 0) {
    db.prepare("DELETE FROM paper_positions WHERE account_id = ? AND secid = ?").run(accountId, secid);
    return;
  }
  db.prepare(
    "INSERT INTO paper_positions (account_id, secid, qty, avail, avg_cost, last_price, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(account_id, secid) DO UPDATE SET qty = excluded.qty, avail = excluded.avail, " +
    "avg_cost = excluded.avg_cost, last_price = excluded.last_price, updated_at = excluded.updated_at"
  ).run(accountId, secid, pos.qty, pos.avail, pos.avgCost, pos.lastPrice || 0, nowIso());
}

function recordOrder(db, accountId, tradeDate, secid, side, qty, status, reason, fillPrice, fee) {
  db.prepare(
    "INSERT INTO paper_orders (account_id, ts, trade_date, secid, side, qty, status, reason, price, fill_price, fill_ts, fee) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(accountId, nowIso(), tradeDate, secid, side, qty, status, reason || "", null, fillPrice || null,
    status === "filled" ? nowIso() : null, fee || 0);
}

/**
 * 用实时快照撮合一批目标权重。
 * 返回实际成交明细，所有被拒绝的委托也会写进 paper_orders（可解释性是模拟盘的核心价值）。
 */
function executeWeights(db, account, weights, quotes, { tradeDate, fees }) {
  const quoteMap = new Map(quotes.map((q) => [q.secid, q]));
  const positions = new Map();
  for (const p of db.prepare("SELECT * FROM paper_positions WHERE account_id = ?").all(account.id)) {
    positions.set(p.secid, { qty: p.qty, avail: p.avail, avgCost: p.avg_cost, lastPrice: p.last_price });
  }
  let cash = account.cash;
  const equityNow = () => {
    let mv = 0;
    for (const [secid, p] of positions) mv += p.qty * (p.lastPrice || quoteMap.get(secid)?.price || 0);
    return cash + mv;
  };
  const eq = equityNow();

  const plan = [];
  for (const [secid, w] of Object.entries(weights || {})) {
    const q = quoteMap.get(secid);
    if (!q || !(q.price > 0)) continue;
    const pos = positions.get(secid);
    const targetQty = Math.floor((eq * Math.min(1, w)) / q.price / 100) * 100;
    const curQty = pos ? pos.qty : 0;
    const diff = targetQty - curQty;
    if (diff > 0) plan.push({ secid, side: "buy", qty: diff, price: q.price });
    else if (diff < 0) plan.push({ secid, side: "sell", qty: Math.min(curQty, -diff), price: q.price });
  }
  // 清掉不在目标里的持仓（策略已给出的权重要求为 0）
  for (const [secid, pos] of positions) {
    if (pos.qty <= 0) continue;
    if (weights && Object.prototype.hasOwnProperty.call(weights, secid)) continue;
    const q = quoteMap.get(secid);
    if (q && q.price > 0) plan.push({ secid, side: "sell", qty: pos.qty, price: q.price });
  }
  // 先卖后买
  plan.sort((a, b) => (a.side === b.side ? 0 : a.side === "sell" ? -1 : 1));

  const fills = [];
  for (const order of plan) {
    const q = quoteMap.get(order.secid);
    const info = getSymbol(db, order.secid);
    const ratio = limitRatioFor(info?.code || order.secid.split(".")[1] || "", info?.name || "");
    if (order.side === "buy" && q.pct >= ratio * 100 - 0.05) {
      recordOrder(db, account.id, tradeDate, order.secid, "buy", order.qty, "rejected", "涨停无法买入", null, 0);
      continue;
    }
    if (order.side === "sell" && q.pct <= -ratio * 100 + 0.05) {
      recordOrder(db, account.id, tradeDate, order.secid, "sell", order.qty, "rejected", "跌停无法卖出", null, 0);
      continue;
    }
    const pos = positions.get(order.secid) || { qty: 0, avail: 0, avgCost: 0, lastPrice: q.price };
    if (order.side === "sell") {
      const qty = Math.min(order.qty, pos.avail);
      if (qty <= 0) {
        recordOrder(db, account.id, tradeDate, order.secid, "sell", order.qty, "rejected", "T+1 不可卖", null, 0);
        continue;
      }
      const price = q.price * (1 - account.config.slippage);
      const amount = price * qty;
      const fee = feeFor("sell", amount, fees);
      cash += amount - fee.total;
      pos.qty -= qty;
      pos.avail -= qty;
      positions.set(order.secid, pos);
      const pnl = (price - pos.avgCost) * qty - fee.total;
      db.prepare(
        "INSERT INTO paper_trades (account_id, ts, trade_date, secid, side, qty, price, amount, fee, tax, pnl) " +
        "VALUES (?, ?, ?, ?, 'sell', ?, ?, ?, ?, ?, ?)"
      ).run(account.id, nowIso(), tradeDate, order.secid, qty, price, amount, fee.commission + fee.transfer, fee.tax, pnl);
      recordOrder(db, account.id, tradeDate, order.secid, "sell", qty, "filled", "调仓卖出", price, fee.total);
      fills.push({ secid: order.secid, side: "sell", qty, price });
      continue;
    }
    // 买入
    let qty = Math.floor(order.qty / 100) * 100;
    const price = q.price * (1 + account.config.slippage);
    const affordable = Math.floor(cash / (price * (1 + fees.commission + fees.transferFee)) / 100) * 100;
    qty = Math.min(qty, affordable);
    if (qty < 100) {
      recordOrder(db, account.id, tradeDate, order.secid, "buy", order.qty, "rejected", "现金不足", null, 0);
      continue;
    }
    const amount = price * qty;
    const fee = feeFor("buy", amount, fees);
    cash -= amount + fee.total;
    const oldQty = pos.qty || 0;
    const newQty = oldQty + qty;
    const avgCost = newQty > 0 ? ((pos.avgCost || 0) * oldQty + amount + fee.total) / newQty : price;
    positions.set(order.secid, { qty: newQty, avail: pos.avail || 0, avgCost, lastPrice: q.price });
    db.prepare(
      "INSERT INTO paper_trades (account_id, ts, trade_date, secid, side, qty, price, amount, fee, tax, pnl) " +
      "VALUES (?, ?, ?, ?, 'buy', ?, ?, ?, ?, 0, NULL)"
    ).run(account.id, nowIso(), tradeDate, order.secid, qty, price, amount, fee.commission + fee.transfer);
    recordOrder(db, account.id, tradeDate, order.secid, "buy", qty, "filled", "调仓买入", price, fee.total);
    fills.push({ secid: order.secid, side: "buy", qty, price });
  }

  // 落库
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE accounts SET cash = ?, updated_at = ?, last_tick_at = ? WHERE id = ?")
      .run(cash, nowIso(), nowIso(), account.id);
    for (const [secid, pos] of positions) savePosition(db, account.id, secid, pos);
    let mv = 0;
    for (const [secid, pos] of positions) mv += pos.qty * (pos.lastPrice || quoteMap.get(secid)?.price || 0);
    const nav = cash + mv;
    db.prepare(
      "INSERT OR REPLACE INTO paper_nav (account_id, ts, trade_date, nav, cash, mv, benchmark) VALUES (?, ?, ?, ?, ?, ?, NULL)"
    ).run(account.id, nowIso(), tradeDate, nav, cash, mv);
    db.exec("COMMIT");
    return { fills, nav, cash, mv, equity: nav };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/* ---------------- 决策上下文 ---------------- */

/**
 * 用数据库里的日线 + 可选"今天的实时 K 线"构造策略上下文。
 * 只取最近 320 根，足够所有指标预热，也不会拖慢每次 tick。
 */
function buildContext(db, account, quotes, date) {
  const quoteMap = new Map((quotes || []).map((q) => [q.secid, q]));
  const seriesMap = {};
  const idxMap = {};
  for (const secid of account.config.symbols) {
    const bars = readBars(db, secid, { period: "1d", adj: "qfq" }).slice(-LOOKBACK);
    const s = { dates: [], open: [], high: [], low: [], close: [], volume: [], amount: [], pos: new Map() };
    for (const b of bars) {
      s.pos.set(b.date, s.dates.length);
      s.dates.push(b.date);
      s.open.push(b.open);
      s.high.push(b.high);
      s.low.push(b.low);
      s.close.push(b.close);
      s.volume.push(b.volume);
      s.amount.push(b.amount);
    }
    const q = quoteMap.get(secid);
    if (q && q.price > 0 && !s.pos.has(date)) {
      s.pos.set(date, s.dates.length);
      s.dates.push(date);
      s.open.push(q.open || q.price);
      s.high.push(q.high || q.price);
      s.low.push(q.low || q.price);
      s.close.push(q.price);
      s.volume.push(q.volume || 0);
      s.amount.push(q.amount || 0);
    }
    seriesMap[secid] = s;
    idxMap[secid] = s.pos.has(date) ? s.pos.get(date) : -1;
  }

  const positions = new Map(
    db.prepare("SELECT secid, qty, avg_cost, last_price FROM paper_positions WHERE account_id = ? AND qty > 0")
      .all(account.id).map((p) => [p.secid, p])
  );
  const equityNow = () => {
    let mv = account.cash;
    for (const [secid, p] of positions) {
      const q = quoteMap.get(secid);
      mv += p.qty * (q?.price || p.last_price || p.avg_cost || 0);
    }
    return mv;
  };
  const ctx = {
    date,
    symbols: account.config.symbols,
    params: account.strategy.params,
    state: {},
    series: (secid) => seriesMap[secid] || { dates: [], open: [], high: [], low: [], close: [], volume: [], amount: [], pos: new Map() },
    idx: (secid) => idxMap[secid] ?? -1,
    holdingWeight(secid) {
      const p = positions.get(secid);
      if (!p || p.qty <= 0) return 0;
      const eq = equityNow();
      return eq > 0 ? (p.qty * (p.last_price || p.avg_cost)) / eq : 0;
    },
    currentWeights() {
      const eq = equityNow();
      const out = {};
      if (eq <= 0) return out;
      for (const [secid, p] of positions) {
        if (p.qty > 0) out[secid] = (p.qty * (p.last_price || p.avg_cost)) / eq;
      }
      return out;
    },
  };
  return { ctx, seriesMap };
}

/** 计算目标权重（不做任何下单），供 tick 与预览共用 */
export function computeWeights(db, account, quotes, date) {
  const def = getStrategyDef(account.strategy.kind);
  if (!def) throw new Error("未知策略：" + account.strategy.kind);
  const { ctx, seriesMap } = buildContext(db, account, quotes, date);
  const prepared = def.prepare({ symbols: account.config.symbols, series: seriesMap, params: account.strategy.params }) || {};
  let weights = def.decide(ctx, prepared, account.strategy.params, {}) || {};
  // 风控
  if (account.config.stopLossPct > 0) {
    for (const p of db.prepare("SELECT secid, qty, avg_cost FROM paper_positions WHERE account_id = ? AND qty > 0").all(account.id)) {
      const q = quotes.find((x) => x.secid === p.secid);
      const price = q?.price || p.avg_cost;
      if (p.avg_cost > 0 && price <= p.avg_cost * (1 - account.config.stopLossPct)) weights[p.secid] = 0;
    }
  }
  if (account.config.maxPositions > 0) {
    const sorted = Object.entries(weights).sort((a, b) => b[1] - a[1]);
    const kept = sorted.slice(0, account.config.maxPositions);
    weights = {};
    for (const [secid, w] of kept) weights[secid] = w;
  }
  const sum = Object.values(weights).reduce((a, b) => a + b, 0);
  if (sum > 1) for (const k of Object.keys(weights)) weights[k] /= sum;
  return weights;
}

/* ---------------- 实时 tick ---------------- */

export async function tickAccount(db, id, { now = new Date(), fees = DEFAULT_FEES } = {}) {
  const account = getAccount(db, id);
  if (!account) throw new Error("账户不存在。");
  if (account.status !== "running") return { skipped: true, reason: "账户未运行" };
  const clock = marketClock(now);
  const tradeDate = todayStr(now);
  // 距开盘还远（周末/盘前/收盘后）时直接跳过，避免空转时反复请求行情接口
  if (!clock.weekday || clock.phase === "weekend" || clock.phase === "pre" || clock.phase === "closed") {
    return { skipped: true, reason: "非交易时段", clock };
  }
  const secids = [...new Set([...account.config.symbols, ...listPositions(db, id).map((p) => p.secid)])];
  const quotes = await fetchSnapshot(secids, { ttl: 5000 });
  if (!quotes.length) return { skipped: true, reason: "没有取到行情" };

  // 刷新持仓的最新价
  db.exec("BEGIN");
  try {
    for (const p of listPositions(db, id)) {
      const q = quotes.find((x) => x.secid === p.secid);
      if (q && q.price > 0) {
        db.prepare("UPDATE paper_positions SET last_price = ?, updated_at = ? WHERE account_id = ? AND secid = ?")
          .run(q.price, nowIso(), id, p.secid);
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  if (!clock.isOpen) {
    return { skipped: true, reason: "非交易时段", clock, quotes };
  }

  // 新交易日开盘：T+1 解禁
  const lastNav = db.prepare(
    "SELECT trade_date FROM paper_nav WHERE account_id = ? ORDER BY rowid DESC LIMIT 1"
  ).get(id);
  if (!lastNav || lastNav.trade_date !== tradeDate) {
    db.prepare("UPDATE paper_positions SET avail = qty WHERE account_id = ?").run(id);
    event(db, id, "info", "交易日 " + tradeDate + " 开始，T+1 解禁");
  }

  const fresh = getAccount(db, id);
  const weights = computeWeights(db, fresh, quotes, tradeDate);
  const result = executeWeights(db, fresh, weights, quotes, { tradeDate, fees });
  // 记录目标权重，方便排查"为什么没买"
  event(db, id, "tick", "目标权重 " + JSON.stringify(weights) + "，成交 " + result.fills.length + " 笔");
  return { skipped: false, tradeDate, weights, ...result };
}

/* ---------------- 回放 ---------------- */

/**
 * 用历史数据回放出一段账户历史（不产生实时 tick 的那些不确定性），
 * 便于刚建好的账户立刻有净值曲线和成交记录可看。
 */
export async function replayAccount(db, id, { from = "", to = "", fees = DEFAULT_FEES } = {}) {
  const account = getAccount(db, id);
  if (!account) throw new Error("账户不存在。");
  const days = allTradingDays(db);
  if (!days.length) throw new Error("交易日历为空。");
  const end = String(to || "").slice(0, 10) || days[days.length - 1];
  const start = String(from || account.config.startDate || "").slice(0, 10) ||
    days[Math.max(0, days.length - 120)];
  if (start >= end) throw new Error("回放区间不合法。");

  const result = await runBacktest(db, {
    from: start,
    to: end,
    symbols: account.config.symbols,
    strategy: account.strategy,
    initialCash: account.initialCash,
    benchSecid: account.config.benchSecid,
    slippage: account.config.slippage,
    minTradeAmount: account.config.minTradeAmount,
    maxPositions: account.config.maxPositions,
    stopLossPct: account.config.stopLossPct,
    fees,
  });

  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM paper_positions WHERE account_id = ?").run(id);
    db.prepare("DELETE FROM paper_trades WHERE account_id = ?").run(id);
    db.prepare("DELETE FROM paper_nav WHERE account_id = ?").run(id);
    const trStmt = db.prepare(
      "INSERT INTO paper_trades (account_id, ts, trade_date, secid, side, qty, price, amount, fee, tax, pnl) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );
    for (const t of result.trades) {
      trStmt.run(id, t.date + "T15:00:00", t.date, t.secid, t.side, t.qty, t.price, t.amount,
        t.fee || 0, t.tax || 0, t.pnl === null || t.pnl === undefined ? null : t.pnl);
    }
    // 回放同样要留委托流水，否则前端“委托记录”是空的，用户会以为没交易过
    const odStmt = db.prepare(
      "INSERT INTO paper_orders (account_id, ts, trade_date, secid, side, qty, status, reason, price, fill_price, fill_ts, fee) " +
      "VALUES (?, ?, ?, ?, ?, ?, 'filled', ?, NULL, ?, ?, ?)"
    );
    for (const t of result.trades) {
      odStmt.run(id, t.date + "T15:00:00", t.date, t.secid, t.side, t.qty,
        t.reason || "回放成交", t.price, t.date + "T15:00:00", (t.fee || 0) + (t.tax || 0));
    }
    const navStmt = db.prepare(
      "INSERT INTO paper_nav (account_id, ts, trade_date, nav, cash, mv, benchmark) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    for (const row of result.equity) {
      navStmt.run(id, row.date + "T15:00:00", row.date, row.equity, row.cash, row.mv, row.bench);
    }
    for (const p of result.final.positions) {
      db.prepare(
        "INSERT INTO paper_positions (account_id, secid, qty, avail, avg_cost, last_price, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run(id, p.secid, p.qty, p.qty, p.avgCost, p.price, nowIso());
    }
    db.prepare("UPDATE accounts SET cash = ?, updated_at = ? WHERE id = ?").run(result.final.cash, nowIso(), id);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  event(db, id, "info", "回放 " + start + " ~ " + end + " 完成，成交 " + result.trades.length + " 笔");
  return { account: accountDetail(db, id), backtest: result };
}

/* ---------------- 调度器 ---------------- */

let schedulerTimer = null;
let schedulerBusy = false;

/** 启动模拟盘轮询（默认 30 秒一次，仅交易时段真正下单） */
export function startScheduler(db, { intervalMs = 30000, log = console.log } = {}) {
  if (schedulerTimer) return schedulerTimer;
  schedulerTimer = setInterval(async () => {
    if (schedulerBusy) return;
    const clock = marketClock();
    if (!clock.weekday) return;
    schedulerBusy = true;
    try {
      const running = listAccounts(db).filter((a) => a.status === "running");
      for (const a of running) {
        try {
          await tickAccount(db, a.id);
        } catch (err) {
          event(db, a.id, "error", "tick 失败：" + err.message);
        }
      }
    } finally {
      schedulerBusy = false;
    }
  }, intervalMs);
  schedulerTimer.unref?.();
  log("[quant] 模拟盘调度器已启动，间隔 " + Math.round(intervalMs / 1000) + " 秒");
  return schedulerTimer;
}

export function stopScheduler() {
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = null;
}
