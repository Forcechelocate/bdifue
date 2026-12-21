/**
 * 数据源：基金净值（nav.mjs）
 *
 * 主源：https://fund.eastmoney.com/pingzhongdata/{code}.js
 *   - Data_netWorthTrend: [{x: 毫秒时间戳(北京时间当日0点), y: 单位净值, equityReturn: 日增长率%, unitMoney}]
 *   - Data_ACWorthTrend: [[毫秒时间戳, 累计净值], ...]
 * 备源（当日净值）：https://api.fund.eastmoney.com/f10/lsjz?fundCode={code}&pageIndex=1&pageSize=20
 *   - 主源通常比 f10 慢一天（当天 20:00 后 f10 才有当日净值），所以 fetchNav 会合并 f10 的当日行。
 *
 * 契约（docs/contracts.md §6）：
 *   fetchNav(code, { force }) -> { code, points:[{date,nav,accNav,equityReturn,adjNav}], fetchedAt, asOf, stale, source }
 *   - nav    = 单位净值（pingzhongdata.y，真实申赎价，遇分红/拆分跳变）
 *   - accNav = 累计净值（Data_ACWorthTrend[][1]）
 *   - adjNav = 用 equityReturn 复利累乘出的复权净值（分红再投口径，引擎指标一律用它）
 * 通用约定：日期 YYYY-MM-DD；百分比一律小数（0.95% -> 0.0095）。
 *
 * 本文件同时提供各 sources 模块共用的取数/缓存/格式化助手（ttlFor / cachedJson / toNum /
 * parsePercent / fmtDay / todayCN），避免新增 shared.mjs 超出 task-5 的文件清单。
 */
import { extractVar, fetchJson, fetchText, HttpError } from '../http.mjs';
import { readCache, writeCache } from '../store.mjs';
import { CACHE_TTL } from '../constants.mjs';
import { loadConfig } from '../config.mjs';

export const SOURCE = 'eastmoney';

const PINGZHONG_URL = (code) => `https://fund.eastmoney.com/pingzhongdata/${code}.js`;
const PINGZHONG_REFERER = 'https://fund.eastmoney.com/';
const F10_LSJZ_URL = (code, pageSize = 20) =>
  `https://api.fund.eastmoney.com/f10/lsjz?fundCode=${code}&pageIndex=1&pageSize=${pageSize}`;
const F10_REFERER = 'https://fundf10.eastmoney.com/';

/** f10 当日净值缓存时长：当日净值一天只变一次，30 分钟内复用足够 */
const LATEST_NAV_TTL_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

/** 宽松数字解析："1.5" / 1.5 / "0.95%" -> 数字；"--"、""、null -> null */
export function toNum(v) {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).trim().replace(/,/g, '');
  if (!s || s === '--' || s === '-' || s === '—') return null;
  const n = Number(s.replace(/%$/, ''));
  return Number.isFinite(n) ? n : null;
}

/** 东方财富的百分比字段 -> 小数。'1.50%' -> 0.015；0.95 -> 0.0095；空 -> null */
export function parsePercent(v) {
  const n = toNum(v);
  return n == null ? null : n / 100;
}

