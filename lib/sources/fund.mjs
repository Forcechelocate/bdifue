/**
 * 数据源：基金基本信息 / 阶段涨幅（fund.mjs）
 *
 * 基本信息：https://fundmobapi.eastmoney.com/FundMNewApi/FundMNNBasicInformation?FCODE={code}
 *   - Datas 里 118 个字段，重点：SHORTNAME/FTYPE/RISKLEVEL/ENDNAV(规模,元)/FSRQ/BUY/SGZT/SHZT/
 *     MINSG/RATE/SOURCERATE/ESTABDATE/JJGS/DWJZ/LJJZ/RZDF/INDEXCODE/INDEXNAME/TRKERROR
 *   - 该接口没有基金经理、管理费率字段，v0.1 一律返回 null（Lead 口径）
 *   - 代码不存在时返回 { Datas: null, ErrCode: 0 } -> 必须判空
 *
 * 阶段涨幅（备用源）：https://fundmobapi.eastmoney.com/FundMNewApi/FundMNPeriodIncrease?FCODE={code}
 *   - Datas:[{title,syl,avg,hs300,rank,sc,diff}]，title: Z=近1周 Y=近1月 3Y=近3月 6Y=近6月
 *     1N=近1年 2N=近2年 3N=近3年 5N=近5年 JN=今年来 LN=成立来
 *
 * 契约（docs/contracts.md §6）：
 *   fetchFundInfo(code, { force }) -> { code,name,type,riskLevel,scaleYi,manager,establishDate,
 *                                       buyable,minBuyYuan,fees:{buyRate,sourceRate,managementRate} }
 *   fetchFundStageReturns(code) 为 task-5 额外导出（模拟盘/备用）。
 */
import { fetchJson, HttpError } from '../http.mjs';
import { readCache, writeCache } from '../store.mjs';
import { parsePercent, SOURCE, toNum, todayCN, ttlFor } from './nav.mjs';

const BASIC_URL = (code) =>
  `https://fundmobapi.eastmoney.com/FundMNewApi/FundMNNBasicInformation?FCODE=${code}&deviceid=Wap&plat=Wap&product=EFund&version=2.0.0`;
const PERIOD_URL = (code) =>
  `https://fundmobapi.eastmoney.com/FundMNewApi/FundMNPeriodIncrease?FCODE=${code}&deviceid=Wap&plat=Wap&product=EFund&version=2.0.0`;

/** 基金类型 -> v0.1 池子类别（null = 不进池） */
export function categoryOfType(type, { exchangeTraded = false } = {}) {
  const t = String(type || '');
  if (exchangeTraded) return 'etf';
  if (/QDII/i.test(t)) return null;
  if (/FOF/i.test(t)) return null;
  if (/货币/.test(t)) return null;
  if (/债|固收/.test(t)) return 'bond';
  if (/指数|ETF|联接/.test(t)) return 'index';
  if (/股票|混合/.test(t)) return 'equity';
  return null;
}

/** 阶段涨幅 title -> 契约 returns 键 */
const PERIOD_LABELS = {
  Z: { label: '近1周', key: 'w1' },
  Y: { label: '近1月', key: 'm1' },
  '3Y': { label: '近3月', key: 'm3' },
  '6Y': { label: '近6月', key: 'm6' },
  '1N': { label: '近1年', key: 'y1' },
  '2N': { label: '近2年', key: 'y2' },
  '3N': { label: '近3年', key: 'y3' },
  '5N': { label: '近5年', key: 'y5' },
  JN: { label: '今年来', key: 'ytd' },
  LN: { label: '成立来', key: 'since' },
};

