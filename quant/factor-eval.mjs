// 因子有效性检验库：IC/IR、分层回测与换手代理。
// 约定：
// 1. 纯函数、零第三方依赖，不读写文件，也不发起网络请求，可直接被回测与
//    研究脚本复用。
// 2. 因子值与未来收益均为小数口径（0.01 表示 1%）。所有对外数值都是有限数，
//    不会返回 NaN 或 Infinity；样本不足或分母为 0 时按注释返回 null 或 0。
// 3. 面板数据是"逐条记录"的数组：{ date, secid, factor, forward }。
//    factor 为当日截面因子值，forward 为未来 h 日收益，两者都可能为 null；
//    同一个 date 下的多条记录构成一个截面。
// 4. 统计口径：
//    - 只使用 factor 与 forward 都有效的记录（非数值、NaN、正负无穷均剔除）；
//    - icSeries / summary 只统计有效样本数 >= minCrossSection 的截面，
//      且要求 rankIC 可定义（至少 5 个样本、两侧名次方差都大于 0），
//      不满足条件的日子直接跳过，不计入 IC 序列；
//    - layered / spread / longShortIR / monotonicity / topTurnover / coverage
//      使用面板中"全部"有效截面（不受 minCrossSection 过滤），保证分层样本完整；
//    - 分层用名次分箱：升序排序后第 i 个名次（0 基）落在 floor(i * Q / n) 层，
//      因此各层样本数最多相差 1，余数落在靠前的层；
//    - 胜率按 forward > 0 计胜，forward 恰为 0 不算胜；
//    - 并列因子值保持输入顺序（稳定排序），不额外打散。

const DEFAULT_MIN_CROSS_SECTION = 5;
const DEFAULT_QUANTILES = 5;
const DEFAULT_TOP_N = 10;
const MIN_RANK_SAMPLES = 5;
const MAX_QUANTILES = 1000;
const CORRELATION_TOLERANCE = 1e-12;
const STANDARD_DEVIATION_TOLERANCE = 1e-12;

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
 * 算术平均数；空数组或累加溢出时返回 0。
 * @param {number[]} values 数值数组
 * @returns {number} 平均数
 */
