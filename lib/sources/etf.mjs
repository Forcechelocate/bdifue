/**
 * 数据源：ETF 清单 / 实时行情 / K 线 / 指数行情（etf.mjs）
 *
 * 清单：https://push2.eastmoney.com/api/qt/clist/get?fs=b:MK0021&...
 *   - pz 上限 100（写 500 仍只回 100），必须按 data.total 翻页
 *   - fs 分组：b:MK0021 股票型(1375) / b:MK0022 货币(27) / b:MK0023 跨境(245) /
 *     b:MK0024 黄金(10) / b:MK0827 商品(17)；e:16 全场内基金 1776（含债券 ETF）
 *   - v0.1 只把股票型 MK0021 放进 ETF 池（Lead 口径），其余分组可通过 etfGroups 配置扩展
 * 行情：https://push2.eastmoney.com/api/qt/stock/get?secid={secid}&fltt=2&invt=2&fields=...
 *   - 加 fltt=2&invt=2 直接返回浮点数；不加则按 f59 小数位缩放
 *   - f43 现价 f44 高 f45 低 f46 开 f47 量 f48 额 f57 代码 f58 名称 f59 小数位
 *     f60 昨收 f168 换手% f169 涨跌额 f170 涨跌幅% f171 振幅%
 * 历史：https://push2his.eastmoney.com/api/qt/stock/kline/get
 *   - fields1/fields2 必传，否则 rc=102、data=null（HTTP 仍是 200）
 *   - klines 每行 11 列：日期,开,收,高,低,量,额,振幅%,涨跌幅%,涨跌额,换手%
 *
 * 契约（docs/contracts.md §6）：
 *   fetchEtfQuotes(secids) -> [{secid,code,name,price,pct,amount,ts}]
 *   fetchEtfList({force}) -> {rows,total,fetchedAt}
 *   fetchEtfHistory(secid,{days=750,force}) -> {points:[{date,close,pct,amount}],fetchedAt,asOf}
 *   fetchIndexQuotes(secids=['1.000300','1.000905','0.399006']) 为 §8 deps 额外要求。
 */
import { fetchJson, HttpError } from '../http.mjs';
import { readCache, writeCache } from '../store.mjs';
import { loadConfig } from '../config.mjs';
import { normalizeDate, SOURCE, toNum, todayCN, ttlFor } from './nav.mjs';

const CLIST_URL = 'https://push2.eastmoney.com/api/qt/clist/get';
const STOCK_GET_URL = 'https://push2.eastmoney.com/api/qt/stock/get';
const KLINE_URL = 'https://push2his.eastmoney.com/api/qt/stock/kline/get';

/** 东财行情接口的 ut 参数（公开页面固定值，带上更稳） */
const PUSH2_UT = 'bd1d9ddb04089700cf9c27f6f7426281';

/** ETF 分组（fs 参数）。配置里 data.etfGroups 可以覆盖/扩展。 */
export const ETF_FS_GROUPS = {
  stock: 'b:MK0021', // 股票型（v0.1 默认）
  money: 'b:MK0022', // 货币
  crossBorder: 'b:MK0023', // 跨境/港股
  gold: 'b:MK0024', // 黄金
  commodity: 'b:MK0827', // 商品
  allEtf: 'b:MK0021,b:MK0022,b:MK0023,b:MK0024,b:MK0827',
  onExchange: 'e:16', // 全部场内基金（含债券 ETF）
};

export const DEFAULT_INDEX_SECIDS = ['1.000300', '1.000905', '0.399006'];

/** 解析 clist 一页（纯函数） */
export function parseClistPage(json) {
  const data = json?.data;
  if (!data || !Array.isArray(data.diff)) throw new HttpError('ETF 清单返回结构异常');
  const rows = [];
  for (const d of data.diff) {
    const code = String(d?.f12 ?? '').trim();
    if (!/^\d{6}$/.test(code)) continue;
    const market = Number(d.f13) === 1 ? 'SH' : 'SZ';
    rows.push({
      code,
      name: String(d.f14 ?? '').trim(),
      market,
      secid: `${market === 'SH' ? '1' : '0'}.${code}`,
      price: toNum(d.f2),
      pct: d.f3 == null ? null : Number(d.f3) / 100,
      volume: toNum(d.f5),
      amount: toNum(d.f6),
      high: toNum(d.f15),
      low: toNum(d.f16),
      open: toNum(d.f17),
      prevClose: toNum(d.f18),
    });
  }
  return { total: toNum(data.total), rows };
}

/** 解析 kline 响应（纯函数） */
export function parseKline(json) {
  const data = json?.data;
  if (!data || !Array.isArray(data.klines)) throw new HttpError('K 线返回结构异常（data.klines 为空）');
  const points = [];
  for (const line of data.klines) {
    const c = String(line).split(',');
    if (c.length < 7) continue;
    const date = normalizeDate(c[0]);
    const close = toNum(c[2]);
    if (!date || close == null) continue;
    points.push({
      date,
      open: toNum(c[1]),
      close,
      high: toNum(c[3]),
      low: toNum(c[4]),
      volume: toNum(c[5]),
      amount: toNum(c[6]),
      amplitude: c[7] == null ? null : Number(c[7]) / 100,
      pct: c[8] == null ? null : Number(c[8]) / 100,
      change: toNum(c[9]),
      turnover: c[10] == null ? null : Number(c[10]) / 100,
    });
  }
  return { secid: data.market != null ? `${data.market}.${data.code}` : null, code: String(data.code ?? ''), name: String(data.name ?? ''), points };
}