/** 毫秒时间戳 -> 北京时间的 YYYY-MM-DD（净值时间戳是北京时间当日 0 点，必须 +8h） */
export function fmtDay(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return null;
  const d = new Date(n + 8 * 3600 * 1000);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

/** 北京时间的今天 YYYY-MM-DD */
export function todayCN(now = Date.now()) {
  return fmtDay(now);
}

/** 常规日期字符串 -> YYYY-MM-DD（"2026-09-01 00:00:00" / "20261103" 都吃） */
export function normalizeDate(v) {
  if (v == null) return null;
  const s = String(v).trim();
  const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(s);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/**
 * TTL 解析：优先 config.data 里的分钟数（navCacheMinutes / rankCacheMinutes /
 * macroCacheMinutes），否则回退 constants.CACHE_TTL。
 */
const CONFIG_TTL_KEYS = { nav: 'navCacheMinutes', rank: 'rankCacheMinutes', macro: 'macroCacheMinutes' };

export async function ttlFor(name) {
  const fallback = CACHE_TTL[name] ?? CACHE_TTL.nav;
  const key = CONFIG_TTL_KEYS[name];
  if (!key) return fallback;
  try {
    const cfg = await loadConfig();
    const minutes = cfg?.data?.[key];
    if (Number.isFinite(minutes) && minutes > 0) return minutes * 60 * 1000;
  } catch {
    /* 配置读取失败不阻塞取数 */
  }
  return fallback;
}

/**
 * 带缓存的 JSON 取数助手：命中直接返回，失败回退旧缓存（stale:true + error）。
 * 缓存落盘到 cache/<cacheRel>；payload 即 JSON 原文（调用方自行裁剪/映射）。
 */
export async function cachedJson({ cacheRel, maxAgeMs, url, opts = {}, asOfOf = () => null }) {
  const cached = await readCache(cacheRel, maxAgeMs);
  if (cached.hit) {
    return { value: cached.value, asOf: cached.asOf ?? null, fetchedAt: cached.fetchedAt ?? null, stale: false };
  }
  try {
    const json = await fetchJson(url, opts);
    const asOf = asOfOf(json);
    await writeCache(cacheRel, json, asOf);
    return { value: json, asOf, fetchedAt: Date.now(), stale: false };
  } catch (err) {
    if (cached.value != null) {
      return {
        value: cached.value,
        asOf: cached.asOf ?? null,
        fetchedAt: cached.fetchedAt ?? null,
        stale: true,
        error: err.message,
      };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

/**
 * 给净值点补 adjNav（用 equityReturn 复利累乘，起点 = 1）。
 * points 必须按日期升序。equityReturn 缺失时当日按 0 处理（只影响这一天）。
 */
export function attachAdjNav(points) {
  let adj = 1;
  return points.map((p, i) => {
    if (i === 0) adj = 1;
    else adj *= 1 + (Number.isFinite(p.equityReturn) ? p.equityReturn : 0);
    return { ...p, adjNav: Number(adj.toFixed(8)) };
  });
}

/** 解析 pingzhongdata JS（纯函数，便于离线测试） */
export function parsePingzhongJs(text, fallbackCode = '') {
  const trend = extractVar(text, 'Data_netWorthTrend');
  if (!Array.isArray(trend) || trend.length === 0) {
    throw new HttpError('pingzhongdata 解析失败：缺少 Data_netWorthTrend');
  }
  const accRaw = extractVar(text, 'Data_ACWorthTrend');
  const accMap = new Map();
  if (Array.isArray(accRaw)) {
    for (const pair of accRaw) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const ts = Number(pair[0]);
      const v = toNum(pair[1]);
      if (Number.isFinite(ts) && v != null) accMap.set(ts, v);
    }
  }

  const points = [];
  for (const item of trend) {
    const ts = Number(item?.x);
    const date = fmtDay(ts);
    const nav = toNum(item?.y);
    if (!date || nav == null) continue;
    const rawReturn = toNum(item?.equityReturn);
    points.push({
      date,
      nav,
      accNav: accMap.has(ts) ? accMap.get(ts) : null,
      equityReturn: rawReturn == null ? null : rawReturn / 100,
      adjNav: null, // 由 attachAdjNav 统一计算
    });
  }
  points.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const name = String(extractVar(text, 'fS_name') ?? '').trim();
  const code = String(extractVar(text, 'fS_code') ?? fallbackCode).trim();

  // pingzhongdata 的命名：1n=近1年，6y=近6月，3y=近3月，1y=近1月（y=月，n=年）
  return {
    code,
    name,
    sourceRate: parsePercent(extractVar(text, 'fund_sourceRate')),
    rate: parsePercent(extractVar(text, 'fund_Rate')),
    minBuyYuan: toNum(extractVar(text, 'fund_minsg')),
    stageReturns: {
      m1: parsePercent(extractVar(text, 'syl_1y')),
      m3: parsePercent(extractVar(text, 'syl_3y')),
      m6: parsePercent(extractVar(text, 'syl_6y')),
      y1: parsePercent(extractVar(text, 'syl_1n')),
    },
    points: attachAdjNav(points),
  };
}

/** 解析 f10 lsjz JSON（纯函数）；返回按日期升序的 [{date,nav,accNav,equityReturn}] */
export function parseLsjz(json) {
  const rows = json?.Data?.LSJZList;
  if (!Array.isArray(rows)) throw new HttpError('f10 lsjz 返回结构异常：缺少 Data.LSJZList');
  const points = [];
  for (const r of rows) {
    const date = normalizeDate(r?.FSRQ);
    const nav = toNum(r?.DWJZ);
    if (!date || nav == null) continue;
    points.push({
      date,
      nav,
      accNav: toNum(r?.LJJZ),
      equityReturn: parsePercent(r?.JZZZL),
    });
  }
  points.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return points;
}

/**
 * 合并主源净值与 f10 当日净值：以主源为准，只追加 f10 里更新的日期，
 * 最后统一重算 adjNav。返回 { points, added }。
 */
export function mergeNavPoints(primary, extra) {
  const byDate = new Map();
  for (const p of primary || []) byDate.set(p.date, { ...p });
  let added = 0;
  for (const p of extra || []) {
    if (!byDate.has(p.date)) {
      byDate.set(p.date, { ...p });
      added += 1;
    }
  }
  const points = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { points: attachAdjNav(points), added };
}

// ---------------------------------------------------------------------------
// 取数
// ---------------------------------------------------------------------------

/** f10 当日/近 20 条净值（内部用；失败返回 null，由调用方决定是否降级） */
async function loadF10Points(code, { force = false } = {}) {
  const cacheRel = `sources/f10-${code}.json`;
  if (!force) {
    const cached = await readCache(cacheRel, LATEST_NAV_TTL_MS);
    if (cached.hit) return cached.value;
  }
  try {
    const json = await fetchJson(F10_LSJZ_URL(code), { referer: F10_REFERER, timeoutMs: 8000 });
    const points = parseLsjz(json);
    const value = { points, totalCount: toNum(json?.TotalCount), asOf: points.at(-1)?.date ?? null };
    if (value.points.length) await writeCache(cacheRel, value, value.asOf);
    return value;
  } catch {
    const cached = await readCache(cacheRel, 0);
    return cached.value ?? null;
  }
}

/**
 * 当天/最近净值（f10 lsjz），供模拟盘估值与 nav 合并使用。
 * 返回 { code, date, nav, accNav, equityReturn, points, totalCount, fetchedAt, asOf, stale }
 */
export async function fetchLatestNav(code, { force = false } = {}) {
  const codeStr = String(code || '').trim();
  if (!/^\d{6}$/.test(codeStr)) throw new HttpError(`非法基金代码：${code}`);
  const cacheRel = `sources/latestnav-${codeStr}.json`;
  const ttl = Math.min(await ttlFor('nav'), LATEST_NAV_TTL_MS);
  if (!force) {
    const cached = await readCache(cacheRel, ttl);
    if (cached.hit) return { ...cached.value, stale: false };
  }
  try {
    const json = await fetchJson(F10_LSJZ_URL(codeStr), { referer: F10_REFERER, timeoutMs: 8000 });
    const points = parseLsjz(json);
    const latest = points.at(-1);
    if (!latest) throw new HttpError(`f10 lsjz 无有效净值：${codeStr}`);
    const result = {
      code: codeStr,
      ...latest,
      points,
      totalCount: toNum(json?.TotalCount),
      source: SOURCE,
      fetchedAt: Date.now(),
      asOf: latest.date,
      stale: false,
    };
    await writeCache(cacheRel, result, result.asOf);
    return result;
  } catch (err) {
    const cached = await readCache(cacheRel, 0);
    if (cached.value != null) {
      return { ...cached.value, stale: true, fetchedAt: cached.fetchedAt, error: err.message };
    }
    throw err;
  }
}

/**
 * 基金历史净值（主源 + f10 当日行合并）。
 * 契约：docs/contracts.md §6 fetchNav。
 */
export async function fetchNav(code, { force = false } = {}) {
  const codeStr = String(code || '').trim();
  if (!/^\d{6}$/.test(codeStr)) throw new HttpError(`非法基金代码：${code}`);

  const cacheRel = `sources/nav-${codeStr}.json`;
  const ttl = await ttlFor('nav');

  if (!force) {
    const cached = await readCache(cacheRel, ttl);
    if (cached.hit) return { ...cached.value, stale: false };
  }

  try {
    // 主源与 f10 是不同 host，但仍串行走限速器，避免并发冲击东财
    const text = await fetchText(PINGZHONG_URL(codeStr), {
      referer: PINGZHONG_REFERER,
      timeoutMs: 15000,
      retries: 1,
    });
    const parsed = parsePingzhongJs(text, codeStr);
    const f10 = await loadF10Points(codeStr, { force });
    const merged = mergeNavPoints(parsed.points, f10?.points ?? []);
    if (merged.points.length === 0) throw new HttpError(`净值序列为空：${codeStr}`);

    const result = {
      code: parsed.code || codeStr,
      name: parsed.name,
      points: merged.points,
      stageReturns: parsed.stageReturns,
      fees: { rate: parsed.rate, sourceRate: parsed.sourceRate },
      minBuyYuan: parsed.minBuyYuan,
      source: SOURCE,
      fetchedAt: Date.now(),
      asOf: merged.points.at(-1)?.date ?? null,
      stale: false,
    };
    await writeCache(cacheRel, result, result.asOf);
    return result;
  } catch (err) {
    const cached = await readCache(cacheRel, 0);
    if (cached.value != null) {
      return { ...cached.value, stale: true, fetchedAt: cached.fetchedAt, error: err.message };
    }
    throw err;
  }
}
