// 哈基金 · 技术指标（纯函数；零第三方依赖、不联网、不抛异常）
//
// 契约：docs/contracts.md §7 —— `computeIndicators(points, opts) -> Indicators`。
// 口径（UI / 评分 / 测试都以这里为准）：
//  1. 技术面与风险指标一律用复权净值 `adjNav`（契约 §0：收益率按分红再投口径）；
//     points 里缺 `adjNav` 时回退 `nav`（净值本身），两者都没有的点被丢弃。
//  2. 收益率一律小数：0.123 = 12.3%。
//  3. 回撤统一为「正向幅度」：0.124 = 回撤 12.4%，0 = 当前创新高；不用负数。
//  4. MA 斜率 = 最近至多 10 个 MA 点对时间做最小二乘回归，斜率 / 最后一个 MA，
//     单位「每交易日相对变化」（0.001 = MA 每天涨 0.1%）。
//  5. 年化按 252 个交易日；无风险利率默认 0.015（契约 §7 sharpe 默认值）。
//  6. 数据不足的字段返回 null，绝不抛异常；`bars` 就是有效数据天数。
//  7. 百分位/波动/夏普用总体标准差（除以 n），与常见基金指标体系一致。

const TRADING_DAYS = 252;
const DEFAULT_RISK_FREE = 0.015;
const SERIES_LIMIT = 250;
const DD_WINDOW = 60;
const MA_SLOPE_LOOKBACK = 10;

function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function round(v, digits = 6) {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function dateOk(d) {
  return typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
}

/**
 * 清洗入参：只保留日期合法、且 nav/adjNav 至少有一个为正有限数的点；
 * 按日期升序排序，同日期保留最后一个。返回 {date, nav, adjNav} 数组。
 */
function sanitizePoints(points) {
  const cleaned = [];
  if (!Array.isArray(points)) return cleaned;
  for (const p of points) {
    if (!p || typeof p !== 'object') continue;
    const date = String(p.date ?? '');
    if (!dateOk(date)) continue;
    const nav = toNum(p.nav);
    const adjIn = toNum(p.adjNav);
    const navOk = nav !== null && nav > 0 ? nav : null;
    const adjOk = adjIn !== null && adjIn > 0 ? adjIn : null;
    if (navOk === null && adjOk === null) continue;
    cleaned.push({
      date,
      nav: navOk,
      adjNav: adjOk,
      equityReturn: toNum(p.equityReturn ?? p.return),
    });
  }
  cleaned.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  // 同日期去重，保留最后一个
  const dedup = [];
  for (const p of cleaned) {
    if (dedup.length && dedup[dedup.length - 1].date === p.date) dedup[dedup.length - 1] = p;
    else dedup.push(p);
  }
  // 全部点都有复权净值：直接使用
  if (dedup.every((p) => p.adjNav !== null)) {
    return dedup.map((p) => ({ date: p.date, nav: p.nav ?? p.adjNav, adjNav: p.adjNav }));
  }
  // 部分点缺 adjNav：优先用日收益 equityReturn 复利还原（数据源 fetchNav 常见形态），
  // 没有日收益的点用单位净值涨跌幅近似，避免分红再投资被忽略导致收益率失真。
  if (dedup.some((p) => p.equityReturn !== null)) {
    const out = [];
    let prevAdj = null;
    let prevNav = null;
    for (const p of dedup) {
      let adj;
      if (prevAdj === null) adj = p.adjNav ?? p.nav ?? 1;
      else if (p.adjNav !== null) adj = p.adjNav;
      else if (p.equityReturn !== null) adj = prevAdj * (1 + p.equityReturn);
      else if (p.nav !== null && prevNav !== null && prevNav > 0) adj = prevAdj * (p.nav / prevNav);
      else adj = prevAdj;
      out.push({ date: p.date, nav: p.nav ?? adj, adjNav: adj });
      prevAdj = adj;
      if (p.nav !== null) prevNav = p.nav;
    }
    return out;
  }
  return dedup.map((p) => ({ date: p.date, nav: p.nav ?? p.adjNav, adjNav: p.adjNav ?? p.nav }));
}

/** 计算全序列的回撤序列（正向幅度，0 = 新高）。 */
function drawdownSeriesOf(values) {
  const out = new Array(values.length);
  let peak = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v > peak) peak = v;
    out[i] = peak > 0 ? (peak - v) / peak : 0;
  }
  return out;
}

