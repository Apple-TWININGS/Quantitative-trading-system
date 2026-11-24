// 技术指标库：零依赖、纯函数，供策略层与图表层复用。
//
// 统一约定：
// 1. 输入是 number[]（可含 null），输出是等长的 (number|null)[]；预热期、无效窗口、除零一律填 null。
// 2. 输出中不会出现 NaN / undefined / Infinity；非法参数不抛异常，按“长度对齐 + 全 null”处理。
// 3. 口径：
//    - sma：period 个有效值的算术平均；
//    - ema：预热 period-1 个 null，首个值取前 period 个有效值的 SMA，之后按 k=2/(period+1) 递推；
//    - rsi：Wilder 平滑，首值取前 period 个涨跌幅的算术平均，之后 avg=(avg*(period-1)+cur)/period；
//    - macd：dif=ema(快)-ema(慢)，dea=ema(dif 的有效段)，hist=2*(dif-dea)（A 股 MACD 柱口径）；
//    - boll：中轨=SMA，上下轨=中轨±k*样本标准差，width=(上轨-下轨)/中轨；
//    - stdev：样本标准差，分母 n-1；
//    - crossOver/crossUnder：前一位置严格低于/高于且当前位置严格高于/低于才算穿越，相等不算。
// 4. 窗口里出现 null 视为窗口无效；ema 跳过 null 保留状态，rsi/atr 遇到缺口重新预热，避免产生 NaN。

// 有效数值：只有有限数字参与计算
function isNum(value) {
  return typeof value === "number" && Number.isFinite(value);
}

// 结果兜底：非有限数字一律转成 null
function finiteOrNull(value) {
  return isNum(value) ? value : null;
}

// 周期归一化：必须是正数并向下取整，非法周期返回 0
function toPeriod(period) {
  if (!isNum(period)) return 0;
  const p = Math.floor(period);
  return p > 0 ? p : 0;
}

// 输入长度：非数组按空序列处理
function lenOf(values) {
  return Array.isArray(values) ? values.length : 0;
}

// 生成等长的全 null 数组
function nulls(length) {
  return new Array(length).fill(null);
}

// 简单移动平均：窗口内全部为有效值才输出
export function sma(values, period) {
  const n = lenOf(values);
  const out = nulls(n);
  const p = toPeriod(period);
  if (p === 0 || p > n) return out;
  let sum = 0;
  let invalid = 0;
  for (let i = 0; i < n; i += 1) {
    const cur = values[i];
    if (isNum(cur)) sum += cur;
    else invalid += 1;
    if (i >= p) {
      const old = values[i - p];
      if (isNum(old)) sum -= old;
      else invalid -= 1;
    }
    if (i >= p - 1 && invalid === 0) out[i] = finiteOrNull(sum / p);
  }
  return out;
}

// 指数移动平均：首个有效段凑满 period 个值时用 SMA 作种子，之后递推
export function ema(values, period) {
  const n = lenOf(values);
  const out = nulls(n);
  const p = toPeriod(period);
  if (p === 0) return out;
  const k = 2 / (p + 1);
  let warmSum = 0;
  let warmCount = 0;
  let prev = null;
  for (let i = 0; i < n; i += 1) {
    const cur = values[i];
    if (!isNum(cur)) continue;
    if (prev === null) {
      warmSum += cur;
      warmCount += 1;
      if (warmCount < p) continue;
      prev = warmSum / p;
    } else {
      prev = cur * k + prev * (1 - k);
    }
    out[i] = finiteOrNull(prev);
  }
  return out;
}

