/**
 * AI 投研助手的量化工具集
 *
 * 设计要点：
 * - 工具定义（JSON Schema）与执行逻辑放在同一个文件，server.mjs 只做挂载，避免聊天逻辑被量化细节污染。
 * - 每个工具返回 { ok, summary, modelText }：summary 给界面展示，modelText 给模型做下一步推理。
 * - 所有工具都是只读或纯计算，不写文件、不下单，因此不需要走 diff 审批。
 */
import { readBars, listUniverse, getSymbol, addUniverse, countSymbols } from "./db.mjs";
import { allTradingDays } from "./calendar.mjs";
import { fetchSnapshot, searchSymbols, normalizeSecid, limitRatioFor } from "./market.mjs";
import { listStrategyMeta, getStrategyDef, normalizeParams } from "./strategies.mjs";
import { runBacktest } from "./engine.mjs";
import { ensureBarsMany, sanitizeBars } from "./sync.mjs";
import { fetchKline } from "./market.mjs";
import { DEFAULT_WATCHLIST } from "./sync.mjs";

/** 工具定义：与 OpenAI function calling 的格式一致 */
export const QUANT_TOOL_DEFS = [
  {
    type: "function",
    function: {
      name: "quant_quote",
      description: "查询 A 股实时行情（现价、涨跌幅、成交额、换手）。不传 symbols 时返回默认自选池的行情。适合回答“茅台现在多少钱”“自选池今天表现如何”。",
      parameters: {
        type: "object",
        properties: {
          symbols: { type: "string", description: "逗号分隔的代码或名称，例如 600519,宁德时代；留空则查自选池" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "quant_kline",
      description: "获取一只股票的日线摘要：最近 N 天收盘价、区间涨跌幅、最高最低、成交量变化与均线位置。用于回答“最近走势如何”“是否站上 20 日线”。",
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string", description: "股票代码或名称，例如 600519" },
          days: { type: "number", description: "回看交易日数量，默认 20，最大 120" },
        },
        required: ["symbol"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "quant_backtest",
      description: "对一组 A 股标的运行真实规则回测（T+1、涨跌停、停牌、佣金/印花税/过户费、滑点），返回收益、年化、最大回撤、夏普、胜率、基准对比与成交笔数。可用策略：ma_cross、rsi_reversal、boll_breakout、momentum_rank、macd_trend、channel_breakout、buy_hold。",
      parameters: {
        type: "object",
        properties: {
          symbols: { type: "string", description: "逗号分隔的代码或名称，必填，最多 20 只" },
          strategy: { type: "string", description: "策略 ID，默认 ma_cross" },
          params: { type: "object", description: "策略参数对象，例如 {\"fast\":5,\"slow\":20}" },
          from: { type: "string", description: "开始日期 YYYY-MM-DD，默认三年前" },
          to: { type: "string", description: "结束日期 YYYY-MM-DD，默认最新交易日" },
          initialCash: { type: "number", description: "初始资金，默认 100000" },
          stopLossPct: { type: "number", description: "止损比例，0 表示关闭" },
        },
        required: ["symbols"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "quant_screen",
      description: "查看全市场涨幅榜、跌幅榜或成交额榜，用于发现当日强势股与资金流向。",
      parameters: {
        type: "object",
        properties: {
          order: { type: "string", enum: ["up", "down", "amount"], description: "up=涨幅榜，down=跌幅榜，amount=成交额榜" },
          limit: { type: "number", description: "返回条数，默认 10，最大 30" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "quant_watchlist",
      description: "读取或修改量化自选池。action=list 查看；action=add 把股票加入自选池（会自动补历史行情）。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "add"], description: "list 或 add" },
          symbols: { type: "string", description: "action=add 时的逗号分隔代码或名称" },
        },
        required: ["action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "quant_strategies",
      description: "列出可用的量化策略及其参数、默认值与说明。回测前先用它确认策略 ID 与参数名。",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
];

/* ---------------- 工具实现 ---------------- */

function fmtPct(v, digits) {
  if (!Number.isFinite(Number(v))) return "—";
  return (Number(v) * 100).toFixed(digits === undefined ? 2 : digits) + "%";
}

function fmtNum(v, digits) {
  if (!Number.isFinite(Number(v))) return "—";
  return Number(v).toFixed(digits === undefined ? 2 : digits);
}

function fmtMoney(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + "亿";
  if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(2) + "万";
  return n.toFixed(0);
}

/** 代码或名称 → secid 列表；识别不了的名字走东财 suggest */
export async function resolveSymbols(input, { limit = 20 } = {}) {
  const parts = String(input || "")
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  const failed = [];
  for (const part of parts.slice(0, limit)) {
    if (/^\d{6}$/.test(part) || /^\d\.\d{6}$/.test(part) || /^(SH|SZ)\d{6}$/i.test(part)) {
      try {
        out.push({ secid: normalizeSecid(part), input: part });
        continue;
      } catch (err) { /* 落到搜索 */ }
    }
    try {
      const found = await searchSymbols(part, 3);
      if (found.length) out.push({ secid: found[0].secid, input: part, name: found[0].name });
      else failed.push(part);
    } catch (err) {
      failed.push(part);
    }
  }
  // 去重
  const seen = new Set();
  const uniq = out.filter((x) => (seen.has(x.secid) ? false : (seen.add(x.secid), true)));
  return { symbols: uniq, failed };
}

/**
 * 执行一个量化工具。
 * @returns {Promise<{ok:boolean, summary:string, modelText:string}>}
 */
export async function runQuantTool(name, args, { db }) {
  const a = args || {};
  if (!db) return { ok: false, summary: "量化模块不可用", modelText: "错误：量化数据库尚未初始化。" };

  if (name === "quant_strategies") {
    const meta = listStrategyMeta();
    const lines = meta.map((s) => {
      const ps = s.params.map((p) => p.key + "（" + p.label + "，默认 " + p.default + "，范围 " + p.min + "~" + p.max + "）").join("；");
      return "- " + s.kind + "：" + s.name + "。" + s.description + (ps ? "\n  参数：" + ps : "\n  参数：无");
    });
    return {
      ok: true,
      summary: "共 " + meta.length + " 个策略",
      modelText: "可用策略：\n\n" + lines.join("\n"),
    };
  }

  if (name === "quant_quote") {
    let secids = [];
    if (a.symbols) {
      const r = await resolveSymbols(a.symbols);
      if (!r.symbols.length) {
        return { ok: false, summary: "没找到这些标的", modelText: "错误：无法识别标的 " + a.symbols };
      }
      secids = r.symbols.map((x) => x.secid);
    } else {
      secids = listUniverse(db, DEFAULT_WATCHLIST).map((x) => x.secid);
    }
    if (!secids.length) return { ok: false, summary: "自选池为空", modelText: "错误：自选池为空，请先加入标的。" };
    let quotes = [];
    try {
      quotes = await fetchSnapshot(secids);
    } catch (err) {
      return { ok: false, summary: "行情接口失败", modelText: "错误：拉取行情失败（" + err.message + "）。" };
    }
    if (!quotes.length) return { ok: false, summary: "没有行情", modelText: "错误：没有拿到行情数据。" };
    const lines = quotes.map((q) => {
      const ratio = limitRatioFor(q.code, q.name) * 100;
      return "- " + q.name + "（" + q.code + "）：" + fmtNum(q.price) + " 元，" +
        (q.pct >= 0 ? "+" : "") + fmtNum(q.pct) + "%，成交额 " + fmtMoney(q.amount) +
        "，换手 " + (q.turnover === null ? "—" : fmtNum(q.turnover) + "%") +
        "，当日振幅区间 " + fmtNum(q.low) + "~" + fmtNum(q.high) + "（涨跌停 " + ratio + "%）";
    });
    return {
      ok: true,
      summary: "已获取 " + quotes.length + " 只标的行情",
      modelText: "实时行情（" + new Date().toLocaleString("zh-CN") + "）：\n" + lines.join("\n"),
    };
  }

  if (name === "quant_kline") {
    if (!a.symbol) return { ok: false, summary: "缺少 symbol", modelText: "错误：symbol 必填。" };
    const r = await resolveSymbols(a.symbol);
    if (!r.symbols.length) return { ok: false, summary: "找不到标的", modelText: "错误：无法识别 " + a.symbol };
    const secid = r.symbols[0].secid;
    const days = Math.min(120, Math.max(5, Number(a.days) || 20));
    let bars = readBars(db, secid, { period: "1d", adj: "qfq" });
    if (bars.length < 30) {
      try {
        const fetched = await fetchKline(secid, { period: "1d", adjust: "qfq", limit: 260 });
        bars = sanitizeBars(fetched.bars).bars;
      } catch (err) {
        return { ok: false, summary: "行情拉取失败", modelText: "错误：" + err.message };
      }
    }
    if (!bars.length) return { ok: false, summary: "没有 K 线", modelText: "错误：没有该标的的日线数据。" };
    const tail = bars.slice(-days);
    const first = tail[0];
    const last = tail[tail.length - 1];
    const closes = tail.map((b) => b.close);
    const ma = (n) => (closes.length >= n ? closes.slice(-n).reduce((x, y) => x + y, 0) / n : null);
    const high = Math.max(...tail.map((b) => b.high));
    const low = Math.min(...tail.map((b) => b.low));
    const change = last.close / first.close - 1;
    const avgVol = tail.reduce((x, b) => x + b.volume, 0) / tail.length;
    const info = getSymbol(db, secid);
    const ma5 = ma(5);
    const ma20 = ma(20);
    const text = [
      (info?.name || secid) + "（" + (info?.code || secid.split(".")[1]) + "）最近 " + tail.length + " 个交易日：",
      "- 区间：" + first.date + " → " + last.date + "，" + fmtNum(first.close) + " → " + fmtNum(last.close) + " 元，涨跌 " + fmtPct(change),
      "- 区间最高 " + fmtNum(high) + "，最低 " + fmtNum(low) + "，振幅 " + fmtPct(high / low - 1),
      "- 均线：MA5 " + (ma5 ? fmtNum(ma5) : "—") + "，MA20 " + (ma20 ? fmtNum(ma20) : "—") +
        (ma5 && ma20 ? "（现价" + (last.close > ma20 ? "在 MA20 上方" : "在 MA20 下方") + "）" : ""),
      "- 最近 5 日收盘：交易 " + tail.slice(-5).map((b) => fmtNum(b.close)).join("、"),
      "- 平均成交量 " + fmtMoney(avgVol) + " 手，最后一根 " + fmtMoney(last.volume) + " 手",
    ].join("\n");
    return { ok: true, summary: "已获取 " + (info?.name || secid) + " 日线摘要", modelText: text };
  }

  if (name === "quant_backtest") {
    if (!a.symbols) return { ok: false, summary: "缺少 symbols", modelText: "错误：symbols 必填。" };
    const r = await resolveSymbols(a.symbols, { limit: 20 });
    if (!r.symbols.length) return { ok: false, summary: "找不到标的", modelText: "错误：无法识别 " + a.symbols };
    const kind = String(a.strategy || "ma_cross");
    if (!getStrategyDef(kind)) {
      return { ok: false, summary: "未知策略", modelText: "错误：未知策略 " + kind + "，可用：" + listStrategyMeta().map((s) => s.kind).join(", ") };
    }
    const days = allTradingDays(db);
    if (!days.length) return { ok: false, summary: "交易日历为空", modelText: "错误：交易日历为空，请先初始化行情数据。" };
    const to = String(a.to || "").slice(0, 10) || days[days.length - 1];
    const from = String(a.from || "").slice(0, 10) || days[Math.max(0, days.length - 750)];
    const symbols = r.symbols.map((x) => x.secid);
    try {
      await ensureBarsMany(db, symbols, { years: 10 });
      const res = await runBacktest(db, {
        from, to, symbols,
        strategy: { kind, params: normalizeParams(kind, a.params || {}) },
        initialCash: Number(a.initialCash) || 100000,
        stopLossPct: Number(a.stopLossPct) || 0,
      });
      const m = res.metrics;
      const text = [
        "回测结果（" + kind + "，参数 " + JSON.stringify(res.strategy.params) + "）",
        "- 标的：" + res.config.symbols.length + " 只，" + from + " ~ " + to + "，共 " + res.equity.length + " 个交易日",
        "- 总收益 " + fmtPct(m.totalReturn) + "，年化 " + fmtPct(m.cagr) + "，最大回撤 " + fmtPct(-m.maxDrawdown),
        "- 夏普 " + fmtNum(m.sharpe) + "，索提诺 " + fmtNum(m.sortino) + "，卡玛 " + fmtNum(m.calmar),
        "- 胜率 " + fmtPct(m.winRate, 1) + "，盈亏比 " + fmtNum(m.payoffRatio) + "，成交 " + res.trades.length + " 笔，费用合计 " + fmtNum(m.totalFees, 0) + " 元",
        "- 基准收益 " + fmtPct(m.benchmarkReturn) + "，超额 " + fmtPct(m.excessReturn) + "，beta " + fmtNum(m.beta, 2),
        "- 期末权益 " + fmtNum(res.summary.finalEquity, 0) + " 元" +
          (res.final.positions.length ? "，持仓：" + res.final.positions.map((p) => p.secid + "×" + p.qty).join("、") : "，空仓"),
        (res.warnings && res.warnings.length ? "- 提示：" + res.warnings.join("；") : ""),
      ].filter(Boolean).join("\n");
      return { ok: true, summary: "回测完成：总收益 " + fmtPct(m.totalReturn), modelText: text };
    } catch (err) {
      return { ok: false, summary: "回测失败", modelText: "错误：" + err.message };
    }
  }

  if (name === "quant_screen") {
    const { fetchList } = await import("./market.mjs");
    const order = String(a.order || "up");
    const limit = Math.min(30, Math.max(1, Number(a.limit) || 10));
    const sort = order === "amount" ? "f6" : "f3";
    const dir = order === "down" ? 0 : 1;
    try {
      const res = await fetchList({ page: 1, size: limit, sort, order: dir });
      if (!res.items.length) return { ok: false, summary: "没有数据", modelText: "错误：涨幅榜接口暂时不可用（数据源限流）。" };
      const label = order === "up" ? "涨幅榜" : order === "down" ? "跌幅榜" : "成交额榜";
      const lines = res.items.map((q, i) =>
        (i + 1) + ". " + q.name + "（" + q.code + "）" + fmtNum(q.price) + " 元，" +
        (q.pct >= 0 ? "+" : "") + fmtNum(q.pct) + "%，成交 " + fmtMoney(q.amount));
      return { ok: true, summary: label + " " + res.items.length + " 条", modelText: label + "：\n" + lines.join("\n") };
    } catch (err) {
      return { ok: false, summary: "接口限流", modelText: "错误：全市场列表接口暂时不可用（" + err.message + "）。" };
    }
  }

  if (name === "quant_watchlist") {
    const action = String(a.action || "list");
    if (action === "add") {
      if (!a.symbols) return { ok: false, summary: "缺少 symbols", modelText: "错误：action=add 时 symbols 必填。" };
      const r = await resolveSymbols(a.symbols);
      if (!r.symbols.length) return { ok: false, summary: "找不到标的", modelText: "错误：无法识别 " + a.symbols };
      addUniverse(db, DEFAULT_WATCHLIST, r.symbols.map((x) => x.secid));
      // 历史行情在后台补，不阻塞工具返回（否则 Agent 一次调用要等几十秒）
      ensureBarsMany(db, r.symbols.map((x) => x.secid), { years: 5 }).catch(() => {});
      return {
        ok: true,
        summary: "已加入 " + r.symbols.length + " 只",
        modelText: "已加入自选池：" + r.symbols.map((x) => x.name || x.secid).join("、") + "。",
      };
    }
    const members = listUniverse(db, DEFAULT_WATCHLIST);
    if (!members.length) return { ok: true, summary: "自选池为空", modelText: "自选池为空。" };
    const lines = members.map((m) => {
      const info = getSymbol(db, m.secid);
      return "- " + (info?.name || m.secid) + "（" + (info?.code || m.secid.split(".")[1]) + "）";
    });
    return {
      ok: true,
      summary: "自选池 " + members.length + " 只",
      modelText: "自选池（" + DEFAULT_WATCHLIST + "，共 " + members.length + " 只）：\n" + lines.join("\n"),
    };
  }

  return { ok: false, summary: "未知量化工具", modelText: "错误：未知工具 " + name };
}

export const QUANT_TOOL_NAMES = new Set(QUANT_TOOL_DEFS.map((t) => t.function.name));
