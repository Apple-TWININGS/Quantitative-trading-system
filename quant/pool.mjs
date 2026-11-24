/**
 * 选股池
 *
 * 东财的"全市场列表"接口（clist）限流严重且不稳定，所以这里内置一份
 * 覆盖主要行业的 A 股大中盘名单，用**实时快照**逐批校验：能拿到行情的才是有效标的，
 * 顺便把行业、市盈率、市净率、市值一并补进 symbols 表。
 *
 * 这份名单不是"全市场"，而是"可交易的流动性样本"——多因子截面选股需要的正是这个。
 * 用户可以随时通过自选池/API 往里加自己的标的。
 */
import { fetchSnapshot } from "./market.mjs";
import { upsertSymbols, upsertSymbolQuotes, listUniverse, addUniverse, getMeta, setMeta, nowIso, getSymbol } from "./db.mjs";

export const POOL_NAME = "全市场池";

/** 代码 → secid（沪市 6/9 开头，深市 0/3 开头） */
export function codeToSecid(code) {
  const c = String(code);
  return (/^(6|9)/.test(c) ? "1." : "0.") + c;
}

/**
 * 大中盘流动性样本（按行业分组，非穷举）。
 * 失效代码会在同步时被自动剔除，不会污染选股池。
 */
export const POOL_CODES = [
  // 银行
  "600036", "601398", "601288", "601988", "601939", "000001", "600000", "601166", "601328", "002142",
  // 保险券商
  "601318", "601601", "601628", "601336", "600030", "601211", "600837", "000776", "601688", "600999", "601066",
  // 白酒食品
  "600519", "000858", "000568", "600809", "002304", "600779", "603369", "600887", "603288", "000895", "002714", "000876",
  // 医药
  "600276", "300760", "603259", "000538", "600196", "002821", "300347", "600436", "000661",
  // 家电
  "000333", "000651", "600690", "002508", "002032",
  // 汽车
  "002594", "601633", "600104", "601238", "000625", "601127",
  // 新能源
  "300750", "002460", "002466", "601012", "002129", "300274", "688599", "002074",
  // 半导体电子
  "688981", "603501", "002371", "688012", "603986", "002049", "600584", "688008",
  "002475", "300433", "002241", "002415", "002230", "000725", "600703",
  // 通信计算机
  "600050", "601728", "600941", "000063", "600588", "002410", "300454", "600845", "002405",
  // 地产建筑建材
  "000002", "600048", "001979", "600383", "601668", "601186", "601390", "600585",
  // 有色钢铁
  "600019", "601899", "603993", "600362", "000630", "601600", "600111",
  // 化工
  "600309", "600426", "002648",
  // 煤炭石油电力
  "601088", "600188", "601857", "600028", "601225", "600900", "600886", "601985", "003816",
  // 交运
  "601111", "600029", "601006", "600009", "601919",
  // 机械军工
  "600031", "000157", "601766", "002008", "600893", "000768", "600760",
  // 农业消费零售传媒
  "300498", "002311", "601888", "600415", "603605", "603833", "002027", "300413", "002624",
  // 医药流通与其他
  "601607", "600436", "600585",
];

const QUOTE_BATCH = 50;

/**
 * 同步选股池：校验代码、补全行业与估值、写入自选池。
 * @returns {Promise<{checked:number, valid:number, invalid:string[], industries:number}>}
 */
export async function syncPool(db) {
  const secids = [...new Set(POOL_CODES.map(codeToSecid))];
  const valid = [];
  const invalid = [];
  for (let i = 0; i < secids.length; i += QUOTE_BATCH) {
    const batch = secids.slice(i, i + QUOTE_BATCH);
    let quotes = [];
    try {
      quotes = await fetchSnapshot(batch, { force: true });
    } catch (err) {
      // 单批失败不算整体失败，交给下一批
      quotes = [];
    }
    const got = new Set(quotes.map((q) => q.secid));
    for (const secid of batch) {
      if (!got.has(secid)) invalid.push(secid);
    }
    if (quotes.length) {
      upsertSymbols(db, quotes.map((q) => ({
        secid: q.secid,
        code: q.code,
        market: q.market,
        name: q.name,
        board: "main",
        type: "stock",
        industry: q.industry,
        pe: q.pe,
        pb: q.pb,
        marketCap: q.totalCap,
        floatCap: q.floatCap,
      })));
      upsertSymbolQuotes(db, quotes);
      addUniverse(db, POOL_NAME, quotes.map((q) => q.secid));
      valid.push(...quotes.map((q) => q.secid));
    }
  }
  setMeta(db, "pool_synced_at", nowIso());
  const rows = listUniverse(db, POOL_NAME);
  const industries = new Set(rows.map((r) => getSymbol(db, r.secid)?.industry).filter(Boolean));
  return { checked: secids.length, valid: new Set(valid).size, invalid, industries: industries.size };
}

/** 池子不存在或太小就同步一次；返回是否触发了同步 */
export async function ensurePool(db, { minSize = 40 } = {}) {
  const size = listUniverse(db, POOL_NAME).length;
  if (getMeta(db, "pool_seeded") === "1" && size >= minSize) return false;
  await syncPool(db);
  if (listUniverse(db, POOL_NAME).length >= minSize) setMeta(db, "pool_seeded", "1");
  return true;
}

/** 读取池子的标的与行业、市值，供因子选股与风控使用 */
export function poolSnapshot(db, name = POOL_NAME) {
  return listUniverse(db, name).map((r) => {
    const info = getSymbol(db, r.secid) || {};
    return {
      secid: r.secid,
      code: info.code || r.secid.split(".")[1],
      name: info.name || "",
      industry: info.industry || "",
      pe: info.pe ?? null,
      pb: info.pb ?? null,
      marketCap: info.market_cap ?? null,
      floatCap: info.float_cap ?? null,
    };
  });
}
