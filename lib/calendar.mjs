// 哈基金 · 交易日历
// 用沪深300指数的日 K 日期推导交易日，避免维护节假日表。
// 缓存 cache/calendar.json；接口失败降级为「周一~周五」。

import { readCache, writeCache } from './store.mjs';
import { fetchJson } from './http.mjs';
import { CACHE_TTL } from './constants.mjs';

const SECID = '1.000300';

export function today() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

export function nowShanghai() {
  return new Date(Date.now() + 8 * 3600e3);
}

/** 上海时区当前时间 { date:'YYYY-MM-DD', hh, mm, minutes } */
export function shanghaiClock(ts = Date.now()) {
  const d = new Date(ts + 8 * 3600e3);
  return {
    date: d.toISOString().slice(0, 10),
    hh: d.getUTCHours(),
    mm: d.getUTCMinutes(),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
    weekday: d.getUTCDay(), // 0=周日
  };
}

function stamp(date) {
  return date.replace(/-/g, '');
}

function* weekdaysBetween(beg, end) {
  const d = new Date(`${beg}T00:00:00Z`);
  const endDate = new Date(`${end}T00:00:00Z`);
  while (d <= endDate) {
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) yield d.toISOString().slice(0, 10);
    d.setUTCDate(d.getUTCDate() + 1);
  }
}

function fallbackDates() {
  const end = today();
  const start = new Date(`${end}T00:00:00Z`);
  start.setUTCFullYear(start.getUTCFullYear() - 3);
  return [...weekdaysBetween(start.toISOString().slice(0, 10), end)];
}

export function isWeekend(date) {
  const w = new Date(`${date}T00:00:00Z`).getUTCDay();
  return w === 0 || w === 6;
}

/**
 * 返回升序交易日数组（最多近 ~5 年）。
 * @param {{forceRefresh?: boolean, days?: number}} opts
 */
export async function getTradeDates({ forceRefresh = false, days = 1200 } = {}) {
  const cached = await readCache('calendar.json', forceRefresh ? 0 : CACHE_TTL.calendar);
  if (!forceRefresh && cached.hit && Array.isArray(cached.value?.dates) && cached.value.dates.length) {
    return cached.value.dates;
  }

  try {
    const end = today();
    const endDate = new Date(`${end}T00:00:00Z`);
    const begDate = new Date(endDate);
    begDate.setUTCFullYear(begDate.getUTCFullYear() - 2);
    const url =
      `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${SECID}` +
      `&klt=101&fqt=1&lmt=${days}` +
      `&fields1=f1,f2,f3&fields2=f51,f52,f53` +
      `&beg=${stamp(begDate.toISOString().slice(0, 10))}&end=${stamp(end)}`;
    const json = await fetchJson(url, { referer: 'https://quote.eastmoney.com/' });
    const klines = json?.data?.klines;
    if (!Array.isArray(klines) || !klines.length) throw new Error('K 线数据为空');
    const dates = klines
      .map((row) => String(row).split(',')[0])
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort();
    if (!dates.length) throw new Error('交易日解析为空');
    await writeCache('calendar.json', { dates, source: 'hs300-kline' }, dates[dates.length - 1]);
    return dates;
  } catch (err) {
    if (Array.isArray(cached.value?.dates) && cached.value.dates.length) {
      return cached.value.dates;
    }
    const dates = fallbackDates();
    await writeCache('calendar.json', { dates, source: 'weekday-fallback', error: err.message }, today());
    return dates;
  }
}

export async function isTradingDay(date = today()) {
  if (isWeekend(date)) return false;
  const dates = await getTradeDates();
  const first = dates[0];
  const last = dates[dates.length - 1];
  // 日历缓存只覆盖到「今天」：未来日期无法从 K 线确认调休，按工作日近似（节假日兜底，
  // 避免把未来周一误判为休市后一路顺延到远端日期）。过去早于缓存起点的日期同理。
  if (!first || date > last || date < first) return true;
  return dates.includes(date);
}

export async function lastTradingDay(date = today()) {
  const dates = await getTradeDates();
  const idx = dates.lastIndexOf(date);
  if (idx >= 0) return date;
  for (let i = dates.length - 1; i >= 0; i--) {
    if (dates[i] <= date) return dates[i];
  }
  return dates[0] || date;
}

/** 含 date 往前 n 个交易日（升序）。 */
export async function prevTradingDays(date, n) {
  const dates = await getTradeDates();
  const end = dates.lastIndexOf(date);
  const tail = end >= 0 ? dates.slice(0, end + 1) : dates.filter((d) => d <= date);
  return tail.slice(-n);
}

/** 下一个交易日（严格大于 date）。 */
export async function nextTradingDay(date = today()) {
  const dates = await getTradeDates();
  for (const d of dates) {
    if (d > date) return d;
  }
  // 超出日历范围：向后找最近工作日
  const d = new Date(`${date}T00:00:00Z`);
  for (let i = 0; i < 14; i++) {
    d.setUTCDate(d.getUTCDate() + 1);
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) return d.toISOString().slice(0, 10);
  }
  return date;
}

/** 从 date 起的未来 n 个交易日。 */
export async function nextTradingDays(date, n) {
  const out = [];
  let cursor = date;
  while (out.length < n) {
    const next = await nextTradingDay(cursor);
    if (next === cursor) break;
    out.push(next);
    cursor = next;
  }
  return out;
}
