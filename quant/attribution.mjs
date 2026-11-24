// 策略归因分析库。
// 约定：
// 1. 纯函数、零第三方依赖，不读写文件、不联网、不访问数据库。
// 2. 只读取入参、不修改入参；返回对象里的数值全部是有限数，NaN/Infinity 一律归 0。
// 3. 日期只使用 "YYYY-MM-DD" 字符串，不向调用方返回 Date 对象。
// 4. 分母缺失、为 0 或无法计算时按 0 返回，具体口径写在各函数注释与 notes 里。

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const QTY_EPSILON = 1e-9;

/**
 * 将输入转换为有限数；非数值、NaN 和正负无穷都视为缺失。
 * @param {unknown} value 待转换的值
 * @returns {number|null} 有限数，或 null
 */
function toFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 把非有限结果归零，保证中间结果不会扩散成 NaN/Infinity。
 * @param {number} value 计算结果
 * @returns {number} 有限数或 0
 */
function finiteOrZero(value) {
  return Number.isFinite(value) ? value : 0;
}

/**
 * 规整日期为 "YYYY-MM-DD"；缺失、非字符串或格式不符返回 null。
 * 带时间的 ISO 字符串按前 10 位截取。
 * @param {unknown} value 日期字符串
 * @returns {string|null} 规整后的日期
 */
function toDateKey(value) {
  if (typeof value !== "string") {
    return null;
  }
  const head = value.trim().slice(0, 10);
  return DATE_PATTERN.test(head) ? head : null;
}

/**
 * 把 "YYYY-MM-DD" 转成 UTC 毫秒；非法日期返回 null。
 * @param {string} dateKey 日期
 * @returns {number|null} 毫秒时间戳
 */
