/**
 * 东方财富行情客户端（零依赖，仅用全局 fetch）
 *
 * 接口说明（实测 2026-11）：
 * - 日/分钟 K 线：push2his.eastmoney.com/api/qt/stock/kline/get
 *   data.klines 是字符串数组："日期,开,收,高,低,成交量(手),成交额,振幅%,涨跌幅%,涨跌额,换手率%"
 *   注意：开、收、高的顺序是 open,close,high,low，不是常见的 OHLC！
 * - 快照：push2.eastmoney.com/api/qt/ulist.np/get?secids=1.600519,0.000001
 *   f2 现价 f3 涨跌幅 f4 涨跌额 f5 成交量 f6 成交额 f12 代码 f13 市场 f14 名称
 *   f15 最高 f16 最低 f17 今开 f18 昨收 f20 总市值 f8 换手率
 * - 全市场列表：push2.eastmoney.com/api/qt/clist/get，fs 指定板块
 */
import { setTimeout as delay } from "node:timers/promises";

const KLINE_HOST = "https://push2his.eastmoney.com";
const QUOTE_HOST = "https://push2.eastmoney.com";
const SEARCH_HOST = "https://searchapi.eastmoney.com";
const TENCENT_HOST = "https://web.ifzq.gtimg.cn";

const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  "Referer": "https://quote.eastmoney.com/",
  "Accept": "application/json, text/plain, */*",
};

/** 周期 → 东财 klt 参数 */
export const PERIOD_KLT = { "1m": 1, "5m": 5, "15m": 15, "30m": 30, "60m": 60, "1d": 101, "1w": 102, "1M": 103 };
/** 复权 → 东财 fqt 参数 */
export const ADJ_FQT = { none: 0, qfq: 1, hfq: 2 };

/** 常用指数 */
export const INDICES = {
  sh: { secid: "1.000001", name: "上证指数" },
  sz: { secid: "0.399001", name: "深证成指" },
  hs300: { secid: "1.000300", name: "沪深300" },
  zz500: { secid: "1.000905", name: "中证500" },
  cyb: { secid: "0.399006", name: "创业板指" },
};

/* ---------------- 并发限流与重试 ---------------- */

