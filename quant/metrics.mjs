// 回测绩效指标库。
// 约定：
// 1. 纯函数、零第三方依赖，不读写文件，也不发起网络请求。
// 2. 收益率、回撤和波动率均使用小数口径（0.01 表示 1%）。
// 3. 所有数值结果都是有限数；分母缺失、为 0 或计算溢出时返回 0。
// 4. 日期只使用字符串，不向调用方返回 Date 对象。

const DEFAULT_PERIODS_PER_YEAR = 252;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * 将输入转换为有限数；非数值、NaN 和正负无穷均视为缺失。
 * @param {unknown} value 待转换的值
 * @returns {number|null} 有限数，或 null
 */
function toFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 把非有限结果归零，保证对外返回值始终是有限数。
 * @param {number} value 计算结果
 * @returns {number} 有限数或 0
 */
function finiteOrZero(value) {
  return Number.isFinite(value) ? value : 0;
}

/**
 * 规整年化周期；缺失或非正数时回退到 252。
 * @param {unknown} periodsPerYear 年化周期
 * @returns {number} 正的最新年化周期
 */
function normalizePeriods(periodsPerYear) {
  const periods = toFiniteNumber(periodsPerYear);
  return periods !== null && periods > 0 ? periods : DEFAULT_PERIODS_PER_YEAR;
}

/**
 * 过滤净值序列中的无效项，同时复制为只含 date/equity 的对象。
 * 不排序、不修改入参；调用方应按日期升序传入。
 * @param {unknown} equity 净值序列
 * @returns {Array<{date: string, equity: number}>} 有效净值点
 */
function normalizeEquity(equity) {
  if (!Array.isArray(equity)) {
    return [];
  }
  const points = [];
  for (const item of equity) {
    if (!item || typeof item.date !== "string") {
      continue;
    }
    const value = toFiniteNumber(item.equity);
    if (value === null) {
      continue;
    }
    points.push({ date: item.date, equity: value });
  }
  return points;
}

/**
 * 过滤收益序列中的无效项。
 * @param {unknown} returns 收益数组
 * @returns {number[]} 有效收益
 */
function normalizeReturns(returns) {
  if (!Array.isArray(returns)) {
    return [];
  }
  const values = [];
  for (const item of returns) {
    const value = toFiniteNumber(item);
    if (value !== null) {
      values.push(value);
    }
  }
  return values;
}

/**
 * 过滤基准序列中的无效项。
 * @param {unknown} bench 基准序列
 * @returns {Array<{date: string, value: number}>} 有效基准点
 */
function normalizeBench(bench) {
  if (!Array.isArray(bench)) {
    return [];
  }
  const points = [];
  for (const item of bench) {
    if (!item || typeof item.date !== "string") {
      continue;
    }
    const value = toFiniteNumber(item.value);
    if (value === null) {
      continue;
    }
    points.push({ date: item.date, value });
  }
  return points;
}

/**
 * 算术平均数；空数组和非有限累加均返回 0。
 * @param {number[]} values 数值数组
 * @returns {number} 平均数
 */
function mean(values) {
  if (values.length === 0) {
    return 0;
  }
  let sum = 0;
  for (const value of values) {
    sum += value;
    if (!Number.isFinite(sum)) {
      return 0;
    }
  }
  return finiteOrZero(sum / values.length);
}

/**
 * 样本标准差（分母 n - 1）；样本不足 2 个或方差为 0 时返回 0。
 * @param {number[]} values 数值数组
 * @returns {number} 样本标准差
 */
function sampleStandardDeviation(values) {
  if (values.length < 2) {
    return 0;
  }
  const average = mean(values);
  let squaredSum = 0;
  for (const value of values) {
    const delta = value - average;
    squaredSum += delta * delta;
    if (!Number.isFinite(squaredSum)) {
      return 0;
    }
  }
  const variance = squaredSum / (values.length - 1);
  return variance > 0 ? finiteOrZero(Math.sqrt(variance)) : 0;
}

/**
 * 把 "YYYY-MM-DD..." 日期字符串转换为 UTC 日序号，仅用于计算日历天数。
 * 无法解析时返回 null。
 * @param {string} date 日期字符串
 * @returns {number|null} UTC 日序号
 */