function dateToMs(dateKey) {
  const match = DATE_PATTERN.exec(dateKey);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const ms = Date.UTC(year, month - 1, day);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 计算两个日期之间的自然日差（卖日晚于买日）；无法解析或早于买日时返回 0。
 * @param {string} fromDate 早的日期
 * @param {string} toDate 晚的日期
 * @returns {number} 自然日数
 */
function daysBetween(fromDate, toDate) {
  const from = dateToMs(fromDate);
  const to = dateToMs(toDate);
  if (from === null || to === null) {
    return 0;
  }
  const diff = Math.round((to - from) / MS_PER_DAY);
  return diff > 0 ? diff : 0;
}

/**
 * 按日期升序比较；同日期保持原始顺序，保证结果稳定可复现。
 * @param {{date: string, index: number}} left 左侧行
 * @param {{date: string, index: number}} right 右侧行
 * @returns {number} 比较结果
 */
function compareRows(left, right) {
  if (left.date < right.date) {
    return -1;
  }
  if (left.date > right.date) {
    return 1;
  }
  return left.index - right.index;
}

/**
 * 规整净值序列：过滤日期非法或权益非有限数的行，补全 cash/mv/bench，并按日期升序排序。
 * 排序作用在副本上，不修改入参。
 * @param {unknown} equity 净值序列
 * @returns {Array<{date: string, equity: number, cash: number|null, mv: number|null, bench: number|null, index: number}>} 净值行
 */
function normalizeEquitySeries(equity) {
  const source = Array.isArray(equity) ? equity : [];
  const rows = [];
  for (let index = 0; index < source.length; index += 1) {
    const item = source[index];
    if (!item || typeof item !== "object") {
      continue;
    }
    const date = toDateKey(item.date);
    const value = toFiniteNumber(item.equity);
    if (date === null || value === null) {
      continue;
    }
    rows.push({
      date,
      equity: value,
      cash: toFiniteNumber(item.cash),
      mv: toFiniteNumber(item.mv),
      bench: toFiniteNumber(item.bench) ?? toFiniteNumber(item.benchValue),
      index,
    });
  }
  rows.sort(compareRows);
  return rows;
}

/**
 * 规整基准序列为 日期 -> 数值 的映射。
 * 支持 [{date, value}]、[{date, bench}]、[{date, close}] 以及按原始净值行顺序对齐的纯数字数组。
 * @param {unknown} bench 基准序列
 * @param {Array<{date: string, index: number}>} equityRows 净值行，用于纯数字数组的按位对齐
 * @returns {Map<string, number>} 基准映射
 */
function normalizeBenchCurve(bench, equityRows) {
  const map = new Map();
  if (!Array.isArray(bench)) {
    return map;
  }
  const dateByIndex = new Map();
  for (const row of equityRows) {
    dateByIndex.set(row.index, row.date);
  }
  for (let index = 0; index < bench.length; index += 1) {
    const item = bench[index];
    const numeric = toFiniteNumber(item);
    if (numeric !== null) {
      const date = dateByIndex.get(index);
      if (date !== undefined) {
        map.set(date, numeric);
      }
      continue;
    }
    if (!item || typeof item !== "object") {
      continue;
    }
    const date = toDateKey(item.date);
    if (date === null) {
      continue;
    }
    const value =
      toFiniteNumber(item.bench) ??
      toFiniteNumber(item.value) ??
      toFiniteNumber(item.close);
    if (value !== null) {
      map.set(date, value);
    }
  }
  return map;
}

/**
 * 规整买卖方向；兼容中英文与首字母缩写，其余原样返回小写文本。
 * @param {unknown} value 方向字段
 * @returns {string} "buy" | "sell" | 原始文本
 */
function normalizeTradeSide(value) {
  if (typeof value !== "string") {
    return "";
  }
  const text = value.trim().toLowerCase();
  if (text === "buy" || text === "b" || text === "买入") {
    return "buy";
  }
  if (text === "sell" || text === "s" || text === "卖出") {
    return "sell";
  }
  return text;
}

/**
 * 规整交易记录：过滤日期非法的行，补全 amount/fee/tax/pnl，并按日期升序排序。
 * amount 缺失时用 qty * price 补齐；fee/tax 缺失按 0 计；pnl 缺失保持 null。
 * @param {unknown} trades 交易序列
 * @returns {Array<{date: string, secid: string, side: string, qty: number|null, price: number|null, amount: number|null, fee: number, tax: number, pnl: number|null, reason: string, index: number}>} 交易行
 */
function normalizeTrades(trades) {
  const source = Array.isArray(trades) ? trades : [];
  const rows = [];
  for (let index = 0; index < source.length; index += 1) {
    const item = source[index];
    if (!item || typeof item !== "object") {
      continue;
    }
    const date = toDateKey(item.date);
    if (date === null) {
      continue;
    }
    const qty = toFiniteNumber(item.qty);
    const price = toFiniteNumber(item.price);
    const amount =
      toFiniteNumber(item.amount) ??
      (qty !== null && price !== null ? qty * price : null);
    rows.push({
      date,
      secid: typeof item.secid === "string" ? item.secid.trim() : "",
      side: normalizeTradeSide(item.side),
      qty,
      price,
      amount,
      fee: toFiniteNumber(item.fee) ?? 0,
      tax: toFiniteNumber(item.tax) ?? 0,
      pnl: toFiniteNumber(item.pnl),
      reason: typeof item.reason === "string" ? item.reason : "",
      index,
    });
  }
  rows.sort(compareRows);
  return rows;
}

/**
 * 规整持仓快照：过滤日期非法的行，保留 secid/qty/price/value/weight 并排序。
 * @param {unknown} holdings 持仓快照序列
 * @returns {Array<{date: string, secid: string, qty: number|null, price: number|null, value: number|null, weight: number|null}>} 快照行
 */
function normalizeHoldings(holdings) {
  const source = Array.isArray(holdings) ? holdings : [];
  const rows = [];
  for (let index = 0; index < source.length; index += 1) {
    const item = source[index];
    if (!item || typeof item !== "object") {
      continue;
    }
    const date = toDateKey(item.date);
    if (date === null) {
      continue;
    }
    rows.push({
      date,
      secid: typeof item.secid === "string" ? item.secid.trim() : "",
      qty: toFiniteNumber(item.qty),
      price: toFiniteNumber(item.price),
      value: toFiniteNumber(item.value),
      weight: toFiniteNumber(item.weight),
      index,
    });
  }
  rows.sort(compareRows);
  return rows;
}

/**
 * 判断一条快照是否代表真实持仓：qty、value、weight 任一为正即算持有。
 * 全 0 的行表示该交易日为空仓快照，用于给敞口统计提供交易日。
 * @param {{qty: number|null, value: number|null, weight: number|null}} row 快照行
 * @returns {boolean} 是否持有
 */
function isOpenPosition(row) {
  const candidates = [row.qty, row.value, row.weight];
  for (const value of candidates) {
    if (value !== null && value > 0) {
      return true;
    }
  }
  return false;
}

/**
 * 汇总卖出盈亏：只统计 side 为 sell 的记录，pnl 为 null 的卖出只计数不参与盈亏。
 * @param {Array<{side: string, pnl: number|null}>} tradeRows 交易行
 * @returns {{pnls: number[], sellCount: number}} 卖出盈亏与卖出笔数
 */
function collectSellPnls(tradeRows) {
  const pnls = [];
  let sellCount = 0;
  for (const trade of tradeRows) {
    if (trade.side !== "sell") {
      continue;
    }
    sellCount += 1;
    if (trade.pnl !== null) {
      pnls.push(trade.pnl);
    }
  }
  return { pnls, sellCount };
}

/**
 * FIFO 持股天数：按时间顺序把卖出与最早的买入配对，返回每笔可配对卖出的持股天数。
 * 单笔卖出的持股天数 = 各配对批次 (数量 × 自然日差) 之和 / 已配对数量。
 * 配不到买入的卖出只计入 unmatchedCount，不参与均值。
 * @param {Array<object>} tradeRows 已按日期升序排好的交易行
 * @returns {{bySymbol: Map<string, {total: number, count: number}>, avgHoldDays: number, pairedCount: number, unmatchedCount: number}} FIFO 结果
 */
function buildHoldDays(tradeRows) {
  const lotsBySymbol = new Map();
  const statBySymbol = new Map();
  let totalHoldDays = 0;
  let pairedCount = 0;
  let unmatchedCount = 0;

  for (const trade of tradeRows) {
    if (trade.side !== "buy" && trade.side !== "sell") {
      continue;
    }
    const secid = trade.secid;
    if (trade.side === "buy") {
      if (trade.qty === null || trade.qty <= 0) {
        continue;
      }
      const lots = lotsBySymbol.get(secid);
      if (lots) {
        lots.push({ qty: trade.qty, date: trade.date });
      } else {
        lotsBySymbol.set(secid, [{ qty: trade.qty, date: trade.date }]);
      }
      continue;
    }

    if (trade.qty === null || trade.qty <= 0) {
      unmatchedCount += 1;
      continue;
    }
    const lots = lotsBySymbol.get(secid);
    let remaining = trade.qty;
    let matchedQty = 0;
    let weightedDays = 0;
    while (remaining > QTY_EPSILON && lots && lots.length > 0) {
      const lot = lots[0];
      const take = Math.min(remaining, lot.qty);
      weightedDays += take * daysBetween(lot.date, trade.date);
      matchedQty += take;
      lot.qty -= take;
      remaining -= take;
      if (lot.qty <= QTY_EPSILON) {
        lots.shift();
      }
    }
    if (matchedQty <= QTY_EPSILON) {
      unmatchedCount += 1;
      continue;
    }

    const holdDays = finiteOrZero(weightedDays / matchedQty);
    let stat = statBySymbol.get(secid);
    if (!stat) {
      stat = { total: 0, count: 0 };
      statBySymbol.set(secid, stat);
    }
    stat.total = finiteOrZero(stat.total + holdDays);
    stat.count += 1;
    totalHoldDays = finiteOrZero(totalHoldDays + holdDays);
    pairedCount += 1;
  }

  return {
    bySymbol: statBySymbol,
    avgHoldDays: pairedCount > 0 ? finiteOrZero(totalHoldDays / pairedCount) : 0,
    pairedCount,
    unmatchedCount,
  };
}

/**
 * 标的维度归因，结果按 realizedPnl 降序排列（同额时按 secid 升序）。
 * share = 该标的 realizedPnl / Σ|realizedPnl|；有盈有亏时直接求和等于净额占
 * 绝对额合计的比例（Σ|share| 恒为 1），全为 0 时 share 记 0。
 * winRate 的分母是该标的全部卖出笔数（含 pnl 缺失的卖出）。
 * @param {Array<object>} tradeRows 交易行
 * @param {ReturnType<typeof buildHoldDays>} holdStats FIFO 结果
 * @returns {{rows: Array<object>, skippedSymbolTrades: number}} 标的归因与因缺少 secid 被跳过的笔数
 */
function buildSymbolAttribution(tradeRows, holdStats) {
  const groups = new Map();
  let skippedSymbolTrades = 0;
  for (const trade of tradeRows) {
    if (trade.side !== "buy" && trade.side !== "sell") {
      continue;
    }
    if (!trade.secid) {
      skippedSymbolTrades += 1;
      continue;
    }
    let group = groups.get(trade.secid);
    if (!group) {
      group = {
        secid: trade.secid,
        trades: 0,
        buyCount: 0,
        sellCount: 0,
        buyAmount: 0,
        sellAmount: 0,
        realizedPnl: 0,
        winSells: 0,
        firstTrade: null,
        lastTrade: null,
      };
      groups.set(trade.secid, group);
    }
    group.trades += 1;
    if (group.firstTrade === null || trade.date < group.firstTrade) {
      group.firstTrade = trade.date;
    }
    if (group.lastTrade === null || trade.date > group.lastTrade) {
      group.lastTrade = trade.date;
    }
    const amount = trade.amount === null ? 0 : trade.amount;
    if (trade.side === "buy") {
      group.buyCount += 1;
      group.buyAmount = finiteOrZero(group.buyAmount + amount);
    } else {
      group.sellCount += 1;
      group.sellAmount = finiteOrZero(group.sellAmount + amount);
      if (trade.pnl !== null) {
        group.realizedPnl = finiteOrZero(group.realizedPnl + trade.pnl);
        if (trade.pnl > 0) {
          group.winSells += 1;
        }
      }
    }
  }

  let totalAbsPnl = 0;
  for (const group of groups.values()) {
    totalAbsPnl = finiteOrZero(totalAbsPnl + Math.abs(group.realizedPnl));
  }

  const rows = [];
  for (const group of groups.values()) {
    const holdStat = holdStats.bySymbol.get(group.secid);
    rows.push({
      secid: group.secid,
      trades: group.trades,
      buyCount: group.buyCount,
      sellCount: group.sellCount,
      buyAmount: group.buyAmount,
      sellAmount: group.sellAmount,
      realizedPnl: group.realizedPnl,
      share: totalAbsPnl > 0 ? finiteOrZero(group.realizedPnl / totalAbsPnl) : 0,
      winRate: group.sellCount > 0 ? finiteOrZero(group.winSells / group.sellCount) : 0,
      avgHoldDays:
        holdStat && holdStat.count > 0
          ? finiteOrZero(holdStat.total / holdStat.count)
          : 0,
      firstTrade: group.firstTrade,
      lastTrade: group.lastTrade,
    });
  }
  rows.sort((left, right) => {
    if (right.realizedPnl !== left.realizedPnl) {
      return right.realizedPnl - left.realizedPnl;
    }
    if (left.secid < right.secid) {
      return -1;
    }
    if (left.secid > right.secid) {
      return 1;
    }
    return 0;
  });
  return { rows, skippedSymbolTrades };
}

/**
 * 交易质量：只统计 side 为 sell 且 pnl 为有限数的记录。
 * profitFactor = Σ盈利 / |Σ亏损|，没有亏损时返回 0（口径要求，调用方可从 notes 获知）。
 * payoffRatio = 平均盈利 / |平均亏损|，同样在没有亏损时返回 0。
 * maxConsecutiveLoss 按时间顺序统计连续亏损（pnl < 0）的最大笔数，pnl >= 0 会打断连续。
 * @param {Array<object>} tradeRows 交易行
 * @param {ReturnType<typeof buildHoldDays>} holdStats FIFO 结果
 * @returns {object} 交易质量
 */
function buildTradeQuality(tradeRows, holdStats) {
  const sells = [];
  for (const trade of tradeRows) {
    if (trade.side === "sell" && trade.pnl !== null) {
      sells.push(trade);
    }
  }

  let grossProfit = 0;
  let grossLoss = 0;
  let winCount = 0;
  let lossCount = 0;
  let bestTrade = null;
  let worstTrade = null;
  let streak = 0;
  let maxConsecutiveLoss = 0;

  for (const sell of sells) {
    if (sell.pnl > 0) {
      winCount += 1;
      grossProfit = finiteOrZero(grossProfit + sell.pnl);
    } else if (sell.pnl < 0) {
      lossCount += 1;
      grossLoss = finiteOrZero(grossLoss + sell.pnl);
    }
    if (bestTrade === null || sell.pnl > bestTrade.pnl) {
      bestTrade = sell;
    }
    if (worstTrade === null || sell.pnl < worstTrade.pnl) {
      worstTrade = sell;
    }
    if (sell.pnl < 0) {
      streak += 1;
      if (streak > maxConsecutiveLoss) {
        maxConsecutiveLoss = streak;
      }
    } else {
      streak = 0;
    }
  }

  const count = sells.length;
  const avgWin = winCount > 0 ? finiteOrZero(grossProfit / winCount) : 0;
  const avgLoss = lossCount > 0 ? finiteOrZero(grossLoss / lossCount) : 0;
  const avgLossAbs = lossCount > 0 ? Math.abs(avgLoss) : 0;

  return {
    count,
    winRate: count > 0 ? finiteOrZero(winCount / count) : 0,
    profitFactor:
      grossLoss < 0 ? finiteOrZero(grossProfit / Math.abs(grossLoss)) : 0,
    avgWin,
    avgLoss,
    payoffRatio: avgLossAbs > 0 ? finiteOrZero(avgWin / avgLossAbs) : 0,
    bestTrade: bestTrade
      ? {
          date: bestTrade.date,
          secid: bestTrade.secid ? bestTrade.secid : null,
          pnl: bestTrade.pnl,
        }
      : null,
    worstTrade: worstTrade
      ? {
          date: worstTrade.date,
          secid: worstTrade.secid ? worstTrade.secid : null,
          pnl: worstTrade.pnl,
        }
      : null,
    maxConsecutiveLoss,
    avgHoldDays: holdStats.avgHoldDays,
  };
}

/**
 * 按月切分净值。
 * startEquity 取该月第一个交易日的上一交易日权益；首月没有上一交易日时用当月第一天，
 * 因此首月收益率从当月第一天收盘起算。ret 在 startEquity <= 0 时返回 0。
 * @param {Array<{date: string, equity: number}>} equityRows 已排序的净值行
 * @returns {Array<{month: string, ret: number, pnl: number, startEquity: number, endEquity: number, days: number}>} 月度归因
 */
function buildMonthly(equityRows) {
  const months = [];
  let index = 0;
  while (index < equityRows.length) {
    const month = equityRows[index].date.slice(0, 7);
    const firstIndex = index;
    let lastIndex = index;
    while (
      lastIndex + 1 < equityRows.length &&
      equityRows[lastIndex + 1].date.slice(0, 7) === month
    ) {
      lastIndex += 1;
    }
    const startEquity =
      firstIndex > 0 ? equityRows[firstIndex - 1].equity : equityRows[firstIndex].equity;
    const endEquity = equityRows[lastIndex].equity;
    months.push({
      month,
      ret: startEquity > 0 ? finiteOrZero(endEquity / startEquity - 1) : 0,
      pnl: finiteOrZero(endEquity - startEquity),
      startEquity,
      endEquity,
      days: lastIndex - firstIndex + 1,
    });
    index = lastIndex + 1;
  }
  return months;
}

/**
 * 成本拆解。
 * commission/tax 是全部成交（买入 + 卖出）的手续费与印花税之和；
 * grossPnl = realizedPnl + (fees + tax)，即把成本加回后的毛已实现盈亏；netPnl 就是已实现盈亏；
 * costRatio = 总成本 / 初始资金，初始资金非正时为 0；
 * avgCostPerTrade = 总成本 / 成交笔数，没有成交时为 0。
 * @param {Array<object>} tradeRows 交易行
 * @param {number} realizedPnl 已实现盈亏
 * @param {number} initialCash 初始资金
 * @returns {{commission: number, tax: number, total: number, grossPnl: number, netPnl: number, costRatio: number, avgCostPerTrade: number}} 成本拆解
 */
function buildCost(tradeRows, realizedPnl, initialCash) {
  let commission = 0;
  let tax = 0;
  for (const trade of tradeRows) {
    commission = finiteOrZero(commission + trade.fee);
    tax = finiteOrZero(tax + trade.tax);
  }
  const total = finiteOrZero(commission + tax);
  return {
    commission,
    tax,
    total,
    grossPnl: finiteOrZero(realizedPnl + total),
    netPnl: finiteOrZero(realizedPnl),
    costRatio: initialCash > 0 ? finiteOrZero(total / initialCash) : 0,
    avgCostPerTrade: tradeRows.length > 0 ? finiteOrZero(total / tradeRows.length) : 0,
  };
}

/**
 * 敞口统计。
 * 交易日集合优先取净值交易日；只拿到 holdings 时退化为快照出现过的日期，
 * 因此若回测器没有为空仓日写快照，timeInMarket 会记为 1，调用方应传入零权重快照行
 * 或改用 computeAttribution（它用净值交易日作分母）。
 * 每日权重 = 该日所有快照行 weight 之和（缺失按 0，无快照按 0）；
 * 每日持仓只数 = 该日 qty/value/weight 任一为正的快照行数。
 * @param {Array<object>} holdingRows 持仓快照行
 * @param {string[]|null} dayKeys 交易日集合；为 null 时使用快照里的日期
 * @returns {{avgWeight: number, maxWeight: number, avgPositions: number, maxPositions: number, timeInMarket: number}} 敞口统计
 */
function buildExposure(holdingRows, dayKeys) {
  const buckets = new Map();
  for (const row of holdingRows) {
    let bucket = buckets.get(row.date);
    if (!bucket) {
      bucket = { weight: 0, positions: 0 };
      buckets.set(row.date, bucket);
    }
    if (row.weight !== null && row.weight > 0) {
      bucket.weight = finiteOrZero(bucket.weight + row.weight);
    }
    if (isOpenPosition(row)) {
      bucket.positions += 1;
    }
  }

  let days;
  if (Array.isArray(dayKeys) && dayKeys.length > 0) {
    const seen = new Set();
    days = [];
    for (const date of dayKeys) {
      if (typeof date !== "string" || seen.has(date)) {
        continue;
      }
      seen.add(date);
      days.push(date);
    }
    days.sort();
  } else {
    days = [...buckets.keys()].sort();
  }

  let weightSum = 0;
  let maxWeight = 0;
  let positionSum = 0;
  let maxPositions = 0;
  let investedDays = 0;
  for (const date of days) {
    const bucket = buckets.get(date);
    const weight = bucket ? bucket.weight : 0;
    const positions = bucket ? bucket.positions : 0;
    weightSum = finiteOrZero(weightSum + weight);
    if (weight > maxWeight) {
      maxWeight = weight;
    }
    positionSum += positions;
    if (positions > maxPositions) {
      maxPositions = positions;
    }
    if (positions > 0) {
      investedDays += 1;
    }
  }

  return {
    avgWeight: days.length > 0 ? finiteOrZero(weightSum / days.length) : 0,
    maxWeight: finiteOrZero(maxWeight),
    avgPositions: days.length > 0 ? finiteOrZero(positionSum / days.length) : 0,
    maxPositions,
    timeInMarket: days.length > 0 ? finiteOrZero(investedDays / days.length) : 0,
  };
}

/**
 * 行情环境归因。
 * 用当日 bench 相对上一交易日 bench 的变化分类：涨 -> up、跌 -> down、持平或缺失 -> flat。
 * 首日没有前一日基准，归入 flat。ret 是该类交易日策略日收益的复利累计
 * （首个净值日没有前值，不参与收益累计与 winRate，但计入 days）；
 * winRate 是该类有效日收益大于 0 的比例。
 * @param {Array<{date: string, equity: number, bench: number|null}>} equityRows 已排序的净值行
 * @param {Map<string, number>} benchByDate 外部基准映射
 * @returns {{up: {days: number, ret: number, winRate: number}, down: object, flat: object}} 三类行情统计
 */
function buildRegime(equityRows, benchByDate) {
  const buckets = {
    up: { days: 0, growth: 1, validDays: 0, wins: 0 },
    down: { days: 0, growth: 1, validDays: 0, wins: 0 },
    flat: { days: 0, growth: 1, validDays: 0, wins: 0 },
  };

  for (let index = 0; index < equityRows.length; index += 1) {
    const row = equityRows[index];
    const benchNow = resolveBench(row, benchByDate);
    let regime = "flat";
    if (index > 0) {
      const prevRow = equityRows[index - 1];
      const benchPrev = resolveBench(prevRow, benchByDate);
      if (benchNow !== null && benchPrev !== null) {
        if (benchNow > benchPrev) {
          regime = "up";
        } else if (benchNow < benchPrev) {
          regime = "down";
        }
      }
    }

    const bucket = buckets[regime];
    bucket.days += 1;
    if (index > 0) {
      const prevEquity = equityRows[index - 1].equity;
      if (prevEquity > 0) {
        const dailyReturn = row.equity / prevEquity - 1;
        bucket.growth = bucket.growth * (1 + dailyReturn);
        bucket.validDays += 1;
        if (dailyReturn > 0) {
          bucket.wins += 1;
        }
      }
    }
  }

  const result = {};
  for (const key of ["up", "down", "flat"]) {
    const bucket = buckets[key];
    result[key] = {
      days: bucket.days,
      ret:
        bucket.validDays > 0 && Number.isFinite(bucket.growth)
          ? finiteOrZero(bucket.growth - 1)
          : 0,
      winRate:
        bucket.validDays > 0 ? finiteOrZero(bucket.wins / bucket.validDays) : 0,
    };
  }
  return result;
}

/**
 * 读取某一行净值对应的基准值：优先行内 bench，其次外部基准映射。
 * @param {{date: string, bench: number|null}} row 净值行
 * @param {Map<string, number>} benchByDate 基准映射
 * @returns {number|null} 基准值
 */
function resolveBench(row, benchByDate) {
  if (row.bench !== null) {
    return row.bench;
  }
  const value = benchByDate.get(row.date);
  return value === undefined ? null : value;
}

/**
 * 统计有持仓的天数：holdings 中至少持有 1 只的不同日期数。
 * @param {Array<object>} holdingRows 持仓快照行
 * @returns {number} 持仓天数
 */
function countInvestedDays(holdingRows) {
  const dates = new Set();
  for (const row of holdingRows) {
    if (isOpenPosition(row)) {
      dates.add(row.date);
    }
  }
  return dates.size;
}

/**
 * 递归把非有限数归零，保证对外返回的数值全部是有限数。
 * @param {unknown} value 任意返回值
 * @returns {unknown} 归零后的副本
 */
function sanitizeNumbers(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeNumbers(item));
  }
  if (value && typeof value === "object") {
    const result = {};
    for (const key of Object.keys(value)) {
      result[key] = sanitizeNumbers(value[key]);
    }
    return result;
  }
  return value;
}