/** 解析 FundMNNBasicInformation 的 Datas（纯函数） */
export function mapBasicInfo(json, fallbackCode = '') {
  const d = json?.Datas;
  if (!d || typeof d !== 'object') {
    throw new HttpError(`基金 ${fallbackCode} 不存在或 basic 接口返回空 Datas`);
  }
  const type = String(d.FTYPE || d.FUNDTYPE || '').trim() || null;
  const sgzt = String(d.SGZT || '').trim() || null;
  const shzt = String(d.SHZT || '').trim() || null;
  const exchangeTraded = sgzt === '场内交易' || shzt === '场内交易';
  const buyable = d.BUY === true || String(d.ISBUY ?? '') === '1';
  const endNav = toNum(d.ENDNAV);
  return {
    code: String(d.FCODE || fallbackCode),
    name: String(d.SHORTNAME || '').trim() || null,
    type,
    category: categoryOfType(type, { exchangeTraded }),
    exchangeTraded,
    riskLevel: toNum(d.RISKLEVEL),
    // ENDNAV 单位是元；契约要「亿」
    scaleYi: endNav == null ? null : Number((endNav / 1e8).toFixed(2)),
    scaleYuan: endNav,
    manager: null, // v0.1 无可用字段（Lead 口径：字段保留、值 null）
    establishDate: String(d.ESTABDATE || '').trim() || null,
    buyable,
    minBuyYuan: toNum(d.MINSG),
    maxBuyYuan: toNum(d.MAXSG),
    fees: {
      buyRate: parsePercent(d.RATE),
      sourceRate: parsePercent(d.SOURCERATE),
      managementRate: null, // v0.1 无可用字段
    },
    company: String(d.JJGS || '').trim() || null,
    navDate: String(d.FSRQ || '').trim() || null,
    nav: toNum(d.DWJZ),
    accNav: toNum(d.LJJZ),
    dayGrowth: parsePercent(d.RZDF),
    saleStatus: sgzt,
    redeemStatus: shzt,
    indexCode: d.INDEXCODE && d.INDEXCODE !== '--' ? String(d.INDEXCODE) : null,
    indexName: d.INDEXNAME && d.INDEXNAME !== '--' ? String(d.INDEXNAME) : null,
    trackError: parsePercent(d.TRKERROR),
    source: SOURCE,
  };
}

/** 解析 FundMNPeriodIncrease（纯函数） */
export function parsePeriodIncrease(json, fallbackCode = '') {
  const rows = json?.Datas;
  if (!Array.isArray(rows)) throw new HttpError(`基金 ${fallbackCode} 阶段涨幅返回结构异常`);
  const items = [];
  const returns = {};
  for (const r of rows) {
    const title = String(r?.title ?? '').trim();
    const meta = PERIOD_LABELS[title] || { label: title || '未知', key: null };
    const item = {
      title,
      label: meta.label,
      syl: parsePercent(r?.syl),
      avg: parsePercent(r?.avg),
      hs300: parsePercent(r?.hs300),
      rank: toNum(r?.rank),
      total: toNum(r?.sc),
      diff: toNum(r?.diff),
    };
    items.push(item);
    if (meta.key) returns[meta.key] = item.syl;
  }
  return { items, returns };
}

/** 基金基本信息。契约：docs/contracts.md §6 fetchFundInfo(code,{force}) */
export async function fetchFundInfo(code, { force = false } = {}) {
  const codeStr = String(code || '').trim();
  if (!/^\d{6}$/.test(codeStr)) throw new HttpError(`非法基金代码：${code}`);
  const cacheRel = `sources/fundinfo-${codeStr}.json`;
  const ttl = await ttlFor('info');

  if (!force) {
    const cached = await readCache(cacheRel, ttl);
    if (cached.hit) return { ...cached.value, stale: false };
  }
  try {
    const json = await fetchJson(BASIC_URL(codeStr), { timeoutMs: 10000, retries: 1 });
    const info = mapBasicInfo(json, codeStr);
    const result = { ...info, fetchedAt: Date.now(), asOf: info.navDate, stale: false };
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

/** 阶段涨幅（备用：rank 列缺项时补 returns）。 */
export async function fetchFundStageReturns(code, { force = false } = {}) {
  const codeStr = String(code || '').trim();
  if (!/^\d{6}$/.test(codeStr)) throw new HttpError(`非法基金代码：${code}`);
  const cacheRel = `sources/period-${codeStr}.json`;
  // 阶段涨幅滞后一天不影响决策，但也不宜缓存一周（默认 info TTL 7d，这里压到 12h）
  const ttl = Math.min(await ttlFor('info'), 12 * 3600 * 1000);

  if (!force) {
    const cached = await readCache(cacheRel, ttl);
    if (cached.hit) return { ...cached.value, stale: false };
  }
  try {
    const json = await fetchJson(PERIOD_URL(codeStr), { timeoutMs: 10000, retries: 1 });
    const { items, returns } = parsePeriodIncrease(json, codeStr);
    const result = {
      code: codeStr,
      items,
      returns,
      source: SOURCE,
      fetchedAt: Date.now(),
      asOf: todayCN(),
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

// 契约别处按 fund.mjs 使用 fetchLatestNav；实现在 nav.mjs（f10 lsjz），这里转发便于统一从 fund 取。
export { fetchLatestNav } from './nav.mjs';