function meanOf(values) {
  if (!Array.isArray(values) || values.length === 0) {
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
 * 浮点求和误差会让常数序列得到 1e-17 级的标准差，这类噪声按 0 处理
 * （阈值 1e-12 * max(1, |均值|)），避免算出 1e15 级的假 IR。
 * @param {number[]} values 数值数组
 * @returns {number} 样本标准差
 */
function sampleStandardDeviation(values) {
  if (!Array.isArray(values) || values.length < 2) {
    return 0;
  }
  const average = meanOf(values);
  let squaredSum = 0;
  for (const value of values) {
    const delta = value - average;
    squaredSum += delta * delta;
    if (!Number.isFinite(squaredSum)) {
      return 0;
    }
  }
  const variance = squaredSum / (values.length - 1);
  if (!(variance > 0)) {
    return 0;
  }
  const deviation = Math.sqrt(variance);
  if (!Number.isFinite(deviation)) {
    return 0;
  }
  const scale = Math.max(1, Math.abs(average));
  if (deviation <= STANDARD_DEVIATION_TOLERANCE * scale) {
    return 0;
  }
  return deviation;
}

/**
 * 信息比率：均值 / 样本标准差。标准差为 0 或样本为空时按约定返回 0。
 * @param {number[]} values 日度序列
 * @returns {number} 信息比率
 */
function informationRatioOf(values) {
  const deviation = sampleStandardDeviation(values);
  if (deviation === 0) {
    return 0;
  }
  return finiteOrZero(meanOf(values) / deviation);
}

/**
 * 计算 1 基名次，并列值取平均名次（例如两个并列第 2，名次都是 2.5）。
 * @param {number[]} values 数值数组
 * @returns {number[]} 与输入等长的名次数组
 */
function averageRanks(values) {
  const length = values.length;
  const order = values.map((value, index) => index);
  order.sort((left, right) => {
    if (values[left] !== values[right]) {
      return values[left] - values[right];
    }
    return left - right;
  });
  const ranks = new Array(length).fill(0);
  let start = 0;
  while (start < length) {
    let end = start;
    while (
      end + 1 < length &&
      values[order[end + 1]] === values[order[start]]
    ) {
      end += 1;
    }
    const average = (start + end) / 2 + 1;
    for (let i = start; i <= end; i += 1) {
      ranks[order[i]] = average;
    }
    start = end + 1;
  }
  return ranks;
}

/**
 * 对两组名次做皮尔逊相关。
 * 有效样本不足 2 个、方差为 0 或结果非有限时返回 null；
 * 浮点误差导致的 0.9999999999 一类结果会吸附到 ±1。
 * @param {number[]} leftRanks 左侧名次
 * @param {number[]} rightRanks 右侧名次
 * @returns {number|null} 相关系数
 */
function correlationOfRanks(leftRanks, rightRanks) {
  const length = Math.min(leftRanks.length, rightRanks.length);
  if (length < 2) {
    return null;
  }
  const leftMean = meanOf(leftRanks);
  const rightMean = meanOf(rightRanks);
  let covariance = 0;
  let leftSquares = 0;
  let rightSquares = 0;
  for (let i = 0; i < length; i += 1) {
    const leftDelta = leftRanks[i] - leftMean;
    const rightDelta = rightRanks[i] - rightMean;
    covariance += leftDelta * rightDelta;
    leftSquares += leftDelta * leftDelta;
    rightSquares += rightDelta * rightDelta;
  }
  if (
    !Number.isFinite(covariance) ||
    !Number.isFinite(leftSquares) ||
    !Number.isFinite(rightSquares)
  ) {
    return null;
  }
  // 任一侧名次方差为 0 时相关系数没有定义。
  if (leftSquares <= 0 || rightSquares <= 0) {
    return null;
  }
  const value = covariance / Math.sqrt(leftSquares * rightSquares);
  if (!Number.isFinite(value)) {
    return null;
  }
  if (Math.abs(value - 1) <= CORRELATION_TOLERANCE) {
    return 1;
  }
  if (Math.abs(value + 1) <= CORRELATION_TOLERANCE) {
    return -1;
  }
  return value;
}

/**
 * 规整 quantile 数量：缺失或小于 1 时使用 fallback，并限制在 1..1000。
 * @param {unknown} quantiles 分层数量
 * @param {number} fallback 回退值，0 表示不返回分层
 * @returns {number} 规整后的层数
 */
function normalizeQuantileCount(quantiles, fallback) {
  const number = toFiniteNumber(quantiles);
  if (number === null) {
    return fallback;
  }
  const count = Math.floor(number);
  if (count < 1) {
    return fallback;
  }
  return Math.min(count, MAX_QUANTILES);
}

/**
 * 规整正整数参数（minCrossSection、topN 等）。
 * 缺失、非数值或小于 1 时回退到 fallback。
 * @param {unknown} value 原始取值
 * @param {number} fallback 回退值
 * @returns {number} 正整数
 */
function normalizePositiveInteger(value, fallback) {
  const number = toFiniteNumber(value);
  if (number === null) {
    return fallback;
  }
  const integer = Math.floor(number);
  return integer >= 1 ? integer : fallback;
}

/**
 * 过滤面板中的无效记录，并复制为只含 date/secid/factor/forward 的对象。
 * 不排序、不修改入参。secid 缺失或为空串时记为 null（仍参与 IC 与分层，
 * 只是无法进入换手名单）。
 * @param {unknown} panel 面板数据
 * @returns {Array<{date: string, secid: string|null, factor: number, forward: number}>} 有效记录
 */
function normalizePanel(panel) {
  if (!Array.isArray(panel)) {
    return [];
  }
  const records = [];
  for (const item of panel) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const date = typeof item.date === "string" ? item.date.trim() : "";
    if (date === "") {
      continue;
    }
    const factor = toFiniteNumber(item.factor);
    const forward = toFiniteNumber(item.forward);
    if (factor === null || forward === null) {
      continue;
    }
    const secid =
      typeof item.secid === "string" && item.secid.trim() !== ""
        ? item.secid.trim()
        : null;
    records.push({ date, secid, factor, forward });
  }
  return records;
}

/**
 * 日期升序比较，保证 IC 序列与换手序列按时间推进。
 * @param {string} left 左侧日期
 * @param {string} right 右侧日期
 * @returns {number} 比较结果
 */
function compareDates(left, right) {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/**
 * 按日期分组有效记录，日期按字符串升序（ISO 日期即时间顺序）。
 * @param {unknown} panel 面板数据
 * @returns {{dates: string[], groups: Map<string, Array<object>>}} 日期列表与分组
 */
function groupValidPanel(panel) {
  const groups = new Map();
  for (const record of normalizePanel(panel)) {
    const list = groups.get(record.date);
    if (list) {
      list.push(record);
    } else {
      groups.set(record.date, [record]);
    }
  }
  const dates = Array.from(groups.keys()).sort(compareDates);
  return { dates, groups };
}

/**
 * 分层统计：每个截面按因子升序排序后按名次分箱，汇总各层未来收益。
 * 同时返回每个交易日的"最高层均值 − 最低层均值"，供 longShortIR 使用；
 * 截面不足两层或首末层为空时不产生该日的价差。
 * 空层保留在结果里（count 为 0、meanForward 为 0、winRate 为 0），
 * 保证对外结构里始终有 Q 个层。
 * @param {string[]} dates 日期升序列表
 * @param {Map<string, Array<object>>} groups 日期到有效记录的分组
 * @param {number} quantileCount 层数
 * @returns {{
 *   layers: Array<{quantile: number, label: string, meanForward: number, count: number, winRate: number}>,
 *   dailySpreads: number[]
 * }} 分层结果与逐日首末层价差
 */
function computeLayeredSeries(dates, groups, quantileCount) {
  const sums = new Array(quantileCount).fill(0);
  const counts = new Array(quantileCount).fill(0);
  const winCounts = new Array(quantileCount).fill(0);
  const labels = quantileLabels(quantileCount);
  const dailySpreads = [];

  for (const date of dates) {
    const records = groups.get(date);
    if (!Array.isArray(records) || records.length === 0) {
      continue;
    }
    // 稳定排序：并列因子值保持输入顺序。
    const sorted = records.slice();
    sorted.sort((left, right) => left.factor - right.factor);
    const length = sorted.length;
    const daySums = new Array(quantileCount).fill(0);
    const dayCounts = new Array(quantileCount).fill(0);

    for (let i = 0; i < length; i += 1) {
      const bucket = Math.floor((i * quantileCount) / length);
      const record = sorted[i];
      sums[bucket] += record.forward;
      counts[bucket] += 1;
      daySums[bucket] += record.forward;
      dayCounts[bucket] += 1;
      if (record.forward > 0) {
        winCounts[bucket] += 1;
      }
    }

    const bottomCount = dayCounts[0];
    const topCount = dayCounts[quantileCount - 1];
    if (quantileCount >= 2 && bottomCount > 0 && topCount > 0) {
      // 极端大数相减可能溢出，此时该日不产生价差，避免把 NaN 混进序列。
      const dailySpread =
        daySums[quantileCount - 1] / topCount - daySums[0] / bottomCount;
      if (Number.isFinite(dailySpread)) {
        dailySpreads.push(dailySpread);
      }
    }
  }

  const layers = [];
  for (let i = 0; i < quantileCount; i += 1) {
    const count = counts[i];
    layers.push({
      quantile: i + 1,
      label: labels[i],
      meanForward: count > 0 ? finiteOrZero(sums[i] / count) : 0,
      count,
      winRate: count > 0 ? finiteOrZero(winCounts[i] / count) : 0,
    });
  }
  return { layers, dailySpreads };
}

/**
 * 换手代理核心逻辑：每期取因子最高的 topN 个 secid，与上一期比较重合比例。
 * 重合度 = 交集数量 / 两期较短名单长度（0~1，1 表示名单完全一致）；
 * 某期没有可用 secid 时重置对比链。有效比较不足一次时返回 null。
 * @param {string[]} dates 日期升序列表
 * @param {Map<string, Array<object>>} groups 日期到有效记录的分组
 * @param {number} limit 每期名单长度
 * @returns {number|null} 平均重合度
 */
function computeTurnover(dates, groups, limit) {
  let total = 0;
  let comparisons = 0;
  let previous = null;

  for (const date of dates) {
    const records = groups.get(date);
    if (!Array.isArray(records) || records.length === 0) {
      previous = null;
      continue;
    }
    // 稳定排序：并列因子值保持输入顺序。
    const sorted = records.slice();
    sorted.sort((left, right) => right.factor - left.factor);
    const names = new Set();
    for (const record of sorted) {
      if (names.size >= limit) {
        break;
      }
      if (record.secid !== null) {
        names.add(record.secid);
      }
    }
    if (names.size === 0) {
      previous = null;
      continue;
    }
    if (previous !== null) {
      let overlap = 0;
      for (const name of names) {
        if (previous.has(name)) {
          overlap += 1;
        }
      }
      const denominator = Math.min(previous.size, names.size);
      if (denominator > 0) {
        total += overlap / denominator;
        comparisons += 1;
      }
    }
    previous = names;
  }

  if (comparisons === 0) {
    return null;
  }
  const value = total / comparisons;
  if (!Number.isFinite(value)) {
    return null;
  }
  return Math.min(1, Math.max(0, value));
}

/**
 * 秩相关系数（Spearman）。先对两组数值取平均名次，再计算皮尔逊相关。
 * 逐位配对，任一侧为 null/NaN/Infinity 的记录整对剔除。
 * 有效样本不足 5 个或任一侧名次方差为 0 时返回 null（相关系数无定义）。
 * @param {unknown} a 数值数组
 * @param {unknown} b 数值数组
 * @returns {number|null} 秩相关系数
 */
export function spearman(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    return null;
  }
  const left = [];
  const right = [];
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const leftValue = toFiniteNumber(a[i]);
    const rightValue = toFiniteNumber(b[i]);
    if (leftValue === null || rightValue === null) {
      continue;
    }
    left.push(leftValue);
    right.push(rightValue);
  }
  if (left.length < MIN_RANK_SAMPLES) {
    return null;
  }
  return correlationOfRanks(averageRanks(left), averageRanks(right));
}