/**
 * 归因总入口。
 * @param {{equity?: unknown, trades?: unknown, holdings?: unknown, initialCash?: unknown, bench?: unknown}} input 回测结果
 * @returns {object} 包含 summary/bySymbol/byMonth/byTrade/cost/exposure/byRegime/notes 的归因对象
 */
export function computeAttribution(input) {
  const source = input && typeof input === "object" ? input : {};
  const equityRows = normalizeEquitySeries(source.equity);
  const tradeRows = normalizeTrades(source.trades);
  const holdingRows = normalizeHoldings(source.holdings);
  const benchByDate = normalizeBenchCurve(source.bench, equityRows);
  const notes = [];

  const hasEquity = equityRows.length > 0;
  const firstEquity = hasEquity ? equityRows[0].equity : 0;
  const finalEquity = hasEquity ? equityRows[equityRows.length - 1].equity : 0;

  // 初始资金缺失或非正时，先回退到首个交易日权益，再回退到 0。
  let initialCash = toFiniteNumber(source.initialCash);
  if (initialCash === null || initialCash <= 0) {
    if (firstEquity > 0) {
      initialCash = firstEquity;
      notes.push(
        "初始资金缺失或非正，已改用首个交易日权益 " +
          firstEquity +
          " 作为初始资金。",
      );
    } else {
      initialCash = initialCash === null ? 0 : Math.max(initialCash, 0);
      if (hasEquity || tradeRows.length > 0) {
        notes.push("初始资金缺失或非正，收益率与成本率按 0 返回。");
      }
    }
  }

  const { pnls: sellPnls, sellCount } = collectSellPnls(tradeRows);
  let realizedPnl = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  for (const pnl of sellPnls) {
    realizedPnl = finiteOrZero(realizedPnl + pnl);
    if (pnl > 0) {
      grossProfit = finiteOrZero(grossProfit + pnl);
    } else if (pnl < 0) {
      grossLoss = finiteOrZero(grossLoss + pnl);
    }
  }

  let totalFees = 0;
  let totalTax = 0;
  for (const trade of tradeRows) {
    totalFees = finiteOrZero(totalFees + trade.fee);
    totalTax = finiteOrZero(totalTax + trade.tax);
  }
  const totalCost = finiteOrZero(totalFees + totalTax);

  // 未实现盈亏用期末权益倒推：期末 mv + cash - 初始资金 - 已实现盈亏；
  // 缺少 mv 或 cash 时退化为期末权益（内部逻辑上 mv + cash 就等于 equity）。
  let unrealizedPnl = 0;
  if (hasEquity) {
    const last = equityRows[equityRows.length - 1];
    const base =
      last.mv !== null && last.cash !== null ? last.mv + last.cash : last.equity;
    unrealizedPnl = finiteOrZero(base - initialCash - realizedPnl);
    notes.push(
      "未实现盈亏由期末权益倒推：期末 mv + cash - 初始资金 - 已实现盈亏；缺少 mv 或 cash 时退化为期末权益。",
    );
  }

  const holdStats = buildHoldDays(tradeRows);
  const symbolInfo = buildSymbolAttribution(tradeRows, holdStats);
  const tradeQuality = buildTradeQuality(tradeRows, holdStats);
  const byMonth = buildMonthly(equityRows);
  const cost = buildCost(tradeRows, realizedPnl, initialCash);
  const equityDates = equityRows.map((row) => row.date);
  const exposure = buildExposure(
    holdingRows,
    equityDates.length > 0 ? equityDates : null,
  );
  const byRegime = buildRegime(equityRows, benchByDate);

  if (!hasEquity) {
    notes.push("净值序列为空，除初始资金外的指标均按 0 返回。");
  }
  if (tradeRows.length === 0) {
    notes.push("没有交易记录，标的归因、交易质量与成本拆解均按 0 返回。");
  } else {
    if (sellPnls.length > 0 && grossLoss === 0) {
      notes.push("统计区间内没有亏损卖出，profitFactor 与 payoffRatio 按 0 返回。");
    }
    if (sellCount > sellPnls.length) {
      notes.push("部分卖出缺少 pnl，已实现盈亏与交易质量只统计有 pnl 的卖出。");
    }
    if (tradeRows.some((trade) => trade.side !== "buy" && trade.side !== "sell")) {
      notes.push("部分成交记录缺少 side（buy/sell），未纳入标的归因与盈亏统计。");
    }
    if (symbolInfo.skippedSymbolTrades > 0) {
      notes.push("部分成交记录缺少 secid，未纳入标的归因。");
    }
  }
  if (holdStats.unmatchedCount > 0) {
    notes.push("部分卖出无法按 FIFO 配对到买入，平均持股天数只统计可配对的部分。");
  }
  if (hasEquity) {
    const hasBench = equityRows.some(
      (row) => resolveBench(row, benchByDate) !== null,
    );
    if (!hasBench) {
      notes.push("净值序列缺少基准（bench）数据，全部交易日归入 flat 行情环境。");
    }
  }
  if (holdingRows.length === 0) {
    if (tradeRows.some((trade) => trade.side === "buy")) {
      notes.push("交易记录含买入但缺少持仓快照（holdings），敞口指标按 0 返回。");
    }
  } else {
    if (holdingRows.every((row) => row.weight === null)) {
      notes.push("holdings 缺少 weight 字段，敞口权重按 0 统计。");
    }
    const holdingDates = new Set(holdingRows.map((row) => row.date));
    if (hasEquity && holdingDates.size < equityDates.length) {
      notes.push(
        "敞口均值以净值交易日为分母，holdings 未覆盖的交易日按空仓（weight=0）统计。",
      );
    }
  }
  const hasGainSymbol = symbolInfo.rows.some((row) => row.realizedPnl > 0);
  const hasLossSymbol = symbolInfo.rows.some((row) => row.realizedPnl < 0);
  if (hasGainSymbol && hasLossSymbol) {
    notes.push(
      "标的贡献 share = realizedPnl / Σ|realizedPnl|：有盈有亏时直接求和等于净额占绝对额合计的比例，Σ|share| 恒为 1。",
    );
  }

  const totalReturn =
    hasEquity && initialCash > 0
      ? finiteOrZero(finalEquity / initialCash - 1)
      : 0;
  const summary = {
    initialCash,
    finalEquity: finiteOrZero(finalEquity),
    totalReturn,
    realizedPnl,
    unrealizedPnl,
    grossProfit,
    grossLoss,
    totalFees,
    totalTax,
    costRatio: initialCash > 0 ? finiteOrZero(totalCost / initialCash) : 0,
    tradingDays: equityRows.length,
    investedDays: countInvestedDays(holdingRows),
  };

  return sanitizeNumbers({
    summary,
    bySymbol: symbolInfo.rows,
    byMonth,
    byTrade: tradeQuality,
    cost,
    exposure,
    byRegime,
    notes,
  });
}

