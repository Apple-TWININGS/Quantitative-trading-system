// 多因子截面计算库：零依赖、纯函数，只做“单标的取因子值 → 截面标准化 → 加权合成 → 排序选股”。
//
// 因子经济含义与计算口径：
// - momentum 动量：过去 window 日累计涨幅 close[i]/close[i-window]-1，趋势延续假设下越大越强；
// - reversal 反转：动量取负，对应短期超跌反弹假设，越大越强；
// - volatility 波动：最近 window 个日收益的样本标准差（分母 n-1）乘 √252 年化，越小越稳；
// - liquidity 流动性：最近 window 日成交额均值取 log10，成交额恒为 0 时退化为成交量口径；
// - ma_distance 均线偏离：close[i] / SMA(window) - 1，衡量价格相对均线的乖离程度；
// - rsi 强弱：Wilder RSI 映射到 (rsi-50)/50，取值落在 [-1,1]，越高越强。
//
// 统一约定：
// 1. 输入是 number[]（可含 null，null 代表停牌或数据不足），输出等长，缺失处一律 null。
// 2. 输出中不会出现 NaN / Infinity / undefined；非法参数不抛异常，按“长度对齐 + null”处理。
// 3. 内置因子要求 i 是非负整数且 i - window >= 0；window 缺省取 factorTypes() 的 defaultWindow。
// 4. 所有函数都是纯函数：不读写文件、不联网、不使用外部状态。
import { rsi as rsiIndicator } from "./indicators.mjs";

// 年化交易日数：波动因子按 √252 折算成年化波动率
const TRADING_DAYS = 252;

// 合成因子的默认覆盖率阈值：低于该阈值的位置不给出合成分数
const DEFAULT_MIN_COVERAGE = 0.6;

// 因子元信息：defaultWindow 供 spec.window 缺省使用，minWindow / maxWindow 供界面校验；
// needsExternal 标记是否需要行情之外的字段。6 个内置因子都只用行情字段，故全部为 false；
// factorValue 仍保留外部字段分支，便于扩展 marketCap / pe / pb 这类估值因子。
const FACTOR_TYPES = [
  {
    key: "momentum",
    label: "动量",
    description: "过去 window 日累计涨幅 close[i]/close[i-window]-1；趋势延续假设下越大越强。",
    defaultWindow: 20,
    minWindow: 1,
    maxWindow: 250,
    needsExternal: false,
  },
  {
    key: "reversal",
    label: "反转",
    description: "动量取负 -(close[i]/close[i-window]-1)；短期超跌反弹假设下越大越强。",
    defaultWindow: 5,
    minWindow: 1,
    maxWindow: 250,
    needsExternal: false,
  },
  {
    key: "volatility",
    label: "波动",
    description: "最近 window 个日收益的样本标准差 × √252 年化；越小越稳，默认方向 -1。",
    defaultWindow: 20,
    minWindow: 2,
    maxWindow: 250,
    needsExternal: false,
  },
  {
    key: "liquidity",
    label: "流动性",
    description: "最近 window 日成交额均值取 log10；成交额恒为 0 时退化为成交量，都不可用返回 null。",
    defaultWindow: 20,
    minWindow: 1,
    maxWindow: 250,
    needsExternal: false,
  },
  {
    key: "ma_distance",
    label: "均线偏离",
    description: "close[i] / SMA(window) - 1，衡量价格相对均线的乖离程度。",
    defaultWindow: 20,
    minWindow: 1,
    maxWindow: 250,
    needsExternal: false,
  },
  {
    key: "rsi",
    label: "强弱",
    description: "Wilder RSI 映射到 (rsi-50)/50，取值 [-1,1]，越高越强。",
    defaultWindow: 14,
    minWindow: 2,
    maxWindow: 250,
    needsExternal: false,
  },
];

// 因子类型索引：key → 元信息
const TYPE_INDEX = new Map(FACTOR_TYPES.map((item) => [item.key, item]));

// 有效数值：只有有限数字参与计算
function isNum(value) {
  return typeof value === "number" && Number.isFinite(value);
}

// 结果兜底：非有限数字转 null，并把 -0 归一为 0，保证输出只有 null 或有限数字
function finalize(value) {
  if (!isNum(value)) return null;
  return value === 0 ? 0 : value;
}

// 生成等长全 null 数组
function nulls(length) {
  return new Array(length).fill(null);
}

// 输入长度：非数组按空序列处理
function lenOf(values) {
  return Array.isArray(values) ? values.length : 0;
}

// 下标归一：只接受非负整数，其余返回 -1
function toIndex(i) {
  return Number.isInteger(i) && i >= 0 ? i : -1;
}

// 复制为等长数组：非有限值统一转 null，保证输出契约
function copyValues(values) {
  const n = lenOf(values);
  const out = nulls(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = isNum(values[i]) ? finalize(values[i]) : null;
  }
  return out;
}