/**
 * 截面 Rank IC：因子值名次与未来收益名次的相关系数。
 * factor 或 forward 为 null/非数值的记录整条剔除；有效样本不足 5 个、
 * 因子值全相同（名次方差为 0）时返回 null。
 * @param {unknown} pairs 记录数组，元素形如 {factor, forward}
 * @returns {number|null} Rank IC
 */
export function rankIC(pairs) {
  if (!Array.isArray(pairs)) {
    return null;
  }
  const factors = [];
  const forwards = [];
  for (const pair of pairs) {
    if (!pair || typeof pair !== "object") {
      continue;
    }
    const factor = toFiniteNumber(pair.factor);
    const forward = toFiniteNumber(pair.forward);
    if (factor === null || forward === null) {
      continue;
    }
    factors.push(factor);
    forwards.push(forward);
  }
  return spearman(factors, forwards);
}

/**
 * 分层标签，从低到高：Q1、Q2、……
 * 缺失、非数值或小于 1 时返回空数组；上限 1000 层。
 * @param {unknown} quantiles 层数
 * @returns {string[]} 标签数组
 */
export function quantileLabels(quantiles) {
  const count = normalizeQuantileCount(quantiles, 0);
  const labels = [];
  for (let i = 1; i <= count; i += 1) {
    labels.push(`Q${i}`);
  }
  return labels;
}