/** 近 10 个 MA 点的日均相对斜率：slope / lastMA。 */
function maSlope(values) {
  if (!Array.isArray(values)) return null;
  const tail = [];
  for (let i = values.length - 1; i >= 0 && tail.length < MA_SLOPE_LOOKBACK; i--) {
    const v = toNum(values[i]);
    if (v === null) break;
    tail.push(v);
  }
  if (tail.length < 2) return null;
  tail.reverse();
  const n = tail.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += tail[i];
    sumXY += i * tail[i];
    sumXX += i * i;
  }
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) return null;
  const slope = (n * sumXY - sumX * sumY) / denom;
  const last = tail[n - 1];
  if (!(last > 0)) return null;
  return round(slope / last, 8);
}

/** 窗口内最大回撤（正向幅度）。 */
function windowMaxDD(values) {
  let peak = values[0];
  let max = 0;
  for (const v of values) {
    if (v > peak) peak = v;
    if (peak > 0) {
      const dd = (peak - v) / peak;
      if (dd > max) max = dd;
    }
  }
  return max;
}

/** 简单移动平均；含 null 的窗口返回 null，返回数组与入参等长。 */
export function movingAverage(values, n) {
  const arr = Array.isArray(values) ? values : [];
  const size = Math.floor(toNum(n) ?? 0);
  const out = new Array(arr.length).fill(null);
  if (size <= 0) return out;
  for (let i = size - 1; i < arr.length; i++) {
    let sum = 0;
    let ok = true;
    for (let j = i - size + 1; j <= i; j++) {
      const v = toNum(arr[j]);
      if (v === null) {
        ok = false;
        break;
      }
      sum += v;
    }
    if (ok) out[i] = sum / size;
  }
  return out;
}

/** EMA（种子用前 period 个值的 SMA；数据不足返回全 null）。 */
function emaSeries(values, period) {
  const arr = Array.isArray(values) ? values : [];
  const out = new Array(arr.length).fill(null);
  const p = Math.max(1, Math.floor(toNum(period) ?? 1));
  if (arr.length < p) return out;
  let seed = 0;
  for (let i = 0; i < p; i++) {
    const v = toNum(arr[i]);
    if (v === null) return out;
    seed += v;
  }
  let prev = seed / p;
  out[p - 1] = prev;
  const k = 2 / (p + 1);
  for (let i = p; i < arr.length; i++) {
    const v = toNum(arr[i]);
    if (v === null) {
      out[i] = prev;
      continue;
    }
    prev = prev + (v - prev) * k;
    out[i] = prev;
  }
  return out;
}

/**
 * MACD(12,26,9)。返回 {dif, dea, hist, state, series:{dif,dea,hist}}，
 * dif/dea/hist 为最后一个有效值；数据不足（无法算出 DEA）返回 null。
 * hist = DIF - DEA（西方定义，不乘 2）。
 * state: crossUp/crossDown 看最后一根是否上/下穿，否则 bull/bear。
 */
export function macd(values, fast = 12, slow = 26, signal = 9) {
  const arr = Array.isArray(values) ? values : [];
  const f = Math.max(2, Math.floor(toNum(fast) ?? 12));
  const s = Math.max(f + 1, Math.floor(toNum(slow) ?? 26));
  const g = Math.max(2, Math.floor(toNum(signal) ?? 9));
  if (arr.length < s + g - 1) return null;

  const emaFast = emaSeries(arr, f);
  const emaSlow = emaSeries(arr, s);
  const difArr = arr.map((_, i) =>
    emaFast[i] !== null && emaSlow[i] !== null ? emaFast[i] - emaSlow[i] : null,
  );
  const firstDif = difArr.findIndex((v) => v !== null);
  if (firstDif < 0) return null;
  const difTail = difArr.slice(firstDif);
  const deaTail = emaSeries(difTail, g);
  const deaArr = new Array(arr.length).fill(null);
  for (let i = 0; i < deaTail.length; i++) deaArr[firstDif + i] = deaTail[i];
  const histArr = arr.map((_, i) =>
    difArr[i] !== null && deaArr[i] !== null ? difArr[i] - deaArr[i] : null,
  );

  const last = arr.length - 1;
  const d = difArr[last];
  const e = deaArr[last];
  if (d === null || e === null) return null;

  let state = d > e ? 'bull' : 'bear';
  const pd = last > 0 ? difArr[last - 1] : null;
  const pe = last > 0 ? deaArr[last - 1] : null;
  if (pd !== null && pe !== null) {
    if (pd <= pe && d > e) state = 'crossUp';
    else if (pd >= pe && d < e) state = 'crossDown';
  }
  return {
    dif: round(d, 6),
    dea: round(e, 6),
    hist: round(d - e, 6),
    state,
    series: { dif: difArr, dea: deaArr, hist: histArr },
  };
}

/**
 * Wilder RSI。数据不足返回 null。
 * 单边上涨 → 100；单边下跌 → 0；完全走平（无涨无跌）→ 50。
 */