function clistUrl(fs, pi, pz = 100) {
  const params = new URLSearchParams({
    pn: String(pi),
    pz: String(pz),
    po: '1',
    np: '1',
    ut: PUSH2_UT,
    fltt: '2',
    invt: '2',
    fid: 'f3',
    fs,
    fields: 'f1,f2,f3,f5,f6,f12,f13,f14,f15,f16,f17,f18',
  });
  return `${CLIST_URL}?${params.toString()}`;
}

/** 读取配置里覆盖的 ETF 分组 */
async function resolveEtfGroups() {
  try {
    const cfg = await loadConfig();
    const custom = cfg?.data?.etfGroups;
    if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
      return { ...ETF_FS_GROUPS, ...custom };
    }
  } catch {
    /* 配置读取失败用默认分组 */
  }
  return ETF_FS_GROUPS;
}

export function normalizeSecid(input) {
  const s = String(input ?? '').trim();
  if (/^\d\.\d{6}$/.test(s)) return s;
  const m = /^(\d{6})$/.exec(s);
  if (!m) throw new HttpError(`非法 secid/代码：${input}`);
  const code = m[1];
  const market = /^[569]/.test(code) ? '1' : '0';
  return `${market}.${code}`;
}

function secidCacheKey(secid) {
  return String(secid).replace(/[^\w.-]/g, '-');
}

/** 按 code 去重（多页合并用） */
export function dedupeRows(rows) {
  const map = new Map();
  for (const r of rows) map.set(r.code, r);
  return [...map.values()];
}

function shortHash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/**
 * ETF 清单（默认股票型 b:MK0021）。
 * 契约：docs/contracts.md §6 fetchEtfList({force})；额外支持 { group } 指定分组。
 */
export async function fetchEtfList({ force = false, group = 'stock' } = {}) {
  const groups = await resolveEtfGroups();
  const fs = groups[group] || (String(group).includes(':') ? group : groups.stock);
  if (!fs) throw new HttpError(`未知 ETF 分组：${group}`);
  const isDefault = fs === groups.stock;
  const cacheRel = isDefault ? 'sources/etf-list.json' : `sources/etf-list-${shortHash(fs)}.json`;
  const ttl = await ttlFor('etfHistory'); // 清单变化不频繁，跟 K 线同级 TTL（24h）

  if (!force) {
    const cached = await readCache(cacheRel, ttl);
    if (cached.hit) return { ...cached.value, stale: false, source: SOURCE };
  }
  try {
    const first = parseClistPage(await fetchJson(clistUrl(fs, 1), { timeoutMs: 12000, retries: 1 }));
    const total = first.total ?? first.rows.length;
    const pages = Math.max(1, Math.ceil(total / 100));
    const warnings = [];
    const rows = [...first.rows];
    for (let pi = 2; pi <= pages; pi++) {
      try {
        const page = parseClistPage(await fetchJson(clistUrl(fs, pi), { timeoutMs: 15000, retries: 1 }));
        rows.push(...page.rows);
      } catch (err) {
        warnings.push(`第 ${pi}/${pages} 页失败：${err.message}`);
        break;
      }
    }
    const dedup = dedupeRows(rows);
    const result = {
      rows: dedup,
      total: warnings.length ? dedup.length : total,
      fs,
      source: SOURCE,
      fetchedAt: Date.now(),
      asOf: todayCN(),
      stale: false,
      ...(warnings.length ? { warnings } : {}),
    };
    if (result.rows.length) await writeCache(cacheRel, result, result.asOf);
    return result;
  } catch (err) {
    const cached = await readCache(cacheRel, 0);
    if (cached.value != null) {
      return { ...cached.value, stale: true, fetchedAt: cached.fetchedAt, source: SOURCE, error: err.message };
    }
    throw err;
  }
}

function stockGetUrl(secid) {
  const fields = 'f43,f44,f45,f46,f47,f48,f57,f58,f59,f60,f168,f169,f170,f171';
  const params = new URLSearchParams({ secid, ut: PUSH2_UT, fltt: '2', invt: '2', fields });
  return `${STOCK_GET_URL}?${params.toString()}`;
}