// 序列字段：必须是数组，缺失时返回 null
function fieldArray(series, field) {
  const value = series[field];
  return Array.isArray(value) ? value : null;
}

// 最近 window 个值的算术平均：窗口内出现缺失或非有限值则整窗无效
function windowMean(values, idx, window) {
  let sum = 0;
  for (let k = 0; k < window; k += 1) {
    const value = values[idx - window + 1 + k];
    if (!isNum(value)) return null;
    sum += value;
  }
  return sum / window;
}

// 分位归一：非有限值回退默认值，并夹到 [0,1]
function clampQuantile(value, fallback) {
  if (!isNum(value)) return fallback;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

// 有序数组的线性插值分位：位置 p*(n-1)，在相邻两个次序统计量之间按比例插值
function quantileSorted(sorted, p) {
  const n = sorted.length;
  if (n === 0) return null;
  const position = p * (n - 1);
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  if (lowerIndex === upperIndex) return sorted[lowerIndex];
  const weight = position - lowerIndex;
  return sorted[lowerIndex] * (1 - weight) + sorted[upperIndex] * weight;
}

// 外部字段定位：先精确匹配，再忽略大小写匹配（marketcap → marketCap）
function findExternalField(series, name) {
  if (typeof name !== "string" || name.length === 0) return null;
  if (Object.prototype.hasOwnProperty.call(series, name)) return name;
  const target = name.toLowerCase();
  for (const key of Object.keys(series)) {
    if (key.toLowerCase() === target) return key;
  }
  return null;
}

// 外部字段取值：标量（如 pe/pb）在整个横截面共用，序列（如按日估值）按 i 取值
function externalValue(spec, series, idx) {
  const name = typeof spec.field === "string" ? spec.field : spec.type;
  const field = findExternalField(series, name);
  if (field === null) return null;
  const source = series[field];
  if (isNum(source)) return finalize(source);
  if (Array.isArray(source)) {
    const value = idx < source.length ? source[idx] : null;
    return finalize(value);
  }
  return null;
}

// 窗口归一：缺省用 defaultWindow；显式传入但不是数字或不足 1 时视为非法窗口
function resolveWindow(window, meta) {
  if (window === undefined || window === null) return meta.defaultWindow;
  if (!isNum(window)) return null;
  const size = Math.floor(window);
  return size >= 1 ? size : null;
}

// 动量：close[i]/close[i-window]-1；sign 取 -1 即反转因子
function momentumValue(series, idx, window, sign) {
  const close = fieldArray(series, "close");
  if (!close || idx >= close.length) return null;
  const base = close[idx - window];
  const current = close[idx];
  if (!isNum(base) || !isNum(current) || base === 0) return null;
  return finalize(sign * (current / base - 1));
}

// 波动：最近 window 个日收益的样本标准差乘 √252；收益恒定时恰为 0
function volatilityValue(series, idx, window) {
  const close = fieldArray(series, "close");
  if (!close || idx >= close.length) return null;
  // 单个日收益无法估计样本离散度
  if (window < 2) return null;
  const returns = new Array(window);
  let sum = 0;
  for (let k = 0; k < window; k += 1) {
    const t = idx - window + 1 + k;
    const previous = close[t - 1];
    const current = close[t];
    if (!isNum(previous) || !isNum(current) || previous === 0) return null;
    returns[k] = current / previous - 1;
    sum += returns[k];
  }
  const mean = sum / window;
  let sumSq = 0;
  for (const value of returns) {
    const deviation = value - mean;
    sumSq += deviation * deviation;
  }
  const variance = sumSq / (window - 1);
  if (!isNum(variance) || variance <= 0) return 0;
  return finalize(Math.sqrt(variance) * Math.sqrt(TRADING_DAYS));
}

// 流动性：成交额均值取 log10（量级压缩，便于截面比较）；成交额全 0 或缺失时用成交量
function liquidityValue(series, idx, window) {
  const amount = fieldArray(series, "amount");
  const volume = fieldArray(series, "volume");
  const amountMean = amount && idx < amount.length ? windowMean(amount, idx, window) : null;
  if (amountMean !== null && amountMean > 0) return finalize(Math.log10(amountMean));
  // 成交额不可用（全 0、缺失或含缺口）→ 退化为成交量口径
  const volumeMean = volume && idx < volume.length ? windowMean(volume, idx, window) : null;
  if (volumeMean !== null && volumeMean > 0) return finalize(Math.log10(volumeMean));
  return null;
}

// 均线偏离：close[i]/SMA(window)-1；均线为 0 时相对偏离无定义
function maDistanceValue(series, idx, window) {
  const close = fieldArray(series, "close");
  if (!close || idx >= close.length) return null;
  const average = windowMean(close, idx, window);
  if (average === null || average === 0) return null;
  return finalize(close[idx] / average - 1);
}

// 强弱：复用 indicators 的 Wilder RSI，再线性映射到 [-1,1]
function rsiFactorValue(series, idx, window) {
  const close = fieldArray(series, "close");
  if (!close || idx >= close.length) return null;
  const value = rsiIndicator(close, window)[idx];
  if (!isNum(value)) return null;
  return finalize((value - 50) / 50);
}

// 因子元信息：返回副本，调用方修改不会污染库内状态
export function factorTypes() {
  return FACTOR_TYPES.map((item) => ({ ...item }));
}

// 单标的因子取值：spec = { type, window }，返回 number|null
// 未知 type 走外部字段分支（marketCap/pe/pb 等），其余非法情况一律 null
export function factorValue(spec, series, i) {
  const def = typeof spec === "string" ? { type: spec } : spec;
  if (!def || typeof def !== "object" || Array.isArray(def)) return null;
  const type = typeof def.type === "string" ? def.type.trim().toLowerCase() : "";
  if (type === "") return null;
  const idx = toIndex(i);
  if (idx < 0 || !series || typeof series !== "object") return null;
  const meta = TYPE_INDEX.get(type);
  if (!meta) return externalValue(def, series, idx);
  const window = resolveWindow(def.window, meta);
  if (window === null) return null;
  // 窗口不完整（数据长度不足或 i 太靠前）时无法计算
  if (idx - window < 0) return null;
  switch (meta.key) {
    case "momentum":
      return momentumValue(series, idx, window, 1);
    case "reversal":
      return momentumValue(series, idx, window, -1);
    case "volatility":
      return volatilityValue(series, idx, window);
    case "liquidity":
      return liquidityValue(series, idx, window);
    case "ma_distance":
      return maDistanceValue(series, idx, window);
    case "rsi":
      return rsiFactorValue(series, idx, window);
    default:
      return null;
  }
}

// 截面取值：entries 为 [{ secid, series, i }]，返回 secid → 因子值；非法条目值为 null
export function crossSection(spec, entries) {
  const out = new Map();
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.secid === undefined || entry.secid === null) continue;
    out.set(entry.secid, factorValue(spec, entry.series, entry.i));
  }
  return out;
}