export function rsi(values, n = 14) {
  const arr = (Array.isArray(values) ? values : []).map(toNum);
  const period = Math.max(2, Math.floor(toNum(n) ?? 14));
  if (arr.length < period + 1) return null;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    if (arr[i] === null || arr[i - 1] === null) return null;
    const delta = arr[i] - arr[i - 1];
    if (delta > 0) avgGain += delta;
    else avgLoss -= delta;
  }
  avgGain /= period;
  avgLoss /= period;
  for (let i = period + 1; i < arr.length; i++) {
    if (arr[i] === null || arr[i - 1] === null) continue;
    const delta = arr[i] - arr[i - 1];
    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return round(100 - 100 / (1 + rs), 4);
}

/**
 * 最大回撤（正向幅度）与当前回撤。
 * `from` 为起始下标（含），索引均相对入参数组。数据不足 2 点返回全 null。
 */
export function maxDrawdown(values, from = 0) {
  const arr = Array.isArray(values) ? values : [];
  const start = Math.max(0, Math.min(arr.length - 1, Math.floor(toNum(from) ?? 0)));
  const empty = { max: null, peakIdx: null, troughIdx: null, current: null };
  if (arr.length - start < 2) return empty;
  let peak = null;
  let peakIdx = start;
  let max = 0;
  let troughIdx = start;
  for (let i = start; i < arr.length; i++) {
    const v = toNum(arr[i]);
    if (v === null) continue;
    if (peak === null || v > peak) {
      peak = v;
      peakIdx = i;
    }
    if (peak !== null && peak > 0) {
      const dd = (peak - v) / peak;
      if (dd > max) {
        max = dd;
        troughIdx = i;
      }
    }
  }
  if (peak === null) return empty;
  const lastVal = toNum(arr[arr.length - 1]);
  const current = lastVal === null || !(peak > 0) ? null : (peak - lastVal) / peak;
  return {
    max: round(max, 6),
    peakIdx,
    troughIdx,
    current: round(current, 6),
  };
}

/** 年化波动率：日收益总体标准差 × sqrt(periods)。不足 2 个有效收益返回 null。 */
export function annualizedVol(dailyReturns, periods = TRADING_DAYS) {
  const rets = (Array.isArray(dailyReturns) ? dailyReturns : []).map(toNum).filter((v) => v !== null);
  if (rets.length < 2) return null;
  const mean = rets.reduce((s, v) => s + v, 0) / rets.length;
  const variance = rets.reduce((s, v) => s + (v - mean) ** 2, 0) / rets.length;
  const p = toNum(periods) ?? TRADING_DAYS;
  return round(Math.sqrt(variance) * Math.sqrt(p), 6);
}

/**
 * 年化夏普：(日均收益 × periods − riskFree) / (日标准差 × sqrt(periods))。
 * 不足 2 个有效收益或波动为 0 返回 null。
 */
export function sharpe(dailyReturns, riskFree = DEFAULT_RISK_FREE, periods = TRADING_DAYS) {
  const rets = (Array.isArray(dailyReturns) ? dailyReturns : []).map(toNum).filter((v) => v !== null);
  if (rets.length < 2) return null;
  const mean = rets.reduce((s, v) => s + v, 0) / rets.length;
  const variance = rets.reduce((s, v) => s + (v - mean) ** 2, 0) / rets.length;
  const sd = Math.sqrt(variance);
  // 波动为 0 或数值噪声（如恒定收益率）时夏普无意义 → null
  if (!(sd > 1e-12)) return null;
  const p = toNum(periods) ?? TRADING_DAYS;
  const rf = toNum(riskFree) ?? DEFAULT_RISK_FREE;
  return round((mean * p - rf) / (sd * Math.sqrt(p)), 4);
}

/** 区间收益率：values 末值相对往前 bars 个值的收益率；不足返回 null。 */
export function returnsOver(values, bars) {
  const arr = Array.isArray(values) ? values : [];
  const span = Math.floor(toNum(bars) ?? 0);
  if (span <= 0 || arr.length < span + 1) return null;
  const end = toNum(arr[arr.length - 1]);
  const start = toNum(arr[arr.length - 1 - span]);
  if (end === null || start === null || !(start > 0)) return null;
  return round(end / start - 1, 6);
}

/** 计算夏普/卡玛等风险指标用到的日收益序列。 */
function dailyReturnsOf(values) {
  const out = [];
  for (let i = 1; i < values.length; i++) {
    const a = values[i - 1];
    const b = values[i];
    if (a > 0 && b > 0) out.push(b / a - 1);
  }
  return out;
}

/**
 * 契约 §7 主函数。points = [{date, nav, adjNav?}] 升序；
 * opts = {riskFree?=0.015, seriesLimit?=250}。
 */
