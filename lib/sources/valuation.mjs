/**
 * 数据源：指数估值分位（valuation.mjs）
 *
 * 东财 push2 的指数行情没有 PE/PB 字段（f162/f167 都是 "-"），所以估值分位改用蛋卷（danjuan）：
 *   https://danjuanfunds.com/djapi/index_eva/dj   （需 UA + Referer: https://danjuanfunds.com/）
 *   返回 { result_code:0, data:{ items:[...], total_items:63 } }；一页返回全部 63 个指数。
 *   单指数详情：/djapi/index_eva/detail/{code}（字段相同 + peg）
 *   字段：index_code(SH000300/SZ399006...) name pe pb pe_percentile pb_percentile roe yeild
 *         eva_type("low"/"mid") ts(毫秒) date("11-03") bond_yeild
 *   注意：pe_percentile / pb_percentile / roe / yeild 已经是 0–1 小数；pe=0 的指数（如地产）
 *         分位没有意义，这里把分位置 null。
 *
 * Lead 口径（m00241）：
 *   - 接受蛋卷这个第三方源；返回项标注 source:'danjuan' + asOf；
 *   - 缓存 TTL 24h；
 *   - 失败优雅降级（旧缓存 -> 过期缓存；都没有 -> []），不抛异常；
 *   - 估值分位只作为宏观/估值维度的参考分，不单独决定推荐。
 */
import { fetchJson, HttpError } from '../http.mjs';
import { readCache, writeCache } from '../store.mjs';
import { fmtDay, toNum } from './nav.mjs';

const DANJUAN_URL = 'https://danjuanfunds.com/djapi/index_eva/dj';
const DANJUAN_REFERER = 'https://danjuanfunds.com/';
export const DANJUAN_SOURCE = 'danjuan';
const CACHE_REL = 'sources/valuation-danjuan.json';
const CACHE_TTL_MS = 24 * 3600 * 1000; // 估值分位一天更新一次足够

/** 基准/常用指数 -> 蛋卷代码（detail 与 dj 列表都用这套码） */
export const DANJUAN_INDEX_CODES = {
  '沪深300': 'SH000300',
  '中证500': 'SH000905',
  '创业板指': 'SZ399006',
  '科创50': 'SH000688',
  '中证红利': 'SH000922',
  '上证50': 'SH000016',
  '中证1000': 'SH000852',
};

/**
 * 把 6 位指数代码 / 东财 secid / 蛋卷代码统一成蛋卷代码：
 *   '1.000300' -> 'SH000300'，'0.399006' -> 'SZ399006'，'000300' -> 'SH000300'，'SH000300' 原样。
 */
export function normalizeIndexCode(input) {
  const s = String(input ?? '').trim().toUpperCase();
  if (/^(SH|SZ)\d{6}$/.test(s)) return s;
  const secid = /^(\d)\.(\d{6})$/.exec(s);
  if (secid) return `${secid[1] === '1' ? 'SH' : 'SZ'}${secid[2]}`;
  const code = /^(\d{6})$/.exec(s);
  if (code) {
    // 沪市指数 000xxx / 880xxx；深市指数 399xxx；其余按深市处理
    return /^(000|880)/.test(code[1]) ? `SH${code[1]}` : `SZ${code[1]}`;
  }
  throw new HttpError(`无法识别的指数代码：${input}`);
}

/** 解析蛋卷 dj 列表（纯函数） */
export function parseDanjuanItems(json) {
  const items = json?.data?.items;
  if (!Array.isArray(items)) throw new HttpError('蛋卷估值返回结构异常：缺少 data.items');
  return items.map((it) => {
    const pe = toNum(it.pe);
    const pb = toNum(it.pb);
    const ts = toNum(it.ts);
    return {
      code: String(it.index_code ?? ''),
      name: String(it.name ?? ''),
      pe,
      pb,
      pePercentile: pe != null && pe > 0 ? toNum(it.pe_percentile) : null,
      pbPercentile: pb != null && pb > 0 ? toNum(it.pb_percentile) : null,
      roe: toNum(it.roe),
      dividendYield: toNum(it.yeild), // 已是小数（0.0302 = 3.02%）
      evaType: it.eva_type ?? null,
      evaTypeInt: toNum(it.eva_type_int),
      bondYield: toNum(it.bond_yeild),
      ts,
      asOf: ts == null ? null : fmtDay(ts),
      source: DANJUAN_SOURCE,
      stale: false,
    };
  });
}

function filterByCodes(items, codes) {
  if (codes == null) return items;
  const wanted = new Set(
    (Array.isArray(codes) ? codes : [codes]).map((c) => {
      try {
        return normalizeIndexCode(c);
      } catch {
        return null;
      }
    }).filter(Boolean)
  );
  if (wanted.size === 0) return [];
  return items.filter((it) => wanted.has(it.code));
}

/**
 * 指数估值分位（蛋卷）。
 * @param {string[]|string|null} codes 指数代码（蛋卷码 / 东财 secid / 6 位码均可）；null = 全部
 * @returns {Promise<Array>} items（失败返回 [] 或过期缓存，从不抛异常）
 */
export async function fetchIndexValuation(codes = null, { force = false } = {}) {
  if (!force) {
    const cached = await readCache(CACHE_REL, CACHE_TTL_MS);
    if (cached.hit) {
      const items = filterByCodes(cached.value?.items ?? [], codes);
      return items.map((it) => ({ ...it, stale: false }));
    }
  }

  try {
    const json = await fetchJson(DANJUAN_URL, {
      referer: DANJUAN_REFERER,
      timeoutMs: 12000,
      retries: 1,
    });
    if (json?.result_code !== 0) throw new HttpError(`蛋卷估值返回 result_code=${json?.result_code}`);
    const items = parseDanjuanItems(json);
    const payload = {
      items,
      total: toNum(json?.data?.total_items) ?? items.length,
      fetchedAt: Date.now(),
      asOf: items.map((x) => x.asOf).filter(Boolean).sort().at(-1) ?? null,
    };
    if (items.length) await writeCache(CACHE_REL, payload, payload.asOf);
    return filterByCodes(items, codes).map((it) => ({ ...it, stale: false }));
  } catch {
    // 失败优雅降级：过期缓存 -> []
    const cached = await readCache(CACHE_REL, 0);
    const items = cached.value?.items;
    if (Array.isArray(items) && items.length) {
      return filterByCodes(items, codes).map((it) => ({ ...it, stale: true }));
    }
    return [];
  }
}