// RSI 换算：全涨 100、全跌 0、全平 50，避免除以零
function rsiFrom(avgGain, avgLoss) {
  if (avgGain === 0 && avgLoss === 0) return 50;
  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

// 相对强弱指标：Wilder 平滑，首个值取前 period 个涨跌幅的算术平均
export function rsi(values, period = 14) {
  const n = lenOf(values);
  const out = nulls(n);
  const p = toPeriod(period);
  if (p === 0 || n <= p) return out;
  let prev = null;
  let warmGain = 0;
  let warmLoss = 0;
  let warmCount = 0;
  let avgGain = null;
  let avgLoss = null;
  for (let i = 0; i < n; i += 1) {
    const cur = values[i];
    if (!isNum(cur) || prev === null) {
      // 数据缺口：切断连续性并重新预热，保证不会出现 NaN
      prev = isNum(cur) ? cur : null;
      warmGain = 0;
      warmLoss = 0;
      warmCount = 0;
      avgGain = null;
      avgLoss = null;
      continue;
    }
    const change = cur - prev;
    prev = cur;
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    if (avgGain === null) {
      warmGain += gain;
      warmLoss += loss;
      warmCount += 1;
      if (warmCount < p) continue;
      avgGain = warmGain / p;
      avgLoss = warmLoss / p;
    } else {
      avgGain = (avgGain * (p - 1) + gain) / p;
      avgLoss = (avgLoss * (p - 1) + loss) / p;
    }
    out[i] = finiteOrNull(rsiFrom(avgGain, avgLoss));
  }
  return out;
}

// MACD：快慢 EMA 之差为 DIF，DIF 有效段的 EMA 为 DEA，柱体按 2*(DIF-DEA) 计算
export function macd(values, fast = 12, slow = 26, signal = 9) {
  const n = lenOf(values);
  const res = { dif: nulls(n), dea: nulls(n), hist: nulls(n) };
  const fastP = toPeriod(fast);
  const slowP = toPeriod(slow);
  const signalP = toPeriod(signal);
  if (fastP === 0 || slowP === 0 || signalP === 0) return res;
  const fastLine = ema(values, fastP);
  const slowLine = ema(values, slowP);
  for (let i = 0; i < n; i += 1) {
    if (isNum(fastLine[i]) && isNum(slowLine[i])) {
      res.dif[i] = finiteOrNull(fastLine[i] - slowLine[i]);
    }
  }
  const deaLine = ema(res.dif, signalP);
  for (let i = 0; i < n; i += 1) {
    res.dea[i] = deaLine[i];
    if (isNum(res.dif[i]) && isNum(deaLine[i])) {
      res.hist[i] = finiteOrNull((res.dif[i] - deaLine[i]) * 2);
    }
  }
  return res;
}

// 真实波幅 TR：max(高-低, |高-前收|, |低-前收|)；首根或前收缺失时退化为高-低
export function trueRange(bars) {
  const list = Array.isArray(bars) ? bars : [];
  const n = list.length;
  const out = nulls(n);
  let prevClose = null;
  for (let i = 0; i < n; i += 1) {
    const bar = list[i];
    if (!bar || typeof bar !== "object") {
      prevClose = null;
      continue;
    }
    const high = bar.high;
    const low = bar.low;
    const close = bar.close;
    const hasHL = isNum(high) && isNum(low);
    if (hasHL) {
      const hl = high - low;
      if (prevClose === null) {
        out[i] = finiteOrNull(hl);
      } else {
        out[i] = finiteOrNull(Math.max(hl, Math.abs(high - prevClose), Math.abs(low - prevClose)));
      }
    }
    prevClose = isNum(close) ? close : null;
  }
  return out;
}

// 平均真实波幅 ATR：首值取前 period 个 TR 的 SMA，之后 Wilder 平滑
export function atr(bars, period = 14) {
  const tr = trueRange(bars);
  const n = tr.length;
  const out = nulls(n);
  const p = toPeriod(period);
  if (p === 0) return out;
  let warmSum = 0;
  let warmCount = 0;
  let avg = null;
  for (let i = 0; i < n; i += 1) {
    const cur = tr[i];
    if (!isNum(cur)) {
      // 缺口：重新预热
      warmSum = 0;
      warmCount = 0;
      avg = null;
      continue;
    }
    if (avg === null) {
      warmSum += cur;
      warmCount += 1;
      if (warmCount < p) continue;
      avg = warmSum / p;
    } else {
      avg = (avg * (p - 1) + cur) / p;
    }
    out[i] = finiteOrNull(avg);
  }
  return out;
}

// 布林带：中轨为 SMA，上下轨为中轨±k*样本标准差，width 为带宽相对中轨的比值
export function boll(values, period = 20, k = 2) {
  const n = lenOf(values);
  const out = { mid: nulls(n), upper: nulls(n), lower: nulls(n), width: nulls(n) };
  const p = toPeriod(period);
  const kk = isNum(k) ? k : 2;
  if (p === 0 || p > n) return out;
  const midLine = sma(values, p);
  const sdLine = stdev(values, p);
  for (let i = 0; i < n; i += 1) {
    const mid = midLine[i];
    const sd = sdLine[i];
    if (!isNum(mid) || !isNum(sd)) continue;
    const upper = mid + kk * sd;
    const lower = mid - kk * sd;
    out.mid[i] = mid;
    out.upper[i] = finiteOrNull(upper);
    out.lower[i] = finiteOrNull(lower);
    // 中轨为 0 时无法归一化，带宽输出 null
    out.width[i] = mid === 0 ? null : finiteOrNull((upper - lower) / mid);
  }
  return out;
}

// 变动率 ROC：(v - v[-period]) / v[-period]；基数为 0 时输出 null
export function roc(values, period) {
  const n = lenOf(values);
  const out = nulls(n);
  const p = toPeriod(period);
  if (p === 0 || p >= n) return out;
  for (let i = p; i < n; i += 1) {
    const base = values[i - p];
    const cur = values[i];
    if (!isNum(base) || !isNum(cur) || base === 0) continue;
    out[i] = finiteOrNull((cur - base) / base);
  }
  return out;
}

// 样本标准差：方差分母为 n-1；period 为 1 时无定义，全部输出 null
export function stdev(values, period) {
  const n = lenOf(values);
  const out = nulls(n);
  const p = toPeriod(period);
  if (p < 2 || p > n) return out;
  let sum = 0;
  let sumSq = 0;
  let invalid = 0;
  for (let i = 0; i < n; i += 1) {
    const cur = values[i];
    if (isNum(cur)) {
      sum += cur;
      sumSq += cur * cur;
    } else {
      invalid += 1;
    }
    if (i >= p) {
      const old = values[i - p];
      if (isNum(old)) {
        sum -= old;
        sumSq -= old * old;
      } else {
        invalid -= 1;
      }
    }
    if (i >= p - 1 && invalid === 0) {
      const mean = sum / p;
      // 方差 = (Σx² - (Σx)²/n) / (n-1)，负零误差按 0 处理
      const variance = (sumSq - p * mean * mean) / (p - 1);
      out[i] = finiteOrNull(variance > 0 ? Math.sqrt(variance) : 0);
    }
  }
  return out;
}

// Z 分数：(v - 窗口均值) / 窗口样本标准差；标准差为 0 时输出 null
export function zscore(values, period) {
  const n = lenOf(values);
  const out = nulls(n);
  const p = toPeriod(period);
  if (p < 2 || p > n) return out;
  const mid = sma(values, p);
  const sd = stdev(values, p);
  for (let i = 0; i < n; i += 1) {
    const mean = mid[i];
    const sigma = sd[i];
    if (!isNum(mean) || !isNum(sigma) || sigma === 0) continue;
    out[i] = finiteOrNull((values[i] - mean) / sigma);
  }
  return out;
}

// 滚动最高值：窗口内全部为有效值才输出
export function highest(values, period) {
  const n = lenOf(values);
  const out = nulls(n);
  const p = toPeriod(period);
  if (p === 0 || p > n) return out;
  for (let i = p - 1; i < n; i += 1) {
    let best = null;
    let ok = true;
    for (let j = i - p + 1; j <= i; j += 1) {
      const cur = values[j];
      if (!isNum(cur)) {
        ok = false;
        break;
      }
      if (best === null || cur > best) best = cur;
    }
    if (ok) out[i] = best;
  }
  return out;
}

// 滚动最低值：窗口内全部为有效值才输出
export function lowest(values, period) {
  const n = lenOf(values);
  const out = nulls(n);
  const p = toPeriod(period);
  if (p === 0 || p > n) return out;
  for (let i = p - 1; i < n; i += 1) {
    let best = null;
    let ok = true;
    for (let j = i - p + 1; j <= i; j += 1) {
      const cur = values[j];
      if (!isNum(cur)) {
        ok = false;
        break;
      }
      if (best === null || cur < best) best = cur;
    }
    if (ok) out[i] = best;
  }
  return out;
}

// 上穿：前一位置严格低于、当前位置严格高于；相等不算穿越，首位置恒为 false
export function crossOver(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  const n = Math.min(left.length, right.length);
  const out = new Array(n).fill(false);
  for (let i = 1; i < n; i += 1) {
    const a0 = left[i - 1];
    const b0 = right[i - 1];
    const a1 = left[i];
    const b1 = right[i];
    if (!isNum(a0) || !isNum(b0) || !isNum(a1) || !isNum(b1)) continue;
    out[i] = a0 < b0 && a1 > b1;
  }
  return out;
}

// 下穿：前一位置严格高于、当前位置严格低于；相等不算穿越，首位置恒为 false
export function crossUnder(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  const n = Math.min(left.length, right.length);
  const out = new Array(n).fill(false);
  for (let i = 1; i < n; i += 1) {
    const a0 = left[i - 1];
    const b0 = right[i - 1];
    const a1 = left[i];
    const b1 = right[i];
    if (!isNum(a0) || !isNum(b0) || !isNum(a1) || !isNum(b1)) continue;
    out[i] = a0 > b0 && a1 < b1;
  }
  return out;
}

// 从 bars 中提取某一列；bars 直接是数字数组时视为收盘价
function pickSeries(bars, field) {
  const n = bars.length;
  const out = nulls(n);
  for (let i = 0; i < n; i += 1) {
    const bar = bars[i];
    if (isNum(bar)) {
      if (field === "close") out[i] = bar;
    } else if (bar && typeof bar === "object" && isNum(bar[field])) {
      out[i] = bar[field];
    }
  }
  return out;
}

// 批量指标：specs 形如 { ma5: { type: "sma", period: 5 } }，返回“键 → 与 bars 等长的数组”。
// 多值指标按 name.字段 展开：boll → mid/upper/lower/width，macd → dif/dea/hist。
// type 支持 sma、ema、rsi、roc、stdev、zscore、highest、lowest、boll、macd、atr、tr；
// spec.source 可指定价格列（默认 close）；未知 type 输出全 null 数组，不抛异常。
export function addIndicators(bars, specs) {
  const list = Array.isArray(bars) ? bars : [];
  const n = list.length;
  const out = {};
  if (!specs || typeof specs !== "object") return out;
  for (const [name, rawSpec] of Object.entries(specs)) {
    const spec = rawSpec && typeof rawSpec === "object" ? rawSpec : {};
    const type = typeof spec.type === "string" ? spec.type.toLowerCase() : "";
    const source = pickSeries(list, typeof spec.source === "string" ? spec.source : "close");
    switch (type) {
      case "sma":
        out[name] = sma(source, spec.period);
        break;
      case "ema":
        out[name] = ema(source, spec.period);
        break;
      case "rsi":
        out[name] = rsi(source, spec.period);
        break;
      case "roc":
        out[name] = roc(source, spec.period);
        break;
      case "stdev":
        out[name] = stdev(source, spec.period);
        break;
      case "zscore":
        out[name] = zscore(source, spec.period);
        break;
      case "highest":
        out[name] = highest(source, spec.period);
        break;
      case "lowest":
        out[name] = lowest(source, spec.period);
        break;
      case "boll": {
        const band = boll(source, spec.period, spec.k);
        out[`${name}.mid`] = band.mid;
        out[`${name}.upper`] = band.upper;
        out[`${name}.lower`] = band.lower;
        out[`${name}.width`] = band.width;
        break;
      }
      case "macd": {
        const line = macd(source, spec.fast, spec.slow, spec.signal);
        out[`${name}.dif`] = line.dif;
        out[`${name}.dea`] = line.dea;
        out[`${name}.hist`] = line.hist;
        break;
      }
      case "atr":
        out[name] = atr(list, spec.period);
        break;
      case "tr":
      case "truerange":
        out[name] = trueRange(list);
        break;
      default:
        out[name] = nulls(n);
    }
  }
  return out;
}