class Limiter {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.queue = [];
  }

  async run(fn) {
    if (this.active >= this.max) {
      await new Promise((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

const limiter = new Limiter(6);

export class QuoteError extends Error {
  constructor(message, { status = 0, url = "" } = {}) {
    super(message);
    this.name = "QuoteError";
    this.status = status;
    this.url = url;
  }
}

async function fetchJson(url, { timeout = 15000, retries = 3 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      const res = await limiter.run(() => fetch(url, {
        headers: HEADERS,
        signal: AbortSignal.timeout(timeout),
      }));
      if (!res.ok) {
        throw new QuoteError("行情接口返回 HTTP " + res.status, { status: res.status, url });
      }
      const text = await res.text();
      if (!text.trim()) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new QuoteError("行情接口返回了非 JSON 内容", { status: res.status, url });
      }
    } catch (err) {
      lastErr = err;
      if (err instanceof QuoteError && err.status >= 400 && err.status < 500 && err.status !== 429) break;
      if (attempt < retries - 1) await delay(300 * Math.pow(2, attempt) + Math.random() * 200);
    }
  }
  throw lastErr || new QuoteError("行情接口请求失败", { url });
}

/* ---------------- secid 解析 ---------------- */

/**
 * 把用户输入的代码/名称片段归一化为 secid。
 * 支持 "600519"、"SH600519"、"1.600519"、"000001.SZ" 等写法。
 */
export function normalizeSecid(input, { market = null } = {}) {
  let raw = String(input || "").trim().toUpperCase();
  if (!raw) throw new QuoteError("股票代码不能为空。");
  raw = raw.replace(/\.(SH|SZ|BJ|SS)$/, (m) => (m === ".SZ" ? ".0" : ".1"));
  if (/^[01]\.\d{6}$/.test(raw)) return raw;
  const pref = raw.match(/^(SH|SZ|BJ)(\d{6})$/);
  if (pref) {
    const m = pref[1] === "SH" ? 1 : 0;
    return m + "." + pref[2];
  }
  const dotted = raw.match(/^(\d{6})\.([01])$/);
  if (dotted) return dotted[2] + "." + dotted[1];
  const code = raw.replace(/\D/g, "");
  if (!/^\d{6}$/.test(code)) throw new QuoteError("无法识别的股票代码：" + input);
  if (market !== null && market !== undefined) return Number(market) + "." + code;
  if (/^(6|9)/.test(code)) return "1." + code;
  return "0." + code;
}

export function splitSecid(secid) {
  const [market, code] = String(secid).split(".");
  return { market: Number(market), code: code || "" };
}

/** 板块判定：决定涨跌停幅度与是否 T+1 */
export function boardOf(code, name = "") {
  const c = String(code || "");
  const n = String(name || "");
  if (/^(43|83|87|88|92)/.test(c)) return "bj";
  if (/^68/.test(c)) return "star";
  if (/^(30|301|302)/.test(c)) return "gem";
  return "main";
}

/** 涨跌停比例：ST 5%，创业板/科创板 20%，北交所 30%，主板 10% */
export function limitRatioFor(code, name = "") {
  if (/(^|\*)ST/i.test(String(name || ""))) return 0.05;
  const board = boardOf(code, name);
  if (board === "gem" || board === "star") return 0.2;
  if (board === "bj") return 0.3;
  return 0.1;
}

/* ---------------- K 线 ---------------- */

function parseKlineRow(secid, row) {
  const parts = String(row).split(",");
  if (parts.length < 7) return null;
  const [date, open, close, high, low, volume, amount, amplitude, pct, chg, turnover] = parts;
  const bar = {
    date: date.length > 10 ? date.replace(" ", "T") : date,
    open: Number(open),
    high: Number(high),
    low: Number(low),
    close: Number(close),
    volume: Number(volume) || 0,
    amount: Number(amount) || 0,
    pct: pct === "-" || pct === "" ? null : Number(pct),
    turnover: turnover === "-" || turnover === "" ? null : Number(turnover),
  };
  if (![bar.open, bar.high, bar.low, bar.close].every(Number.isFinite)) return null;
  return bar;
}

/** 把 YYYY-MM-DD 变成东财要的 YYYYMMDD */
function dateArg(value, fallback) {
  const s = String(value || "").replace(/-/g, "").slice(0, 8);
  return s || fallback;
}

/** 按"根数"估算需要回溯多少天（东财的 lmt 参数在有 beg/end 时会被忽略，只能自己算 beg） */
export function estimateBeg(period, limit) {
  if (!limit || limit <= 0) return "0";
  const perDay = { "1m": 240, "5m": 48, "15m": 16, "30m": 8, "60m": 4, "1d": 1, "1w": 0.2, "1M": 0.05 }[period] || 1;
  // 1.6 倍冗余：交易日约占自然日的 68%，再留出余量
  const days = Math.ceil((limit / perDay) * 1.6) + 30;
  const d = new Date();
  d.setDate(d.getDate() - days);
  return dateArg(d.toISOString().slice(0, 10), "0");
}

/**
 * 腾讯 K 线（备用源）
 *
 * 东财对连续请求非常敏感，限流时整个 push2his 会直接断连。腾讯的 fqkline 接口
 * 结构稳定、字段少，作为日线兜底非常合适。
 * 只支持日线；复权用 qfq（腾讯的 qfqday 节点）。
 */
export async function fetchKlineTencent(secid, { adjust = "qfq", from = "", to = "", limit = 320 } = {}) {
  const { market, code } = splitSecid(secid);
  const sym = (market === 1 ? "sh" : "sz") + code;
  const count = Math.max(30, Math.min(3000, Number(limit) || 320));
  const fq = adjust === "none" ? "" : "qfq";
  const url = TENCENT_HOST + "/appstock/app/fqkline/get?param=" + encodeURIComponent(sym + ",day,,," + count + "," + fq);
  const json = await fetchJson(url, { timeout: 12000, retries: 2 });
  const node = json && json.data ? json.data[sym] : null;
  if (!node) throw new QuoteError("腾讯接口没有返回 " + sym + " 的 K 线");
  const rows = Array.isArray(node.qfqday) ? node.qfqday
    : Array.isArray(node.day) ? node.day
      : Array.isArray(node.hfqday) ? node.hfqday : [];
  const bars = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const date = String(row[0]).slice(0, 10);
    if (from && date < from) continue;
    if (to && date > to) continue;
    const open = Number(row[1]);
    const close = Number(row[2]);
    const high = Number(row[3]);
    const low = Number(row[4]);
    if (![open, close, high, low].every(Number.isFinite) || close <= 0) continue;
    bars.push({
      date,
      open,
      high,
      low,
      close,
      volume: Number(row[5]) || 0,
      amount: Number(row[6]) > 0 ? Number(row[6]) : 0,
      pct: null,
      turnover: null,
    });
  }
  bars.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { secid, code, name: "", provider: "tencent", adjust, period: "1d", bars };
}

/**
 * 拉取 K 线。
 * @param {string} secid 形如 1.600519
 * @param {object} opts { period, adjust, from, to, limit }
 * 说明：limit 只在调用方没有显式给 from 时生效（用估算起始日缩小请求体，再截尾部）。
 * 东方财富失败时（限流/断连）自动降级到腾讯，日线可用性因此不依赖单一数据源。
 */
export async function fetchKline(secid, opts = {}) {
  const { period = "1d", adjust = "qfq", from = "", to = "", limit = 0 } = opts;
  try {
    return await fetchKlineEastmoney(secid, opts);
  } catch (err) {
    if (period !== "1d") throw err;
    try {
      const fallback = await fetchKlineTencent(secid, { adjust, from, to, limit: limit || 320 });
      if (!fallback.bars.length) throw new Error("腾讯备用源也没有数据");
      return fallback;
    } catch (err2) {
      throw new QuoteError("东方财富与腾讯备用源都失败了：" + (err.message || err) + " / " + (err2.message || err2), { url: err.url });
    }
  }
}

async function fetchKlineEastmoney(secid, { period = "1d", adjust = "qfq", from = "", to = "", limit = 0 } = {}) {
  const klt = PERIOD_KLT[period];
  if (!klt) throw new QuoteError("不支持的周期：" + period);
  const fqt = ADJ_FQT[adjust] ?? 1;
  const beg = from ? dateArg(from, "0") : estimateBeg(period, limit);
  const params = new URLSearchParams({
    secid,
    fields1: "f1,f2,f3,f4,f5,f6",
    fields2: "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61",
    klt: String(klt),
    fqt: String(fqt),
    beg,
    end: dateArg(to, "20500101"),
  });
  const url = KLINE_HOST + "/api/qt/stock/kline/get?" + params.toString();
  const json = await fetchJson(url);
  if (!json || !json.data) throw new QuoteError("没有取到 " + secid + " 的 K 线（代码可能不存在或已退市）", { url });
  const rows = Array.isArray(json.data.klines) ? json.data.klines : [];
  let bars = rows.map((r) => parseKlineRow(secid, r)).filter(Boolean);
  if (limit > 0 && bars.length > limit) bars = bars.slice(-limit);
  return {
    secid,
    code: json.data.code || splitSecid(secid).code,
    name: json.data.name || "",
    preClose: Number(json.data.preKPrice) || null,
    adjust,
    period,
    bars,
  };
}

/* ---------------- 实时快照 ---------------- */

/** 单批上限：东财对 secids 数量较敏感，50 个一批较稳 */
const QUOTE_BATCH = 50;
const quoteCache = new Map();
const QUOTE_TTL_MS = 3000;

function parseQuote(item) {
  if (!item) return null;
  const market = Number(item.f13);
  const code = String(item.f12 || "");
  if (!code) return null;
  const secid = market + "." + code;
  const numOrNull = (v) => (v === "-" || v === "" || v === undefined || v === null || !Number.isFinite(Number(v)))
    ? null : Number(v);
  return {
    secid,
    code,
    market,
    name: String(item.f14 || ""),
    price: Number(item.f2) || 0,
    pct: Number(item.f3) || 0,
    change: Number(item.f4) || 0,
    volume: Number(item.f5) || 0,
    amount: Number(item.f6) || 0,
    high: Number(item.f15) || 0,
    low: Number(item.f16) || 0,
    open: Number(item.f17) || 0,
    preClose: Number(item.f18) || 0,
    totalCap: Number(item.f20) || 0,
    floatCap: Number(item.f21) || 0,
    pe: numOrNull(item.f9),
    pb: numOrNull(item.f23),
    industry: String(item.f100 || "").trim(),
    turnover: item.f8 === "-" ? null : Number(item.f8),
  };
}

/**
 * 批量拉取实时快照。带 3 秒进程内缓存，模拟盘高频轮询不会打爆接口。
 * @param {string[]} secids
 */
export async function fetchSnapshot(secids, { ttl = QUOTE_TTL_MS, force = false } = {}) {
  const list = [...new Set(secids.filter(Boolean))];
  const now = Date.now();
  const result = new Map();
  const missing = [];
  for (const s of list) {
    const hit = quoteCache.get(s);
    if (!force && hit && now - hit.at < ttl) result.set(s, hit.data);
    else missing.push(s);
  }
  for (let i = 0; i < missing.length; i += QUOTE_BATCH) {
    const batch = missing.slice(i, i + QUOTE_BATCH);
    const params = new URLSearchParams({
      secids: batch.join(","),
      fltt: "2",
      invt: "2",
      fields: "f2,f3,f4,f5,f6,f8,f9,f12,f13,f14,f15,f16,f17,f18,f20,f21,f23,f100",
    });
    const url = QUOTE_HOST + "/api/qt/ulist.np/get?" + params.toString();
    const json = await fetchJson(url);
    const diff = json && json.data && Array.isArray(json.data.diff) ? json.data.diff : [];
    for (const item of diff) {
      const q = parseQuote(item);
      if (q) {
        result.set(q.secid, q);
        quoteCache.set(q.secid, { at: now, data: q });
      }
    }
  }
  return list.map((s) => result.get(s)).filter(Boolean);
}

/* ---------------- 全市场列表 ---------------- */

const LIST_FS = {
  // 沪深 A 股（主板 + 创业板 + 科创板）
  a: "m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23",
  sh: "m:1+t:2,m:1+t:23",
  sz: "m:0+t:6,m:0+t:80",
  // 指数
  index: "m:1+t:1,m:0+t:5",
};

/**
 * 分页拉取股票列表（按涨跌幅排序），用于选股与同步全市场。
 */
export async function fetchList({ page = 1, size = 100, sort = "f3", order = 1, scope = "a" } = {}) {
  const fs = LIST_FS[scope] || LIST_FS.a;
  const params = new URLSearchParams({
    pn: String(page),
    pz: String(size),
    po: String(order),
    np: "1",
    fltt: "2",
    invt: "2",
    fid: sort,
    fs,
    fields: "f2,f3,f4,f5,f6,f8,f12,f13,f14,f20",
  });
  const url = QUOTE_HOST + "/api/qt/clist/get?" + params.toString();
  const json = await fetchJson(url);
  const data = (json && json.data) || {};
  const diff = Array.isArray(data.diff) ? data.diff : [];
  return {
    total: Number(data.total) || 0,
    items: diff.map((item) => {
      const q = parseQuote(item);
      if (!q) return null;
      return { ...q, board: boardOf(q.code, q.name), type: scope === "index" ? "index" : "stock" };
    }).filter(Boolean),
  };
}

/* ---------------- 搜索 ---------------- */

/**
 * 按代码或名称搜索标的（东财 suggest 接口）。
 */
export async function searchSymbols(keyword, limit = 10) {
  const kw = String(keyword || "").trim();
  if (!kw) return [];
  const params = new URLSearchParams({
    input: kw,
    type: "14",
    token: "D43BF722C8E33BDC906FB84D85E326E8",
    count: String(limit),
  });
  const url = SEARCH_HOST + "/api/suggest/get?" + params.toString();
  const json = await fetchJson(url, { timeout: 8000, retries: 2 });
  const raw = json && json.QuotationCodeTable && Array.isArray(json.QuotationCodeTable.Data)
    ? json.QuotationCodeTable.Data
    : [];
  return raw
    .filter((item) => item && item.Code && /^\d{6}$/.test(item.Code))
    .map((item) => {
      const market = Number(item.MktNum === "1" ? 1 : item.MktNum === "0" ? 0 : 0);
      const code = String(item.Code);
      return {
        secid: market + "." + code,
        code,
        market,
        name: String(item.Name || ""),
        type: item.SecurityTypeName || "stock",
        board: boardOf(code, item.Name),
      };
    });
}

/** 清空行情缓存（测试用） */
export function clearQuoteCache() {
  quoteCache.clear();
}