export function computeIndicators(points, opts = {}) {
  const p = sanitizePoints(points);
  const bars = p.length;
  const adj = p.map((x) => x.adjNav);
  const nav = p.map((x) => x.nav);
  const dates = p.map((x) => x.date);
  const riskFree = toNum(opts?.riskFree) ?? DEFAULT_RISK_FREE;
  const seriesLimit = Math.max(0, Math.floor(toNum(opts?.seriesLimit) ?? SERIES_LIMIT));

  const result = {
    asOf: bars ? dates[bars - 1] : null,
    bars,
    lastNav: bars ? nav[bars - 1] : null,
    adjLast: bars ? adj[bars - 1] : null,
    returns: {
      r20: returnsOver(adj, 20),
      r40: returnsOver(adj, 40),
      r60: returnsOver(adj, 60),
      r120: returnsOver(adj, 120),
      r250: returnsOver(adj, 250),
    },
    ma: {
      ma20: null,
      ma60: null,
      ma20Slope: null,
      ma60Slope: null,
      aboveMa20: null,
      aboveMa60: null,
    },
    macd: { dif: null, dea: null, hist: null, state: null },
    rsi14: rsi(adj, 14),
    drawdown: { max60: null, current60: null, daysSinceHigh: null },
    risk: { vol: null, downsideVol: null, sharpe: null, calmar: null, maxDrawdownY3: null },
    series: { dates: [], nav: [], adjNav: [], drawdownSeries: [] },
  };

  // --- MA20 / MA60 ---
  const ma20Series = movingAverage(adj, 20);
  const ma60Series = movingAverage(adj, 60);
  const ma20 = bars >= 20 ? ma20Series[bars - 1] : null;
  const ma60 = bars >= 60 ? ma60Series[bars - 1] : null;
  result.ma.ma20 = round(ma20, 6);
  result.ma.ma60 = round(ma60, 6);
  result.ma.ma20Slope = bars >= 20 ? maSlope(ma20Series) : null;
  result.ma.ma60Slope = bars >= 60 ? maSlope(ma60Series) : null;
  if (ma20 !== null && result.adjLast !== null) result.ma.aboveMa20 = result.adjLast > ma20;
  if (ma60 !== null && result.adjLast !== null) result.ma.aboveMa60 = result.adjLast > ma60;

  // --- MACD(12,26,9) ---
  const macdFull = macd(adj, 12, 26, 9);
  result.macd = macdFull
    ? { dif: macdFull.dif, dea: macdFull.dea, hist: macdFull.hist, state: macdFull.state }
    : { dif: null, dea: null, hist: null, state: null };

  // --- 近 60 日回撤 / 距高点天数 ---
  if (bars >= DD_WINDOW) {
    const win = adj.slice(-DD_WINDOW);
    const winMax = Math.max(...win);
    const lastIdx = win.lastIndexOf(winMax);
    result.drawdown.max60 = round(windowMaxDD(win), 6);
    result.drawdown.current60 = winMax > 0 ? round((winMax - adj[bars - 1]) / winMax, 6) : 0;
    result.drawdown.daysSinceHigh = win.length - 1 - lastIdx;
  }

  // --- 风险指标 ---
  const rets = dailyReturnsOf(adj);
  if (rets.length >= 20) {
    const win = rets.slice(-Math.min(DD_WINDOW, rets.length));
    result.risk.vol = annualizedVol(win, TRADING_DAYS);
    const downside = win.map((r) => Math.min(0, r));
    const downsideVar = downside.reduce((s, v) => s + v * v, 0) / downside.length;
    result.risk.downsideVol = round(Math.sqrt(downsideVar) * Math.sqrt(TRADING_DAYS), 6);
    result.risk.sharpe = sharpe(win, riskFree, TRADING_DAYS);
  }
  if (bars >= DD_WINDOW) {
    const y3Window = adj.slice(-750); // 约 3 年交易日
    result.risk.maxDrawdownY3 = round(maxDrawdown(y3Window, 0).max, 6);
  }
  if (bars >= 251) {
    const win = adj.slice(-(TRADING_DAYS + 1)); // 250 个区间
    const first = win[0];
    const last = win[win.length - 1];
    const mdd = windowMaxDD(win);
    if (first > 0 && last > 0 && mdd > 0) {
      const annualized = (last / first) ** (TRADING_DAYS / (win.length - 1)) - 1;
      result.risk.calmar = round(annualized / mdd, 4);
    }
  }

  // --- 供 UI 画图的截断序列（近 seriesLimit 点） ---
  const ddSeries = drawdownSeriesOf(adj).map((v) => round(v, 6));
  const start = seriesLimit > 0 ? Math.max(0, bars - seriesLimit) : bars;
  result.series = {
    dates: dates.slice(start),
    nav: nav.slice(start),
    adjNav: adj.slice(start),
    drawdownSeries: ddSeries.slice(start),
  };

  return result;
}

export default { computeIndicators };