/**
 * 月度归因，字段与 computeAttribution 的 byMonth 一致。
 * @param {unknown} equity 净值序列
 * @returns {Array<{month: string, ret: number, pnl: number, startEquity: number, endEquity: number, days: number}>} 月度归因
 */
export function monthlyAttribution(equity) {
  return sanitizeNumbers(buildMonthly(normalizeEquitySeries(equity)));
}

/**
 * 标的归因，字段与 computeAttribution 的 bySymbol 一致。
 * @param {unknown} trades 交易序列
 * @returns {Array<object>} 标的归因
 */
export function symbolAttribution(trades) {
  const tradeRows = normalizeTrades(trades);
  const holdStats = buildHoldDays(tradeRows);
  return sanitizeNumbers(buildSymbolAttribution(tradeRows, holdStats).rows);
}

/**
 * 敞口统计。只拿到 holdings 时以快照日期为交易日集合；
 * 若需要“无持仓日按 0 计入均值”的完整口径，请使用 computeAttribution（以净值交易日为分母），
 * 或在 holdings 里为空仓日补一行 qty/value/weight 全 0 的快照。
 * @param {unknown} holdings 持仓快照序列
 * @returns {{avgWeight: number, maxWeight: number, avgPositions: number, maxPositions: number, timeInMarket: number}} 敞口统计
 */