function dayNumber(date) {
  if (typeof date !== "string") {
    return null;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const utcMs = Date.UTC(year, month - 1, day);
  return Number.isFinite(utcMs) ? Math.floor(utcMs / MS_PER_DAY) : null;
}

/**
 * 计算两个日期字符串之间的日历天数；结束日期早于开始日期时返回 0。
 * 日期无法解析时也返回 0，避免产生 NaN。
 * @param {string} startDate 开始日期
 * @param {string} endDate 结束日期
 * @returns {number} 日历天数
 */
function calendarDaysBetween(startDate, endDate) {
  const start = dayNumber(startDate);
  const end = dayNumber(endDate);
  if (start === null || end === null) {
    return 0;
  }
  return Math.max(0, end - start);
}

/**
 * 从日期字符串取得月份键（YYYY-MM）；无法解析时返回 null。
 * @param {string} date 日期字符串
 * @returns {string|null} 月份键
 */
function monthOf(date) {
  if (typeof date !== "string") {
    return null;
  }
  const match = /^(\d{4})-(\d{2})/.exec(date);
  if (!match) {
    return null;
  }
  const month = Number(match[2]);
  return month >= 1 && month <= 12 ? `${match[1]}-${match[2]}` : null;
}

/**
 * 两净值点之间的简单收益率；起点为 0 时无定义，按约定返回 0。
 * @param {number} startValue 起始净值
 * @param {number} endValue 结束净值
 * @returns {number} 收益率
 */
function relativeReturn(startValue, endValue) {
  if (startValue === 0) {
    return 0;
  }
  return finiteOrZero(endValue / startValue - 1);
}

/**
 * 由净值序列计算逐日收益。
 * 首日没有前值，按约定 ret 为 0；前一净值为 0 时无法定义收益率，也返回 0。
 * @param {Array<{date: string, equity: number}>} equity 按日期升序的净值序列
 * @returns {Array<{date: string, ret: number}>} 逐日收益
 */
export function dailyReturns(equity) {
  const points = normalizeEquity(equity);
  const result = [];
  for (let i = 0; i < points.length; i += 1) {
    if (i === 0) {
      result.push({ date: points[i].date, ret: 0 });
      continue;
    }
    const previous = points[i - 1].equity;
    const current = points[i].equity;
    result.push({
      date: points[i].date,
      ret: previous === 0 ? 0 : finiteOrZero(current / previous - 1),
    });
  }
  return result;
}

/**
 * 计算每个净值点相对历史最高净值的回撤。
 * 回撤为负数小数（-0.12 表示回撤 12%）；历史最高净值不大于 0 时无法定义
 * 百分比回撤，返回 0。
 * @param {Array<{date: string, equity: number}>} equity 按日期升序的净值序列
 * @returns {Array<{date: string, dd: number}>} 回撤序列
 */
export function drawdownSeries(equity) {
  const points = normalizeEquity(equity);
  const result = [];
  let peak = null;
  for (const point of points) {
    if (peak === null || point.equity > peak) {
      peak = point.equity;
    }
    const dd =
      peak !== null && peak > 0 && point.equity < peak
        ? finiteOrZero(point.equity / peak - 1)
        : 0;
    result.push({ date: point.date, dd });
  }
  return result;
}

/**
 * 计算最大回撤及关键日期。
 * mdd 为正数小数（0.32 表示回撤 32%）；durationDays 是前高到谷底的日历天数；
 * 谷底后首次回到前高所在日期为 recoverDate，若始终未恢复则为 null。
 * 没有回撤、样本不足或日期无法解析时，相关日期为 null、天数为 0。
 * @param {Array<{date: string, equity: number}>} equity 按日期升序的净值序列
 * @returns {{
 *   mdd: number,
 *   peakDate: string|null,
 *   troughDate: string|null,
 *   recoverDate: string|null,
 *   durationDays: number
 * }} 最大回撤信息
 */
export function maxDrawdown(equity) {
  const points = normalizeEquity(equity);
  if (points.length < 2) {
    return {
      mdd: 0,
      peakDate: null,
      troughDate: null,
      recoverDate: null,
      durationDays: 0,
    };
  }

  let peakValue = points[0].equity;
  let peakIndex = 0;
  let deepestPeakValue = 0;
  let deepestPeakDate = null;
  let deepestTroughDate = null;
  let deepestTroughIndex = -1;
  let mdd = 0;

  for (let i = 1; i < points.length; i += 1) {
    const point = points[i];
    if (point.equity > peakValue) {
      peakValue = point.equity;
      peakIndex = i;
    }

    // 仅当历史最高净值为正时，百分比回撤才有意义。
    if (peakValue > 0 && point.equity < peakValue) {
      const drawdown = finiteOrZero(1 - point.equity / peakValue);
      if (drawdown > mdd) {
        mdd = drawdown;
        deepestPeakValue = peakValue;
        deepestPeakDate = points[peakIndex].date;
        deepestTroughDate = point.date;
        deepestTroughIndex = i;
      }
    }
  }

  if (mdd <= 0) {
    return {
      mdd: 0,
      peakDate: null,
      troughDate: null,
      recoverDate: null,
      durationDays: 0,
    };
  }

  let recoverDate = null;
  for (let i = deepestTroughIndex + 1; i < points.length; i += 1) {
    if (points[i].equity >= deepestPeakValue) {
      recoverDate = points[i].date;
      break;
    }
  }

  const durationDays = calendarDaysBetween(
    deepestPeakDate,
    deepestTroughDate,
  );

  return {
    mdd: finiteOrZero(mdd),
    peakDate: deepestPeakDate,
    troughDate: deepestTroughDate,
    recoverDate,
    durationDays: finiteOrZero(durationDays),
  };
}

/**
 * 计算策略收益的夏普比率。
 * rf 为年化无风险利率，日度无风险收益为 rf / periodsPerYear；
 * 年化波动率使用日收益样本标准差（分母 n - 1）乘以 sqrt(periodsPerYear)。
 * 收益样本不足 2 个或波动率为 0 时，按有限数口径返回 0。
 * @param {number[]} returns 小数日收益数组
 * @param {number} [rf=0] 年化无风险利率
 * @param {number} [periodsPerYear=252] 年化周期
 * @returns {number} 夏普比率
 */
export function sharpeRatio(returns, rf = 0, periodsPerYear = 252) {
  const values = normalizeReturns(returns);
  if (values.length < 2) {
    return 0;
  }
  const periods = normalizePeriods(periodsPerYear);
  const riskFree = toFiniteNumber(rf) ?? 0;
  const dailyRiskFree = finiteOrZero(riskFree / periods);
  const excess = values.map((value) => finiteOrZero(value - dailyRiskFree));
  const annualVol = annualVolatility(values, periods);
  if (annualVol === 0) {
    return 0;
  }
  return finiteOrZero((mean(excess) * periods) / annualVol);
}

/**
 * 计算索提诺比率。
 * 分子为日均超额收益乘以 periodsPerYear；分母只用收益中低于日度 rf 的部分
 * 计算下行偏差：sqrt(sum(min(excess, 0)^2) / n) * sqrt(periodsPerYear)。
 * 无下行偏差或样本不足 2 个时返回 0，不返回 Infinity。
 * @param {number[]} returns 小数日收益数组
 * @param {number} [rf=0] 年化无风险利率
 * @param {number} [periodsPerYear=252] 年化周期
 * @returns {number} 索提诺比率
 */
export function sortinoRatio(returns, rf = 0, periodsPerYear = 252) {
  const values = normalizeReturns(returns);
  if (values.length < 2) {
    return 0;
  }
  const periods = normalizePeriods(periodsPerYear);
  const riskFree = toFiniteNumber(rf) ?? 0;
  const dailyRiskFree = finiteOrZero(riskFree / periods);
  const excess = values.map((value) => finiteOrZero(value - dailyRiskFree));
  let downsideSquares = 0;
  for (const value of excess) {
    if (value < 0) {
      downsideSquares += value * value;
    }
  }
  const downsideDeviation = Math.sqrt(downsideSquares / values.length);
  if (!Number.isFinite(downsideDeviation) || downsideDeviation === 0) {
    return 0;
  }
  const annualDownside = downsideDeviation * Math.sqrt(periods);
  if (!Number.isFinite(annualDownside) || annualDownside === 0) {
    return 0;
  }
  return finiteOrZero((mean(excess) * periods) / annualDownside);
}

/**
 * 按首末净值计算年复合增长率（CAGR），时间按 days / 365.25 年折算。
 * 首净值为 0 或负数、末净值为负数、时间跨度为 0，或结果溢出时返回 0；
 * 末净值为 0 时按 -1（-100%）处理。
 * @param {Array<{date: string, equity: number}>} equity 按日期升序的净值序列
 * @returns {number} 年复合增长率
 */
export function annualReturn(equity) {
  const points = normalizeEquity(equity);
  if (points.length < 2) {
    return 0;
  }
  const first = points[0].equity;
  const last = points[points.length - 1].equity;
  if (first <= 0 || last < 0) {
    return 0;
  }
  const days = calendarDaysBetween(
    points[0].date,
    points[points.length - 1].date,
  );
  if (days <= 0) {
    return 0;
  }
  const growth = last / first;
  const value = Math.pow(growth, 365.25 / days) - 1;
  return finiteOrZero(value);
}

/**
 * 计算年化波动率：日收益样本标准差（分母 n - 1）乘以 sqrt(periodsPerYear)。
 * 样本不足 2 个或波动率为 0 时返回 0。
 * @param {number[]} returns 小数日收益数组
 * @param {number} [periodsPerYear=252] 年化周期
 * @returns {number} 年化波动率
 */
export function annualVolatility(returns, periodsPerYear = 252) {
  const values = normalizeReturns(returns);
  if (values.length < 2) {
    return 0;
  }
  const periods = normalizePeriods(periodsPerYear);
  return finiteOrZero(sampleStandardDeviation(values) * Math.sqrt(periods));
}

/**
 * 计算月度收益。
 * 首月没有"上月末"可比，按约定返回 0；之后每月末净值对比上月末净值。
 * 数据不足一个完整月时也会返回当前月份，ret 为 0；空序列返回空数组。
 * @param {Array<{date: string, equity: number}>} equity 按日期升序的净值序列
 * @returns {Array<{month: string, ret: number}>} 月度收益
 */
export function monthlyReturns(equity) {
  const points = normalizeEquity(equity);
  if (points.length === 0) {
    return [];
  }
  let currentMonth = monthOf(points[0].date);
  if (currentMonth === null) {
    return [];
  }

  const result = [];
  let previousMonthEnd = null;
  let monthEnd = points[0].equity;

  for (let i = 1; i < points.length; i += 1) {
    const point = points[i];
    const pointMonth = monthOf(point.date);
    if (pointMonth === null) {
      continue;
    }
    if (pointMonth !== currentMonth) {
      result.push({
        month: currentMonth,
        ret:
          previousMonthEnd === null
            ? 0
            : relativeReturn(previousMonthEnd, monthEnd),
      });
      previousMonthEnd = monthEnd;
      currentMonth = pointMonth;
    }
    monthEnd = point.equity;
  }

  result.push({
    month: currentMonth,
    ret:
      previousMonthEnd === null
        ? 0
        : relativeReturn(previousMonthEnd, monthEnd),
  });
  return result;
}

/**
 * 汇总已平仓交易的统计指标。
 * 平仓口径：pnl 为有限数，且 side 缺省、为 sell 或为"卖出"；buy 等开仓记录不计入。
 * totalFees 和 totalTurnover 则汇总全部有效成交记录（包括开仓）。
 * 无亏损交易时 profitFactor 按有限数口径返回 0，避免 Infinity。
 * @param {unknown} trades 成交数组
 * @returns {{
 *   winRate: number,
 *   profitFactor: number,
 *   avgWin: number,
 *   avgLoss: number,
 *   payoffRatio: number,
 *   tradeCount: number,
 *   totalFees: number,
 *   totalTurnover: number
 * }} 交易统计
 */
function computeTradeStats(trades) {
  const source = Array.isArray(trades) ? trades : [];
  const closedPnls = [];
  let totalFees = 0;
  let totalTurnover = 0;

  for (const trade of source) {
    if (!trade || typeof trade !== "object") {
      continue;
    }
    const fee = toFiniteNumber(trade.fee);
    const amount = toFiniteNumber(trade.amount);
    if (fee !== null) {
      totalFees = finiteOrZero(totalFees + fee);
    }
    if (amount !== null) {
      totalTurnover = finiteOrZero(totalTurnover + amount);
    }

    const pnl = toFiniteNumber(trade.pnl);
    if (pnl === null) {
      continue;
    }
    const rawSide =
      typeof trade.side === "string" ? trade.side.trim().toLowerCase() : "";
    const isClosedSell =
      rawSide === "" || rawSide === "sell" || rawSide === "卖出";
    if (isClosedSell) {
      closedPnls.push(pnl);
    }
  }

  let winCount = 0;
  let lossCount = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  for (const pnl of closedPnls) {
    if (pnl > 0) {
      winCount += 1;
      grossProfit = finiteOrZero(grossProfit + pnl);
    } else if (pnl < 0) {
      lossCount += 1;
      grossLoss = finiteOrZero(grossLoss + pnl);
    }
  }

  const tradeCount = closedPnls.length;
  const winRate = tradeCount > 0 ? winCount / tradeCount : 0;
  const avgWin = winCount > 0 ? grossProfit / winCount : 0;
  const avgLoss = lossCount > 0 ? grossLoss / lossCount : 0;
  const profitFactor =
    grossLoss < 0 ? grossProfit / Math.abs(grossLoss) : 0;
  const payoffRatio =
    avgLoss < 0 ? avgWin / Math.abs(avgLoss) : 0;

  return {
    winRate: finiteOrZero(winRate),
    profitFactor: finiteOrZero(profitFactor),
    avgWin: finiteOrZero(avgWin),
    avgLoss: finiteOrZero(avgLoss),
    payoffRatio: finiteOrZero(payoffRatio),
    tradeCount,
    totalFees: finiteOrZero(totalFees),
    totalTurnover: finiteOrZero(totalTurnover),
  };
}

/**
 * 计算基准相关指标。
 * 先按日期交集对齐净值，再在该区间上计算基准收益；beta 为策略日收益对基准
 * 日收益的最小二乘斜率，alpha 为对应回归截距的简单年化（乘以 periodsPerYear）。
 * 无 bench、交集不足两个日期或无法估计时，相关数值统一返回 0。
 * @param {Array<{date: string, equity: number}>} equity 策略净值
 * @param {unknown} bench 基准序列
 * @param {number} totalReturn 策略区间收益
 * @param {number} rf 年化无风险利率
 * @param {number} periodsPerYear 年化周期
 * @returns {{
 *   benchmarkReturn: number,
 *   excessReturn: number,
 *   alpha: number,
 *   beta: number
 * }} 基准相关指标
 */
function computeBenchmarkMetrics(
  equity,
  bench,
  totalReturn,
  rf,
  periodsPerYear,
) {
  const noBenchmark = {
    benchmarkReturn: 0,
    excessReturn: 0,
    alpha: 0,
    beta: 0,
  };
  if (!Array.isArray(bench) || bench.length === 0) {
    return noBenchmark;
  }
  const benchPoints = normalizeBench(bench);
  if (benchPoints.length === 0) {
    return noBenchmark;
  }

  const benchByDate = new Map();
  for (const point of benchPoints) {
    benchByDate.set(point.date, point.value);
  }

  const aligned = [];
  for (const point of equity) {
    if (benchByDate.has(point.date)) {
      aligned.push({
        date: point.date,
        equity: point.equity,
        benchmark: benchByDate.get(point.date),
      });
    }
  }
  if (aligned.length < 2) {
    return noBenchmark;
  }

  const benchmarkReturn = relativeReturn(
    aligned[0].benchmark,
    aligned[aligned.length - 1].benchmark,
  );
  const equityReturns = [];
  const benchmarkReturns = [];
  for (let i = 1; i < aligned.length; i += 1) {
    equityReturns.push(
      relativeReturn(aligned[i - 1].equity, aligned[i].equity),
    );
    benchmarkReturns.push(
      relativeReturn(aligned[i - 1].benchmark, aligned[i].benchmark),
    );
  }

  let beta = 0;
  let alpha = 0;
  if (equityReturns.length >= 2) {
    const equityMean = mean(equityReturns);
    const benchmarkMean = mean(benchmarkReturns);
    let covariance = 0;
    let benchmarkVariance = 0;
    for (let i = 0; i < equityReturns.length; i += 1) {
      const equityDelta = equityReturns[i] - equityMean;
      const benchmarkDelta = benchmarkReturns[i] - benchmarkMean;
      covariance += equityDelta * benchmarkDelta;
      benchmarkVariance += benchmarkDelta * benchmarkDelta;
    }
    if (
      Number.isFinite(covariance) &&
      Number.isFinite(benchmarkVariance) &&
      benchmarkVariance > 0
    ) {
      beta = finiteOrZero(covariance / benchmarkVariance);
    }
    const riskFree = toFiniteNumber(rf) ?? 0;
    const dailyRiskFree = finiteOrZero(riskFree / periodsPerYear);
    alpha = finiteOrZero(
      (equityMean - dailyRiskFree - beta * (benchmarkMean - dailyRiskFree)) *
        periodsPerYear,
    );
  }

  return {
    benchmarkReturn,
    excessReturn: finiteOrZero(totalReturn - benchmarkReturn),
    alpha,
    beta,
  };
}

/**
 * 生成 equity 不足两个点时的安全对象。
 * 所有数值字段为 0，日期字段为 null，monthly 仍按可用数据生成。
 * @param {Array<{month: string, ret: number}>} monthly 月度收益
 * @returns {object} 全 0 指标对象
 */
function createZeroMetrics(monthly) {
  return {
    totalReturn: 0,
    cagr: 0,
    annualVol: 0,
    sharpe: 0,
    sortino: 0,
    calmar: 0,
    maxDrawdown: 0,
    maxDrawdownPeak: null,
    maxDrawdownTrough: null,
    maxDrawdownDays: 0,
    recoverDate: null,
    winRate: 0,
    profitFactor: 0,
    avgWin: 0,
    avgLoss: 0,
    payoffRatio: 0,
    tradeCount: 0,
    totalFees: 0,
    totalTurnover: 0,
    days: 0,
    bestDay: 0,
    worstDay: 0,
    benchmarkReturn: 0,
    excessReturn: 0,
    alpha: 0,
    beta: 0,
    monthly,
  };
}

/**
 * 汇总回测绩效指标。
 * equity 按日期升序传入；日度收益包含 dailyReturns 产生的首日 0。
 * cagr 使用首末净值和日历天数（days / 365.25）；calmar = cagr / |maxDrawdown|。
 * initialCash 作为入参保留，但指标统一以 equity 首末净值为口径，不重复使用。
 * 空数组或单点序列返回全 0 的安全对象，不抛错。
 * @param {{
 *   equity?: Array<{date: string, equity: number}>,
 *   bench?: Array<{date: string, value: number}>|null,
 *   trades?: Array<{pnl?: number, fee?: number, amount?: number, side?: string}>,
 *   initialCash?: number,
 *   rf?: number,
 *   periodsPerYear?: number
 * }} [input] 回测输入
 * @returns {object} 完整绩效指标
 */
export function computeMetrics(input) {
  const config = input && typeof input === "object" ? input : {};
  const equity = normalizeEquity(config.equity);
  const monthly = monthlyReturns(equity);
  if (equity.length < 2) {
    return createZeroMetrics(monthly);
  }

  const periodsPerYear = normalizePeriods(config.periodsPerYear);
  const rf = toFiniteNumber(config.rf) ?? 0;
  const returns = dailyReturns(equity).map((item) => item.ret);
  const first = equity[0];
  const last = equity[equity.length - 1];
  const totalReturn = relativeReturn(first.equity, last.equity);
  const days = calendarDaysBetween(first.date, last.date);
  const cagr = annualReturn(equity);
  const annualVol = annualVolatility(returns, periodsPerYear);
  const sharpe = sharpeRatio(returns, rf, periodsPerYear);
  const sortino = sortinoRatio(returns, rf, periodsPerYear);
  const drawdown = maxDrawdown(equity);
  const mdd = finiteOrZero(drawdown.mdd);
  const calmar = mdd > 0 ? finiteOrZero(cagr / mdd) : 0;

  let bestDay = 0;
  let worstDay = 0;
  for (const value of returns) {
    if (value > bestDay) {
      bestDay = value;
    }
    if (value < worstDay) {
      worstDay = value;
    }
  }

  const tradeStats = computeTradeStats(config.trades);
  const benchmark = computeBenchmarkMetrics(
    equity,
    config.bench,
    totalReturn,
    rf,
    periodsPerYear,
  );

  return {
    totalReturn: finiteOrZero(totalReturn),
    cagr: finiteOrZero(cagr),
    annualVol: finiteOrZero(annualVol),
    sharpe: finiteOrZero(sharpe),
    sortino: finiteOrZero(sortino),
    calmar: finiteOrZero(calmar),
    maxDrawdown: finiteOrZero(mdd),
    maxDrawdownPeak: drawdown.peakDate,
    maxDrawdownTrough: drawdown.troughDate,
    maxDrawdownDays: finiteOrZero(drawdown.durationDays),
    recoverDate: drawdown.recoverDate,
    winRate: tradeStats.winRate,
    profitFactor: tradeStats.profitFactor,
    avgWin: tradeStats.avgWin,
    avgLoss: tradeStats.avgLoss,
    payoffRatio: tradeStats.payoffRatio,
    tradeCount: tradeStats.tradeCount,
    totalFees: tradeStats.totalFees,
    totalTurnover: tradeStats.totalTurnover,
    days: finiteOrZero(days),
    bestDay: finiteOrZero(bestDay),
    worstDay: finiteOrZero(worstDay),
    benchmarkReturn: benchmark.benchmarkReturn,
    excessReturn: benchmark.excessReturn,
    alpha: benchmark.alpha,
    beta: benchmark.beta,
    monthly,
  };
}