// 截面缩尾：只在有效值上取分位（线性插值），把超出边界的位置截断到边界；
// 有效值少于 3 个或 lower >= upper 时没有统计意义，直接返回原值副本。
export function winsorize(values, lower = 0.01, upper = 0.99) {
  const base = copyValues(values);
  const lo = clampQuantile(lower, 0.01);
  const hi = clampQuantile(upper, 0.99);
  const valid = [];
  for (const value of base) if (value !== null) valid.push(value);
  if (lo >= hi || valid.length < 3) return base;
  valid.sort((a, b) => a - b);
  const lowBound = quantileSorted(valid, lo);
  const highBound = quantileSorted(valid, hi);
  const out = nulls(base.length);
  for (let i = 0; i < base.length; i += 1) {
    const value = base[i];
    if (value === null) continue;
    if (value < lowBound) out[i] = finalize(lowBound);
    else if (value > highBound) out[i] = finalize(highBound);
    else out[i] = value;
  }
  return out;
}

// 截面 z 分数：(v - 均值) / 样本标准差（分母 n-1，与项目内 indicators/metrics 口径一致）；
// 有效值不足 2 个或 σ=0 时没有可比离散度，有效位置全部输出 0。
export function zscore(values) {
  const base = copyValues(values);
  const n = base.length;
  const out = nulls(n);
  const valid = [];
  for (let i = 0; i < n; i += 1) if (base[i] !== null) valid.push(i);
  const count = valid.length;
  if (count === 0) return out;
  if (count < 2) {
    for (const idx of valid) out[idx] = 0;
    return out;
  }
  let sum = 0;
  for (const idx of valid) sum += base[idx];
  const mean = sum / count;
  let sumSq = 0;
  for (const idx of valid) {
    const deviation = base[idx] - mean;
    sumSq += deviation * deviation;
  }
  const variance = sumSq / (count - 1);
  if (!isNum(variance) || variance <= 0) {
    for (const idx of valid) out[idx] = 0;
    return out;
  }
  const sigma = Math.sqrt(variance);
  for (const idx of valid) out[idx] = finalize((base[idx] - mean) / sigma);
  return out;
}