function mapStockQuote(json, secid) {
  const d = json?.data;
  if (!d) throw new HttpError(`行情不存在：${secid}`);
  return {
    secid,
    code: String(d.f57 ?? secid.split('.')[1] ?? ''),
    name: String(d.f58 ?? '').trim(),
    price: toNum(d.f43),
    high: toNum(d.f44),
    low: toNum(d.f45),
    open: toNum(d.f46),
    volume: toNum(d.f47),
    amount: toNum(d.f48),
    prevClose: toNum(d.f60),
    change: toNum(d.f169),
    pct: toNum(d.f170) == null ? null : toNum(d.f170) / 100,
    turnover: toNum(d.f168) == null ? null : toNum(d.f168) / 100,
    amplitude: toNum(d.f171) == null ? null : toNum(d.f171) / 100,
    ts: Date.now(),
    source: SOURCE,
  };
}

async function fetchOneQuote(secid, { cacheTtlMs, force = false } = {}) {
  const cacheRel = `sources/quote-${secidCacheKey(secid)}.json`;
  if (!force) {
    const cached = await readCache(cacheRel, cacheTtlMs);
    if (cached.hit) return { ...cached.value, stale: false };
  }
  try {
    const json = await fetchJson(stockGetUrl(secid), { timeoutMs: 8000, retries: 1 });
    const quote = mapStockQuote(json, secid);
    await writeCache(cacheRel, quote, todayCN());
    return quote;
  } catch (err) {
    const cached = await readCache(cacheRel, 0);
    if (cached.value != null) {
      return { ...cached.value, stale: true, fetchedAt: cached.fetchedAt, error: err.message };
    }
    throw err;
  }
}

/** 批量实时行情（ETF/指数通用）。逐只串行请求，失败降级旧缓存，全失败才抛。 */
async function fetchQuotes(secids, { ttlName = 'etfQuote', force = false } = {}) {
  const list = [...new Set((Array.isArray(secids) ? secids : [secids]).map(normalizeSecid))];
  const ttl = await ttlFor(ttlName);
  const out = [];
  const errors = [];
  for (const secid of list) {
    try {
      out.push(await fetchOneQuote(secid, { cacheTtlMs: ttl, force }));
    } catch (err) {
      errors.push(`${secid}: ${err.message}`);
    }
  }
  if (out.length === 0) {
    throw new HttpError(`全部行情请求失败：${errors[0] || '未知原因'}`);
  }
  return out;
}

/** ETF 实时行情。契约：docs/contracts.md §6 fetchEtfQuotes(secids) */
export async function fetchEtfQuotes(secids, { force = false } = {}) {
  if (!Array.isArray(secids) || secids.length === 0) return [];
  return fetchQuotes(secids, { ttlName: 'etfQuote', force });
}

/** 指数实时行情（service.runIntraday 用），契约 §8 deps。 */
export async function fetchIndexQuotes(secids = DEFAULT_INDEX_SECIDS, { force = false } = {}) {
  if (!Array.isArray(secids) || secids.length === 0) return [];
  return fetchQuotes(secids, { ttlName: 'indexQuote', force });
}

function klineUrl(secid, { days, beg, end }) {
  const params = new URLSearchParams({
    secid,
    fields1: 'f1,f2,f3,f4,f5,f6',
    fields2: 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61',
    klt: '101',
    fqt: '1', // 前复权
    beg,
    end,
    lmt: String(days),
    ut: PUSH2_UT,
  });
  return `${KLINE_URL}?${params.toString()}`;
}

/** ETF / 指数历史日线。契约：docs/contracts.md §6 fetchEtfHistory(secid,{days}) */
export async function fetchEtfHistory(secidOrCode, { days = 750, force = false } = {}) {
  const secid = normalizeSecid(secidOrCode);
  const nDays = Math.max(30, Math.min(Number(days) || 750, 5000));
  const cacheRel = `sources/etfhist-${secidCacheKey(secid)}-${nDays}.json`;
  const ttl = await ttlFor('etfHistory');

  if (!force) {
    const cached = await readCache(cacheRel, ttl);
    if (cached.hit) return { ...cached.value, stale: false, source: SOURCE };
  }
  try {
    const end = todayCN();
    const beg = new Date(Date.now() - Math.ceil(nDays * 1.6) * 86400000);
    const begStr = beg.toISOString().slice(0, 10).replace(/-/g, '');
    const endStr = end.replace(/-/g, '');
    const json = await fetchJson(klineUrl(secid, { days: nDays, beg: begStr, end: endStr }), {
      timeoutMs: 15000,
      retries: 1,
    });
    if (json?.rc !== 0 || !json?.data) throw new HttpError(`K 线请求失败（rc=${json?.rc}，secid=${secid}）`);
    const parsed = parseKline(json);
    const points = parsed.points.slice(-nDays);
    if (points.length === 0) throw new HttpError(`K 线为空：${secid}`);
    const result = {
      secid,
      code: parsed.code,
      name: parsed.name,
      points,
      source: SOURCE,
      fetchedAt: Date.now(),
      asOf: points.at(-1)?.date ?? null,
      stale: false,
    };
    await writeCache(cacheRel, result, result.asOf);
    return result;
  } catch (err) {
    const cached = await readCache(cacheRel, 0);
    if (cached.value != null) {
      return { ...cached.value, stale: true, fetchedAt: cached.fetchedAt, source: SOURCE, error: err.message };
    }
    throw err;
  }
}
