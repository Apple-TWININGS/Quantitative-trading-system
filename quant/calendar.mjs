/**
 * 交易日历
 *
 * A 股没有稳定的公开日历接口，最可靠的做法是拿上证指数（1.000001）的日线：
 * 有 K 线的日期就是交易日。指数日线同时用作基准与交易日历来源。
 */
import { readBars, upsertBars, barRange } from "./db.mjs";
import { fetchKline, QuoteError } from "./market.mjs";

export const CALENDAR_SECID = "1.000001"; // 上证指数
const CAL_TTL_MS = 6 * 60 * 60 * 1000;

let calCache = { at: 0, days: [] };

/** 从数据库读交易日（升序 YYYY-MM-DD） */
export function tradingDays(db, from = "", to = "") {
  const rows = readBars(db, CALENDAR_SECID, { period: "1d", adj: "qfq", from: from || null, to: to || null });
  return rows.map((r) => r.date);
}

/** 带进程内缓存的"全部交易日"列表，回测与模拟盘高频使用 */
export function allTradingDays(db) {
  if (Date.now() - calCache.at < CAL_TTL_MS && calCache.days.length) return calCache.days;
  const days = tradingDays(db);
  calCache = { at: Date.now(), days };
  return days;
}

export function invalidateCalendar() {
  calCache = { at: 0, days: [] };
}

export function isTradingDay(db, date) {
  const days = allTradingDays(db);
  return days.includes(date);
}

/** 不晚于给定日期的最后一个交易日 */
export function latestTradingDayOnOrBefore(db, date) {
  const days = allTradingDays(db);
  for (let i = days.length - 1; i >= 0; i -= 1) {
    if (days[i] <= date) return days[i];
  }
  return null;
}

/** 严格早于给定日期的最后一个交易日 */
export function previousTradingDay(db, date) {
  const days = allTradingDays(db);
  for (let i = days.length - 1; i >= 0; i -= 1) {
    if (days[i] < date) return days[i];
  }
  return null;
}

/** 区间内的交易日（含头含尾，文本比较即可，因为格式统一） */
export function daysBetween(db, from, to) {
  return allTradingDays(db).filter((d) => d >= from && d <= to);
}

/**
 * 确保日历数据可用。首次调用会拉 10 年指数日线。
 * @returns {Promise<{synced:boolean, days:number}>}
 */
export async function ensureCalendar(db, { years = 10, force = false } = {}) {
  const range = barRange(db, CALENDAR_SECID, "1d", "qfq");
  const needSync = force || !range || !range.n;
  if (needSync) {
    const limit = Math.ceil(years * 244);
    const res = await fetchKline(CALENDAR_SECID, { period: "1d", adjust: "qfq", limit });
    upsertBars(db, CALENDAR_SECID, "1d", "qfq", res.bars);
    invalidateCalendar();
  } else {
    // 增量：补齐最近 10 天（含今天之前的新交易日）
    const days = allTradingDays(db);
    const last = days.length ? days[days.length - 1] : "";
    const today = new Date().toISOString().slice(0, 10);
    if (!last || last < today) {
      const res = await fetchKline(CALENDAR_SECID, { period: "1d", adjust: "qfq", from: last || undefined, limit: 30 });
      if (res.bars.length) {
        upsertBars(db, CALENDAR_SECID, "1d", "qfq", res.bars);
        invalidateCalendar();
      }
    }
  }
  const days = allTradingDays(db);
  return { synced: needSync, days: days.length, first: days[0] || null, last: days[days.length - 1] || null };
}

/** 当前是否处于 A 股连续竞价时段（仅按时间判断，不含节假日） */
export function marketClock(now = new Date()) {
  const day = now.getDay();
  const weekday = day >= 1 && day <= 5;
  const minutes = now.getHours() * 60 + now.getMinutes();
  const sessions = [
    [9 * 60 + 30, 11 * 60 + 30],
    [13 * 60, 15 * 60],
  ];
  const inSession = sessions.some(([a, b]) => minutes >= a && minutes <= b);
  const phase = !weekday
    ? "weekend"
    : minutes < 9 * 60 + 15 ? "pre"
      : minutes < 9 * 60 + 30 ? "auction"
        : inSession ? "open"
          : minutes < 11 * 60 + 30 ? "break"
            : minutes < 13 * 60 ? "lunch"
              : minutes <= 15 * 60 ? "open" : "closed";
  return {
    weekday,
    phase,
    isOpen: weekday && phase === "open",
    minutes,
    time: now.toTimeString().slice(0, 8),
  };
}

export { QuoteError };