// 截面分位：有效值映射到 [0,1]；并列取平均秩，再按 (rank-1)/(n-1) 归一
export function rankNormalize(values) {
  const base = copyValues(values);
  const n = base.length;
  const out = nulls(n);
  const valid = [];
  for (let i = 0; i < n; i += 1) {
    if (base[i] !== null) valid.push({ index: i, value: base[i] });
  }
  const count = valid.length;
  if (count === 0) return out;
  valid.sort((a, b) => a.value - b.value || a.index - b.index);
  if (count === 1) {
    out[valid[0].index] = 0;
    return out;
  }
  let start = 0;
  while (start < count) {
    let end = start;
    while (end + 1 < count && valid[end + 1].value === valid[start].value) end += 1;
    // 平均秩：同并列组共享 (起名次 + 止名次)/2，名次从 1 开始
    const averageRank = (start + 1 + end + 1) / 2;
    const percentile = (averageRank - 1) / (count - 1);
    for (let k = start; k <= end; k += 1) out[valid[k].index] = finalize(percentile);
    start = end + 1;
  }
  return out;
}

// 因子标准化：先按 options.winsor 缩尾，再按 method（zscore|rank）标准化，最后乘 direction；
// null 始终保留 null，便于下游按缺失处理。
export function normalizeFactor(values, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  let base = copyValues(values);
  if (Array.isArray(opts.winsor) && opts.winsor.length >= 2) {
    base = winsorize(base, opts.winsor[0], opts.winsor[1]);
  }
  const method = typeof opts.method === "string" ? opts.method.trim().toLowerCase() : "";
  const standardized = method === "rank" ? rankNormalize(base) : zscore(base);
  const direction = isNum(opts.direction) && opts.direction < 0 ? -1 : 1;
  const out = new Array(standardized.length);
  for (let i = 0; i < standardized.length; i += 1) {
    const value = standardized[i];
    out[i] = value === null ? null : finalize(value * direction);
  }
  return out;
}

// 多因子合成：每个因子先标准化，再按权重求加权均值；
// 只有“数据存在且权重非零”的因子参与，未在 weights 登记的因子忽略、缺失权重按 0 处理；
// 每个位置的实际参与比例 = 有值因子数 / 参与因子总数，低于 minCoverage 时输出 null。
export function combineFactors(factorMaps, weights, options = {}) {
  const maps =
    factorMaps && typeof factorMaps === "object" && !Array.isArray(factorMaps) ? factorMaps : {};
  const weightTable =
    weights && typeof weights === "object" && !Array.isArray(weights) ? weights : {};
  const opts = options && typeof options === "object" ? options : {};
  const method = typeof opts.method === "string" ? opts.method.trim().toLowerCase() : "zscore";
  const minCoverage = isNum(opts.minCoverage) ? opts.minCoverage : DEFAULT_MIN_COVERAGE;
  // 输出长度取各因子序列的最大长度，保证与输入下标对齐
  let length = 0;
  for (const value of Object.values(maps)) {
    if (Array.isArray(value) && value.length > length) length = value.length;
  }
  const scores = nulls(length);
  const coverage = new Array(length).fill(0);
  const active = [];
  for (const key of Object.keys(weightTable)) {
    const weight = isNum(weightTable[key]) ? weightTable[key] : 0;
    const values = maps[key];
    if (weight === 0 || !Array.isArray(values)) continue;
    active.push({ key, weight, values: normalizeFactor(values, { method }) });
  }
  if (active.length === 0) return { scores, coverage, usedFactors: [] };
  // 按权重降序（权重相同保持登记顺序）
  const usedFactors = active
    .slice()
    .sort((a, b) => b.weight - a.weight)
    .map((item) => item.key);
  for (let k = 0; k < length; k += 1) {
    let sumWeight = 0;
    let weightedSum = 0;
    let participants = 0;
    for (const item of active) {
      const value = item.values[k];
      if (!isNum(value)) continue;
      weightedSum += item.weight * value;
      sumWeight += item.weight;
      participants += 1;
    }
    const ratio = participants / active.length;
    coverage[k] = finalize(ratio);
    if (participants === 0 || ratio < minCoverage || sumWeight === 0) continue;
    scores[k] = finalize(weightedSum / sumWeight);
  }
  return { scores, coverage, usedFactors };
}

// 选股：按分数降序取前 n 个下标；null/非有限值跳过，并列按原下标升序；
// n <= 0 返回空数组，n 超过有效数量返回全部；n 缺省或非有限时同样返回全部。
export function selectTop(scores, n) {
  const list = Array.isArray(scores) ? scores : [];
  const size = isNum(n) ? Math.floor(n) : list.length;
  if (size <= 0) return [];
  const ranked = [];
  for (let i = 0; i < list.length; i += 1) {
    const value = list[i];
    if (!isNum(value)) continue;
    ranked.push({ index: i, value });
  }
  ranked.sort((a, b) => b.value - a.value || a.index - b.index);
  const out = [];
  const limit = Math.min(size, ranked.length);
  for (let k = 0; k < limit; k += 1) out.push(ranked[k].index);
  return out;
}