/**
 * 汇总 IC 序列。
 * mean 为算术平均，std 为样本标准差（分母 n-1），ir = mean / std
 * （std 为 0 时按约定返回 0，避免 Infinity），positiveRate 为 IC > 0 的占比。
 * 空序列返回 {mean: 0, std: 0, ir: 0, positiveRate: 0, samples: 0}。
 * ic 为 null/NaN 的条目会被跳过；date 与 n 只用于展示，不参与统计。
 * @param {unknown} icSeries 形如 [{date, ic, n}] 的数组
 * @returns {{
 *   mean: number,
 *   std: number,
 *   ir: number,
 *   positiveRate: number,
 *   samples: number
 * }} IC 汇总
 */
export function icSummary(icSeries) {
  const values = [];
  if (Array.isArray(icSeries)) {
    for (const item of icSeries) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const ic = toFiniteNumber(item.ic);
      if (ic !== null) {
        values.push(ic);
      }
    }
  }
  const samples = values.length;
  if (samples === 0) {
    return { mean: 0, std: 0, ir: 0, positiveRate: 0, samples: 0 };
  }
  let positiveCount = 0;
  for (const value of values) {
    if (value > 0) {
      positiveCount += 1;
    }
  }
  const meanValue = finiteOrZero(meanOf(values));
  const stdValue = sampleStandardDeviation(values);
  return {
    mean: meanValue,
    std: stdValue,
    ir: stdValue === 0 ? 0 : finiteOrZero(meanValue / stdValue),
    positiveRate: finiteOrZero(positiveCount / samples),
    samples,
  };
}

