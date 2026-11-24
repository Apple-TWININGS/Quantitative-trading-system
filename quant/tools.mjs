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
import { listStrategyMeta, getStrategyDef, normalizeParams, setCustomStrategies, getCustomStrategies } from "./strategies.mjs";
import { runBacktest } from "./engine.mjs";
import { ensureBarsMany, sanitizeBars } from "./sync.mjs";
import { fetchKline } from "./market.mjs";
import { DEFAULT_WATCHLIST } from "./sync.mjs";
import { crossSection, combineFactors, selectTop } from "./factors.mjs";
import { computeAttribution } from "./attribution.mjs";
import { POOL_NAME, poolSnapshot, syncPool } from "./pool.mjs";
import { screenPool } from "./screen.mjs";
import { listSignals } from "./signals.mjs";
import { runOptimization } from "./optimize.mjs";
import { evaluateFactorFromDb } from "./factor-service.mjs";
import { validateStrategyCode, strategyDoc, strategyTemplate } from "./custom-strategies.mjs";
import fs from "node:fs";
import path from "node:path";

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
  {
    type: "function",
    function: {
      name: "quant_screen_factors",
      description: "用多因子模型在选股池里打分排序（动量 + 低波动 + 均线偏离），返回得分最高的股票。用于回答“今天该关注哪些票”“帮我选几只强势股”。",
      parameters: {
        type: "object",
        properties: {
          topN: { type: "number", description: "返回前几名，默认 10，最大 30" },
          lookback: { type: "number", description: "动量/均线回看交易日，默认 60" },
          industry: { type: "string", description: "只看某个行业（模糊匹配），可选" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "quant_explain",
      description: "对一次回测做归因分析：收益由哪些标的贡献、成本吃掉多少、在不同行情环境下表现如何、最好的和最差的月份。用于回答“这个策略为什么赚/亏”“亏损主要来自哪里”。",
      parameters: {
        type: "object",
        properties: {
          backtestId: { type: "string", description: "回测 ID；省略则取最近一次成功的回测" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "quant_pool",
      description: "查看或刷新多因子选股池（内置的大中盘行业样本，约 130 只）。action=list 查看成员与行业分布，action=sync 重新校验并补充行业/估值。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "sync"], description: "list 或 sync" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "quant_signals",
      description: "读取最近一次多因子信号（收盘后自动生成）：买入候选、退出提醒、观察名单，以及晨报文件路径。用于回答“今天有什么信号”“该关注哪些票”。",
      parameters: {
        type: "object",
        properties: {
          date: { type: "string", description: "交易日 YYYY-MM-DD，省略则取最近一次" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "quant_optimize",
      description: "小规模参数寻优（带样本内/外分割）。必须给出参数范围，例如 ranges={\"fast\":[3,5,7],\"slow\":[10,20,30]}。返回样本外最优参数与过拟合诊断。组合数超过 12 组会被拒绝。",
      parameters: {
        type: "object",
        properties: {
          symbols: { type: "string", description: "逗号分隔代码或名称，最多 15 只" },
          strategy: { type: "string", description: "策略 ID，如 ma_cross" },
          ranges: { type: "object", description: "参数范围，键为参数名、值为候选数组" },
          objective: { type: "string", enum: ["sharpe", "calmar", "totalReturn", "excessReturn"], description: "优化目标" },
          from: { type: "string", description: "开始日期，默认两年前" },
          to: { type: "string", description: "结束日期，默认最新交易日" },
        },
        required: ["symbols", "strategy", "ranges"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "quant_strategy_spec",
      description: "获取自定义策略的开发规范与示例代码。写策略前必须先调用，确保返回结构、ctx 字段与限制理解正确。",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "quant_strategy_validate",
      description: "校验自定义策略代码（或已写入 strategies/ 目录的文件），并做一次 120 日小回测。写完后必须调用它确认没有报错，不要声称策略可用却未校验。",
      parameters: {
        type: "object",
        properties: {
          code: { type: "string", description: "策略源码；与 file 二选一" },
          file: { type: "string", description: "相对 agent-workspace 的路径，例如 strategies/my_ma.js" },
        },
        required: [],
      },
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
export async function runQuantTool(name, args, { db, dataRoot } = {}) {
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

  if (name === "quant_pool") {
    const action = String(a.action || "list");
    if (action === "sync") {
      const res = await syncPool(db);
      return {
        ok: true,
        summary: "选股池已刷新：" + res.valid + " 只有效",
        modelText: "选股池同步完成：校验 " + res.checked + " 只，有效 " + res.valid +
          " 只，覆盖 " + res.industries + " 个行业" + (res.invalid.length ? "；无效代码 " + res.invalid.join(",") : "") + "。",
      };
    }
    const members = poolSnapshot(db);
    if (!members.length) return { ok: false, summary: "选股池为空", modelText: "错误：选股池为空，请先执行 action=sync。" };
    const byIndustry = {};
    for (const m of members) byIndustry[m.industry || "未分类"] = (byIndustry[m.industry || "未分类"] || 0) + 1;
    const top = Object.entries(byIndustry).sort((x, y) => y[1] - x[1]).slice(0, 12)
      .map(([k, v]) => k + "×" + v).join("、");
    return {
      ok: true,
      summary: "选股池 " + members.length + " 只",
      modelText: "选股池（" + POOL_NAME + "）共 " + members.length + " 只，行业分布：" + top +
        "\n成员示例：" + members.slice(0, 15).map((m) => m.name + "(" + m.code + ")").join("、"),
    };
  }

  if (name === "quant_screen_factors") {
    const topN = Math.min(30, Math.max(1, Number(a.topN) || 10));
    const lookback = Math.min(250, Math.max(5, Number(a.lookback) || 60));
    const industry = String(a.industry || "").trim();
    let res = screenPool(db, { topN, lookback, industry });
    if (res.insufficient) {
      // 池子没数据时补一次行情再打分
      try {
        await syncPool(db);
        const members = poolSnapshot(db).map((m) => m.secid);
        await ensureBarsMany(db, members.slice(0, 140), { years: 2 });
        res = screenPool(db, { topN, lookback, industry });
      } catch (err) { /* 网络失败就按现状返回 */ }
    }
    if (!res.rows.length) {
      return {
        ok: false,
        summary: "行情不足，无法打分",
        modelText: "错误：选股池里只有 " + res.universe + " 只标的有足够历史行情（跳过 " + res.skipped +
          " 只）。请先在工作台「选股」页点一次「同步选股池行情」。",
      };
    }
    const lines = res.rows.map((r, i) =>
      (i + 1) + ". " + r.name + "（" + r.code + "，" + (r.industry || "未分类") + "）" +
      " 得分 " + fmtNum(r.score, 2) +
      "｜动量 " + (r.momentum === null ? "—" : fmtPct(r.momentum)) +
      "｜年化波动 " + (r.volatility === null ? "—" : fmtPct(r.volatility)) +
      "｜均线偏离 " + (r.maDistance === null ? "—" : fmtPct(r.maDistance)));
    return {
      ok: true,
      summary: "多因子打分完成，前 " + res.rows.length + " 名",
      modelText: "多因子打分（动量 1 / 低波动 0.5 / 均线偏离 0.5，回看 " + res.lookback + " 日，池内 " +
        res.universe + " 只，跳过 " + res.skipped + " 只数据不足）\n" + lines.join("\n"),
    };
  }

  if (name === "quant_explain") {
    let id = String(a.backtestId || "").trim();
    if (!id) {
      const latest = db.prepare(
        "SELECT id FROM backtests WHERE status = 'done' ORDER BY created_at DESC LIMIT 1"
      ).get();
      if (!latest) return { ok: false, summary: "没有可归因的回测", modelText: "错误：还没有完成过回测，请先跑一次回测。" };
      id = latest.id;
    }
    const row = db.prepare("SELECT * FROM backtests WHERE id = ?").get(id);
    if (!row) return { ok: false, summary: "回测不存在", modelText: "错误：找不到回测 " + id };
    const equity = db.prepare("SELECT date, equity, bench, cash, mv FROM backtest_equity WHERE bt_id = ? ORDER BY date").all(id);
    const trades = db.prepare("SELECT date, secid, side, qty, price, amount, fee, tax, pnl, reason FROM backtest_trades WHERE bt_id = ? ORDER BY id").all(id);
    const holdings = db.prepare("SELECT date, secid, qty, price, value, weight FROM backtest_holdings WHERE bt_id = ? ORDER BY date, secid").all(id);
    const config = JSON.parse(row.config_json || "{}");
    const attribution = computeAttribution({
      equity, trades, holdings,
      initialCash: Number(config.initialCash) || 100000,
      bench: equity.map((r) => ({ date: r.date, value: r.bench })),
    });
    const s = attribution.summary;
    const sym = attribution.bySymbol.slice(0, 5).map((x) =>
      (getSymbol(db, x.secid)?.name || x.secid.split(".")[1]) + " " + (x.realizedPnl >= 0 ? "+" : "") + fmtNum(x.realizedPnl, 0) +
      " 元（" + fmtPct(x.share) + "）").join("、");
    const worst = attribution.bySymbol.slice().sort((x, y) => x.realizedPnl - y.realizedPnl).slice(0, 3)
      .map((x) => (getSymbol(db, x.secid)?.name || x.secid.split(".")[1]) + " " + fmtNum(x.realizedPnl, 0)).join("、");
    const months = attribution.byMonth.slice().sort((x, y) => y.ret - x.ret);
    const bestMonth = months[0];
    const worstMonth = months[months.length - 1];
    const text = [
      "归因分析（回测 " + id + "）：",
      "- 区间收益 " + fmtPct(s.totalReturn) + "，期末 " + fmtNum(s.finalEquity, 0) + " 元，已实现盈亏 " + fmtNum(s.realizedPnl, 0) + " 元",
      "- 成本：佣金+税费合计 " + fmtNum(s.totalFees + s.totalTax, 0) + " 元，占初始资金 " + fmtPct(s.costRatio),
      "- 贡献前五：" + (sym || "无"),
      "- 拖累前三：" + (worst || "无"),
      "- 交易质量：胜率 " + fmtPct(attribution.byTrade.winRate, 1) + "，盈亏比 " + fmtNum(attribution.byTrade.payoffRatio, 2) +
        "，平均持股 " + fmtNum(attribution.byTrade.avgHoldDays, 1) + " 天",
      "- 持仓暴露：平均仓位 " + fmtPct(attribution.exposure.avgWeight) + "，平均持仓 " + fmtNum(attribution.exposure.avgPositions, 1) +
        " 只，在场时间占比 " + fmtPct(attribution.exposure.timeInMarket),
      "- 行情环境：上涨日 " + fmtNum(attribution.byRegime.up.days, 0) + " 天累计 " + fmtPct(attribution.byRegime.up.ret) +
        "，下跌日 " + fmtNum(attribution.byRegime.down.days, 0) + " 天累计 " + fmtPct(attribution.byRegime.down.ret),
      bestMonth ? "- 最佳月份 " + bestMonth.month + " " + fmtPct(bestMonth.ret) + "，最差月份 " + worstMonth.month + " " + fmtPct(worstMonth.ret) : "",
      attribution.notes && attribution.notes.length ? "- 说明：" + attribution.notes.join("；") : "",
    ].filter(Boolean).join("\n");
    return { ok: true, summary: "归因完成：" + id, modelText: text };
  }

  if (name === "quant_signals") {
    const sig = listSignals(db, String(a.date || "").slice(0, 10) || null);
    if (!sig.date) {
      return {
        ok: false,
        summary: "还没有生成过信号",
        modelText: "错误：还没有生成过信号。请在工作台「选股」页点一次「生成今日信号」，或等收盘后自动生成。",
      };
    }
    const line = (x, extra) => "- " + (x.name || x.secid) + "（" + (x.code || "") + (x.industry ? "，" + x.industry : "") + "）" + (extra || "");
    const buys = sig.buys.map((x) => line(x, " 得分 " + fmtNum(x.score, 2) + "，" + (x.reason || ""))).join("\n");
    const exits = sig.exits.map((x) => line(x, " " + (x.reason || ""))).join("\n");
    const watches = sig.watches.map((x) => line(x, " 得分 " + fmtNum(x.score, 2))).join("\n");
    const report = db.prepare("SELECT path FROM reports WHERE kind = 'signals' AND trade_date = ?").get(sig.date);
    return {
      ok: true,
      summary: "信号 " + sig.date + "：买入 " + sig.buys.length + "，退出 " + sig.exits.length,
      modelText: "多因子信号（" + sig.date + "）\n\n买入候选（" + sig.buys.length + "）：\n" + (buys || "（无）") +
        "\n\n退出提醒（" + sig.exits.length + "）：\n" + (exits || "（无）") +
        "\n\n观察（" + sig.watches.length + "）：\n" + (watches || "（无）") +
        (report ? "\n\n晨报文件：" + report.path : "") +
        "\n\n提示：信号由因子模型自动生成，不构成投资建议。",
    };
  }

  if (name === "quant_optimize") {
    if (!a.symbols || !a.strategy || !a.ranges) {
      return { ok: false, summary: "参数不全", modelText: "错误：symbols、strategy、ranges 都是必填的。" };
    }
    const r = await resolveSymbols(a.symbols, { limit: 15 });
    if (!r.symbols.length) return { ok: false, summary: "找不到标的", modelText: "错误：无法识别 " + a.symbols };
    const kind = String(a.strategy);
    if (!getStrategyDef(kind)) return { ok: false, summary: "未知策略", modelText: "错误：未知策略 " + kind };
    const days = allTradingDays(db);
    if (!days.length) return { ok: false, summary: "交易日历为空", modelText: "错误：交易日历为空。" };
    const to = String(a.to || "").slice(0, 10) || days[days.length - 1];
    const from = String(a.from || "").slice(0, 10) || days[Math.max(0, days.length - 500)];
    let comboCount = 1;
    for (const key of Object.keys(a.ranges)) {
      const arr = Array.isArray(a.ranges[key]) ? a.ranges[key] : String(a.ranges[key]).split(",");
      comboCount *= arr.filter((v) => Number.isFinite(Number(v))).length || 1;
    }
    if (comboCount > 12) {
      return {
        ok: false,
        summary: "组合太多（" + comboCount + "）",
        modelText: "错误：Agent 侧寻优最多 12 组参数，当前 " + comboCount + " 组。请缩小取值，或到工作台「回测」页跑完整寻优。",
      };
    }
    try {
      await ensureBarsMany(db, r.symbols.map((x) => x.secid), { years: 5 });
      const res = await runOptimization(db, {
        symbols: r.symbols.map((x) => x.secid),
        strategy: { kind, params: a.params || {} },
        ranges: a.ranges,
        from,
        to,
        objective: String(a.objective || "sharpe"),
        splitRatio: 0.7,
        maxCombos: 12,
        initialCash: Number(a.initialCash) || 100000,
      });
      const fmt = (row) => Object.keys(row.params).map((k) => k + "=" + row.params[k]).join(", ") +
        "｜样本内 " + fmtNum(row.is.objective, 2) + "｜样本外 " + fmtNum(row.oos.objective, 2) +
        "｜OOS 收益 " + fmtPct(row.oos.totalReturn) + "｜OOS 回撤 " + fmtPct(-row.oos.maxDrawdown);
      return {
        ok: true,
        summary: "寻优完成：样本外最优 " + fmtNum(res.bestByOOS.oos.objective, 2),
        modelText: "参数寻优（" + kind + "，目标 " + res.config.objective + "，分割点 " + res.config.splitDate + "）\n" +
          "- 样本内最优：" + fmt(res.bestByIS) + "\n" +
          "- 样本外最优：" + fmt(res.bestByOOS) + "\n" +
          "- 样本内外相关性 " + res.diagnostics.isOosCorr + "，样本内冠军在样本外排名 " +
          res.diagnostics.bestISRankOOS + "/" + res.diagnostics.validCount + "\n" +
          "- 诊断：" + res.diagnostics.notes.join("；") + "\n" +
          "结论请以样本外表现为准，不要直接采用样本内冠军。",
      };
    } catch (err) {
      return { ok: false, summary: "寻优失败", modelText: "错误：" + err.message };
    }
  }

  if (name === "quant_factor_eval") {
    const type = String(a.type || "momentum");
    const window = Math.min(250, Math.max(5, Number(a.window) || 60));
    const horizons = String(a.horizons || "5,10,20").split(",")
      .map((v) => Number(v.trim())).filter((v) => Number.isFinite(v) && v > 0 && v <= 60);
    try {
      const pool = poolSnapshot(db).length >= 10 ? poolSnapshot(db).map((m) => m.secid) : [];
      if (!pool.length) {
        await syncPool(db);
      }
      const secids = pool.length ? pool : poolSnapshot(db).map((m) => m.secid);
      const res = evaluateFactorFromDb(db, {
        secids,
        factor: { type, window },
        horizons: horizons.length ? horizons : [5, 10, 20],
        quantiles: 5,
      });
      const lines = res.results.filter((r) => !r.empty).map((r) =>
        "- " + r.horizon + " 日：IC 均值 " + fmtNum(r.summary.mean, 3) + "，IR " + fmtNum(r.summary.ir, 2) +
        "，正 IC 占比 " + fmtPct(r.summary.positiveRate, 0) + "，多空差 " + fmtPct(r.spread.topMinusBottom, 1) +
        "，单调性 " + fmtNum(r.monotonicity, 2) +
        "，分层 " + r.layered.map((l) => l.label + " " + fmtPct(l.meanForward, 1)).join(" / "));
      return {
        ok: true,
        summary: "因子检验完成：" + type + "（" + window + " 日）",
        modelText: "因子有效性检验（" + type + "，窗口 " + window + "，池内 " + (res.results[0]?.universe || 0) + " 只）\n" +
          lines.join("\n") + "\n\n结论提示：" + res.notes.join("；"),
      };
    } catch (err) {
      return { ok: false, summary: "因子检验失败", modelText: "错误：" + err.message };
    }
  }

  if (name === "quant_strategy_spec") {
    return {
      ok: true,
      summary: "自定义策略开发规范",
      modelText: strategyDoc() + "\n\n示例源码（可直接保存为 strategies/xxx.js）：\n```js\n" + strategyTemplate() + "\n```",
    };
  }

  if (name === "quant_strategy_validate") {
    let code = String(a.code || "");
    const file = String(a.file || "").trim();
    const root = dataRoot || process.env.DEEPSEEK_WEB_DATA || process.cwd();
    if (!code && file) {
      const abs = path.isAbsolute(file) ? file : path.join(root, "agent-workspace", file);
      try {
        code = fs.readFileSync(abs, "utf8");
      } catch (err) {
        return { ok: false, summary: "读不到策略文件", modelText: "错误：读取失败 " + abs + "（" + err.message + "）" };
      }
    }
    if (!code) return { ok: false, summary: "没有代码", modelText: "错误：code 与 file 至少给一个。" };

    const check = validateStrategyCode(code);
    if (!check.ok) {
      return {
        ok: false,
        summary: "策略校验未通过",
        modelText: "策略校验失败：\n" + check.errors.map((e) => "- " + e).join("\n") +
          (check.warnings.length ? "\n提示：\n" + check.warnings.map((w) => "- " + w).join("\n") : ""),
      };
    }

    // 快速回测：临时注册，跑完恢复，避免污染已启用的策略集
    const previous = getCustomStrategies();
    try {
      setCustomStrategies(previous.concat([Object.assign({}, check.definition, { file: file || "inline" })]));
      const symbols = listUniverse(db, DEFAULT_WATCHLIST).map((r) => r.secid).slice(0, 2);
      const days = allTradingDays(db);
      if (!symbols.length || days.length < 60) {
        return {
          ok: true,
          summary: "校验通过：" + check.definition.name,
          modelText: "策略「" + check.definition.name + "」校验通过（没有足够自选标的，跳过快测）。kind=" + check.definition.kind,
        };
      }
      await ensureBarsMany(db, symbols, { years: 3 }).catch(() => {});
      const to = days[days.length - 1];
      const from = days[Math.max(0, days.length - 120)];
      const res = await runBacktest(db, {
        from, to, symbols,
        strategy: { kind: check.definition.kind, params: check.definition.params || {} },
        initialCash: 200000,
      });
      const m = res.metrics;
      return {
        ok: true,
        summary: "校验通过：" + check.definition.name + "（成交 " + res.trades.length + " 笔）",
        modelText: "策略「" + check.definition.name + "」（kind=" + check.definition.kind + "）校验通过。\n" +
          "快速回测（" + symbols.length + " 只 × " + res.days + " 个交易日）：\n" +
          "- 成交 " + res.trades.length + " 笔，总收益 " + fmtPct(m.totalReturn) + "，最大回撤 " + fmtPct(-m.maxDrawdown) +
          "，夏普 " + fmtNum(m.sharpe, 2) + "\n" +
          (res.warnings && res.warnings.length ? "- 警告：" + res.warnings.join("；") + "\n" : "") +
          "提示：这只说明代码能跑通，不代表策略有效。建议再做样本外回测与多标的验证。",
      };
    } finally {
      setCustomStrategies(previous);
    }
  }

  return { ok: false, summary: "未知量化工具", modelText: "错误：未知工具 " + name };
}

export const QUANT_TOOL_NAMES = new Set(QUANT_TOOL_DEFS.map((t) => t.function.name));