export function exposureStats(holdings) {
  return sanitizeNumbers(buildExposure(normalizeHoldings(holdings), null));
}

/**
 * 行情环境归因，字段与 computeAttribution 的 byRegime 一致。
 * @param {unknown} equity 净值序列（bench 取行内字段）
 * @returns {{up: object, down: object, flat: object}} 三类行情统计
 */
export function regimeAttribution(equity) {
  return sanitizeNumbers(buildRegime(normalizeEquitySeries(equity), new Map()));
}

/**
 * 成本拆解，字段与 computeAttribution 的 cost 一致。
 * equity 只用于在 initialCash 缺失或非正时回退到首个交易日权益。
 * @param {unknown} trades 交易序列
 * @param {unknown} equity 净值序列
 * @param {unknown} initialCash 初始资金
 * @returns {{commission: number, tax: number, total: number, grossPnl: number, netPnl: number, costRatio: number, avgCostPerTrade: number}} 成本拆解
 */
export function costAttribution(trades, equity, initialCash) {
  const tradeRows = normalizeTrades(trades);
  const equityRows = normalizeEquitySeries(equity);
  const { pnls } = collectSellPnls(tradeRows);
  let realizedPnl = 0;
  for (const pnl of pnls) {
    realizedPnl = finiteOrZero(realizedPnl + pnl);
  }

  let capital = toFiniteNumber(initialCash);
  if (capital === null || capital <= 0) {
    const firstEquity = equityRows.length > 0 ? equityRows[0].equity : 0;
    capital = firstEquity > 0 ? firstEquity : 0;
  }
  return sanitizeNumbers(buildCost(tradeRows, realizedPnl, capital));
}

/**
 * 交易质量（进出场效率），字段与 computeAttribution 的 byTrade 一致。
 * @param {unknown} trades 交易序列
 * @returns {object} 交易质量
 */
export function tradeQuality(trades) {
  const tradeRows = normalizeTrades(trades);
  const holdStats = buildHoldDays(tradeRows);
  return sanitizeNumbers(buildTradeQuality(tradeRows, holdStats));
}