/**
 * 独立可用的分层回测：每个截面按因子升序分 quantiles 层（名次分箱），
 * 汇总各层的平均未来收益、样本数与胜率（forward > 0 占比）。
 * 使用面板中全部有效截面，不受 evaluatePanel 的 minCrossSection 影响。
 * 空层保留在结果里（count 为 0、meanForward 为 0、winRate 为 0）。
 * @param {unknown} panel 面板数据
 * @param {number} [quantiles=5] 层数
 * @returns {Array<{quantile: number, label: string, meanForward: number, count: number, winRate: number}>} 分层结果
 */
export function layeredReturns(panel, quantiles = 5) {
  const quantileCount = normalizeQuantileCount(quantiles, DEFAULT_QUANTILES);
  const { dates, groups } = groupValidPanel(panel);
  return computeLayeredSeries(dates, groups, quantileCount).layers;
}

/**
 * 因子前 topN 名的换手率代理。
 * 每期取因子最高的 topN 个 secid，与上一期比较重合比例（交集 / 两期较短
 * 名单长度），再对所有相邻期取平均；越低说明名单换得越快。
 * 不足两期（或没有可用 secid）时返回 null；因子并列时保持输入顺序。
 * @param {unknown} panel 面板数据
 * @param {number} [topN=10] 每期名单长度
 * @returns {number|null} 平均重合度（0~1）
 */
export function turnoverProxy(panel, topN = 10) {
  const limit = normalizePositiveInteger(topN, DEFAULT_TOP_N);
  const { dates, groups } = groupValidPanel(panel);
  return computeTurnover(dates, groups, limit);
}

/**
 * 因子有效性检验主入口：一次性给出 IC 序列、汇总、分层与换手。
 * 返回结构固定包含 icSeries / summary / layered / spread / monotonicity /
 * coverage / topTurnover 七项；空面板或全无效数据返回同结构的安全值，
 * 不抛错、不返回 NaN 或 Infinity。
 * - icSeries：只含有效样本数 >= minCrossSection 且 rankIC 可定义的交易日；
 * - summary：icSummary(icSeries) 的结果；
 * - layered：全部有效截面的分层汇总（与 layeredReturns 口径一致）；
 * - spread.topMinusBottom：最高层 meanForward − 最低层 meanForward；
 * - spread.longShortIR：逐日（最高层均值 − 最低层均值）序列的均值 / 样本标准差，
 *   标准差为 0 或不足两日时返回 0；
 * - monotonicity：层序号 1..Q 与各层 meanForward 的秩相关；
 *   有效层不足 5 层（秩相关样本下限）或各层收益相同时返回 0；
 * - coverage：面板中有效截面的数量与平均截面记录数（不受 minCrossSection 过滤）；
 * - topTurnover：相邻两期 topN 名单平均重合度，不足两期返回 null。
 * @param {unknown} panel 面板数据
 * @param {{minCrossSection?: number, quantiles?: number, topN?: number}} [options] 参数
 * @returns {{
 *   icSeries: Array<{date: string, ic: number, n: number}>,
 *   summary: {mean: number, std: number, ir: number, positiveRate: number, samples: number},
 *   layered: Array<{quantile: number, label: string, meanForward: number, count: number, winRate: number}>,
 *   spread: {topMinusBottom: number, longShortIR: number},
 *   monotonicity: number,
 *   coverage: {dates: number, avgCrossSection: number},
 *   topTurnover: number|null
 * }} 检验结果
 */
export function evaluatePanel(panel, options = {}) {
  const config =
    options !== null && typeof options === "object" ? options : {};
  const minCrossSection = normalizePositiveInteger(
    config.minCrossSection,
    DEFAULT_MIN_CROSS_SECTION,
  );
  const quantileCount = normalizeQuantileCount(
    config.quantiles,
    DEFAULT_QUANTILES,
  );
  const topN = normalizePositiveInteger(config.topN, DEFAULT_TOP_N);
  const { dates, groups } = groupValidPanel(panel);

  // IC 序列：截面上有效样本不足、或因子名次方差为 0 的日子直接跳过。
  const icSeries = [];
  let validRecords = 0;
  for (const date of dates) {
    const records = groups.get(date);
    validRecords += records.length;
    if (records.length < minCrossSection) {
      continue;
    }
    const factors = [];
    const forwards = [];
    for (const record of records) {
      factors.push(record.factor);
      forwards.push(record.forward);
    }
    const ic = spearman(factors, forwards);
    if (ic === null) {
      continue;
    }
    icSeries.push({ date, ic, n: records.length });
  }

  const summary = icSummary(icSeries);
  const { layers, dailySpreads } = computeLayeredSeries(
    dates,
    groups,
    quantileCount,
  );

  const bottomMean = layers[0].meanForward;
  const topMean = layers[layers.length - 1].meanForward;

  // 单调性只看非空层，避免空层补 0 拉平曲线。
  const quantileNumbers = [];
  const layerMeans = [];
  for (const layer of layers) {
    if (layer.count > 0) {
      quantileNumbers.push(layer.quantile);
      layerMeans.push(layer.meanForward);
    }
  }
  const monotonicity = spearman(quantileNumbers, layerMeans) ?? 0;

  return {
    icSeries,
    summary,
    layered: layers,
    spread: {
      topMinusBottom: finiteOrZero(topMean - bottomMean),
      longShortIR: informationRatioOf(dailySpreads),
    },
    monotonicity: finiteOrZero(monotonicity),
    coverage: {
      dates: dates.length,
      avgCrossSection:
        dates.length > 0 ? finiteOrZero(validRecords / dates.length) : 0,
    },
    topTurnover: computeTurnover(dates, groups, topN),
  };
}
