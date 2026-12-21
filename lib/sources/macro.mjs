/**
 * 数据源：宏观指标（macro.mjs）
 *
 * 报表接口（datacenter-web，只读免费无需登录）：
 *   https://datacenter-web.eastmoney.com/api/data/v1/get?columns=ALL&pageNumber=1&pageSize=N
 *     &sortColumns=REPORT_DATE&sortTypes=-1&source=WEB&client=WEB&reportName=<RN>
 *   返回 { code:0, result:{ data:[...], pages, count } }；未知 reportName -> HTTP200 + code 9501。
 *   报表名：CPI RPT_ECONOMY_CPI / PPI RPT_ECONOMY_PPI / PMI RPT_ECONOMY_PMI / GDP RPT_ECONOMY_GDP /
 *           M2 RPT_ECONOMY_CURRENCY_SUPPLY / 存款准备金率 RPT_ECONOMY_DEPOSIT_RESERVE
 * 10Y 国债收益率（老主机 + token）：
 *   https://datacenter.eastmoney.com/api/data/get?type=RPTA_WEB_TREASURYYIELD&sty=ALL&st=SOLAR_DATE&sr=-1
 *     &token=894050c76af8597a853f5b408b759f5d&p=1&ps=12&pageNo=1&pageNum=1
 *   字段 EMM00166466 = 中国10Y / EMM00166462 5Y / EMM00588704 2Y / EMM00166469 30Y / EMM01276014 10Y-2Y
 * 社融：东财 datacenter 无此报表（全部 9501），v0.1 返回 null 并记入 unavailable（替代源见 docs）。
 *
 * 契约（docs/contracts.md §6）：
 *   fetchMacro({ force }) -> {
 *     asOf, indicators: { cpi:{date,yoy,mom}, ppi:{date,yoy}, pmi:{date,value}, gdp:{date,yoy},
 *                         m2:{date,yoy}, socialFinancing:null, bond10y:{date,value} },
 *     state: 'easing'|'neutral'|'tightening', signals:[string], fetchedAt, stale, source }
 *   单项失败 -> null + warnings，不整体失败（有旧缓存则整体降级 stale）。
 */
import { fetchJson, HttpError } from '../http.mjs';
import { readCache, writeCache } from '../store.mjs';
import { normalizeDate, parsePercent, SOURCE, toNum, todayCN, ttlFor } from './nav.mjs';

const DC_WEB = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const TREASURY_URL =
  'https://datacenter.eastmoney.com/api/data/get?type=RPTA_WEB_TREASURYYIELD&sty=ALL&st=SOLAR_DATE&sr=-1' +
  '&token=894050c76af8597a853f5b408b759f5d&p=1&ps=12&pageNo=1&pageNum=1';

export const MACRO_REPORTS = {
  cpi: 'RPT_ECONOMY_CPI',
  ppi: 'RPT_ECONOMY_PPI',
  pmi: 'RPT_ECONOMY_PMI',
  gdp: 'RPT_ECONOMY_GDP',
  m2: 'RPT_ECONOMY_CURRENCY_SUPPLY',
  rrr: 'RPT_ECONOMY_DEPOSIT_RESERVE',
};

/** 各报表要取的历史条数（多取几条用于判断方向） */
const REPORT_PAGE_SIZE = { cpi: 13, ppi: 13, pmi: 13, gdp: 6, m2: 13, rrr: 3 };

/** 缓存文件：sources/macro.json 与本插件根 cache/macro.json（service 回退路径）双写 */
const CACHE_REL = 'sources/macro.json';
const LEGACY_CACHE_REL = 'macro.json';

function reportUrl(reportName, pageSize) {
  const params = new URLSearchParams({
    columns: 'ALL',
    pageNumber: '1',
    pageSize: String(pageSize),
    sortColumns: 'REPORT_DATE',
    sortTypes: '-1',
    source: 'WEB',
    client: 'WEB',
    reportName,
  });
  return `${DC_WEB}?${params.toString()}`;
}

async function fetchReport(name) {
  const text = await fetchJson(reportUrl(MACRO_REPORTS[name], REPORT_PAGE_SIZE[name]), {
    timeoutMs: 12000,
    retries: 1,
  });
  if (text?.code !== 0) throw new HttpError(`宏观报表 ${MACRO_REPORTS[name]} 返回 code=${text?.code}`);
  const rows = text?.result?.data;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new HttpError(`宏观报表 ${MACRO_REPORTS[name]} 无数据`);
  }
  return rows;
}

async function fetchTreasury() {
  const json = await fetchJson(TREASURY_URL, { timeoutMs: 12000, retries: 1 });
  if (json?.code !== 0) throw new HttpError(`国债收益率返回 code=${json?.code}`);
  const rows = json?.result?.data;
  if (!Array.isArray(rows) || rows.length === 0) throw new HttpError('国债收益率无数据');
  return rows;
}

// ---------------------------------------------------------------------------
// 字段映射（纯函数，离线测试可直接调）
// ---------------------------------------------------------------------------

export function mapCpi(rows) {
  const r = rows?.[0];
  if (!r) return null;
  return {
    date: normalizeDate(r.REPORT_DATE),
    period: r.TIME ?? null,
    yoy: parsePercent(r.NATIONAL_SAME),
    mom: parsePercent(r.NATIONAL_SEQUENTIAL),
    base: toNum(r.NATIONAL_BASE),
    accumulateIndex: toNum(r.NATIONAL_ACCUMULATE),
    prevYoy: rows[1] ? parsePercent(rows[1].NATIONAL_SAME) : null,
  };
}

export function mapPpi(rows) {
  const r = rows?.[0];
  if (!r) return null;
  const accIdx = toNum(r.BASE_ACCUMULATE);
  return {
    date: normalizeDate(r.REPORT_DATE),
    period: r.TIME ?? null,
    yoy: parsePercent(r.BASE_SAME),
    base: toNum(r.BASE),
    accumulateIndex: accIdx,
    accumulateYoy: accIdx == null ? null : Number((accIdx / 100 - 1).toFixed(4)),
    prevYoy: rows[1] ? parsePercent(rows[1].BASE_SAME) : null,
  };
}

export function mapPmi(rows) {
  const r = rows?.[0];
  if (!r) return null;
  return {
    date: normalizeDate(r.REPORT_DATE),
    period: r.TIME ?? null,
    value: toNum(r.MAKE_INDEX),
    nonManufacturing: toNum(r.NMAKE_INDEX),
    yoy: parsePercent(r.MAKE_SAME),
    prevValue: rows[1] ? toNum(rows[1].MAKE_INDEX) : null,
  };
}

export function mapGdp(rows) {
  const r = rows?.[0];
  if (!r) return null;
  return {
    date: normalizeDate(r.REPORT_DATE),
    period: r.TIME ?? null,
    yoy: parsePercent(r.SUM_SAME),
    gdpYi: toNum(r.DOMESTICL_PRODUCT_BASE), // 注意东财拼写是 DOMESTICL
    primaryYi: toNum(r.FIRST_PRODUCT_BASE),
    secondaryYi: toNum(r.SECOND_PRODUCT_BASE),
    tertiaryYi: toNum(r.THIRD_PRODUCT_BASE),
    prevYoy: rows[1] ? parsePercent(rows[1].SUM_SAME) : null,
  };
}

export function mapM2(rows) {
  const r = rows?.[0];
  if (!r) return null;
  return {
    date: normalizeDate(r.REPORT_DATE),
    period: r.TIME ?? null,
    yoy: parsePercent(r.BASIC_CURRENCY_SAME),
    mom: parsePercent(r.BASIC_CURRENCY_SEQUENTIAL),
    m2Yi: toNum(r.BASIC_CURRENCY),
    m1Yi: toNum(r.CURRENCY),
    m0Yi: toNum(r.FREE_CASH),
    m1Yoy: parsePercent(r.CURRENCY_SAME),
    m0Yoy: parsePercent(r.FREE_CASH_SAME),
    prevYoy: rows[1] ? parsePercent(rows[1].BASIC_CURRENCY_SAME) : null,
  };
}

export function mapRrr(rows) {
  const r = rows?.[0];
  if (!r) return null;
  return {
    date: normalizeDate(r.TRADE_DATE_NEW || r.REPORT_DATE),
    bigBank: parsePercent(r.INTEREST_RATE_BB),
    smallBank: parsePercent(r.INTEREST_RATE_SB),
    changeBigPct: parsePercent(r.CHANGE_RATE_B),
    changeSmallPct: parsePercent(r.CHANGE_RATE_S),
    remark: r.REMARK ?? null,
  };
}

export function mapTreasury(rows) {
  const r = rows?.[0];
  if (!r) return null;
  const val = (key) => {
    const v = toNum(r[key]);
    return v == null ? null : v / 100;
  };
  return {
    date: normalizeDate(r.SOLAR_DATE),
    value: val('EMM00166466'),
    y2: val('EMM00588704'),
    y5: val('EMM00166462'),
    y30: val('EMM00166469'),
    spread10y2y: val('EMM01276014'),
    prevValue: rows[1] ? (toNum(rows[1].EMM00166466) == null ? null : toNum(rows[1].EMM00166466) / 100) : null,
  };
}

const pctText = (v) => (v == null ? '—' : `${(v * 100).toFixed(2)}%`);

/**
 * 宏观状态：只用 10Y 利率方向、M2 方向、CPI 水平做打分。
 * 规则（透明可解释）：
 *   - 10Y 较前值下行 +1，上行 -1，持平 0
 *   - M2 同比回升 +1，回落 -1
 *   - CPI 同比 < 1% +0.5（通胀温和、政策空间大），> 3% -0.5
 *   - score >= 1 -> easing；score <= -1 -> tightening；其余 neutral
 * PMI/PPI/GDP 只写 signals 辅助说明，不直接计入 score。
 */
export function deriveMacroState(indicators) {
  const signals = [];
  let score = 0;

  const bond = indicators?.bond10y;
  if (bond?.value != null) {
    const delta = bond.prevValue == null ? null : bond.value - bond.prevValue;
    if (delta == null) {
      signals.push(`10Y国债收益率 ${pctText(bond.value)}（无前值可比）`);
    } else if (delta < -0.00005) {
      score += 1;
      signals.push(`10Y国债收益率 ${pctText(bond.value)}，较前值 ${(delta * 10000).toFixed(1)}bp，利率端偏松`);
    } else if (delta > 0.00005) {
      score -= 1;
      signals.push(`10Y国债收益率 ${pctText(bond.value)}，较前值 +${(delta * 10000).toFixed(1)}bp，利率端偏紧`);
    } else {
      signals.push(`10Y国债收益率 ${pctText(bond.value)}，与前值基本持平`);
    }
  } else {
    signals.push('10Y国债收益率不可用，利率信号缺失');
  }

  const m2 = indicators?.m2;
  if (m2?.yoy != null) {
    if (m2.prevYoy == null) {
      signals.push(`M2 同比 ${pctText(m2.yoy)}（无前值可比）`);
    } else if (m2.yoy > m2.prevYoy) {
      score += 1;
      signals.push(`M2 同比 ${pctText(m2.yoy)}，较上期 ${pctText(m2.prevYoy)} 回升，流动性偏宽`);
    } else if (m2.yoy < m2.prevYoy) {
      score -= 1;
      signals.push(`M2 同比 ${pctText(m2.yoy)}，较上期 ${pctText(m2.prevYoy)} 回落，流动性偏紧`);
    } else {
      signals.push(`M2 同比 ${pctText(m2.yoy)}，与上期持平`);
    }
  }

  const cpi = indicators?.cpi;
  if (cpi?.yoy != null) {
    if (cpi.yoy < 0.01) {
      score += 0.5;
      signals.push(`CPI 同比 ${pctText(cpi.yoy)}，通胀温和、政策空间较大`);
    } else if (cpi.yoy > 0.03) {
      score -= 0.5;
      signals.push(`CPI 同比 ${pctText(cpi.yoy)}，通胀偏高，宽松空间受限`);
    } else {
      signals.push(`CPI 同比 ${pctText(cpi.yoy)}，通胀处于温和区间`);
    }
  }

  if (indicators?.pmi?.value != null) {
    const v = indicators.pmi.value;
    signals.push(`制造业 PMI ${v.toFixed(1)}${v >= 50 ? '（扩张区间）' : '（荣枯线下方）'}`);
  }
  if (indicators?.ppi?.yoy != null) signals.push(`PPI 同比 ${pctText(indicators.ppi.yoy)}`);
  if (indicators?.gdp?.yoy != null) signals.push(`GDP 同比 ${pctText(indicators.gdp.yoy)}`);
  if (indicators?.socialFinancing == null) signals.push('社融数据东财不可用，宏观判断未纳入');

  const state = score >= 1 ? 'easing' : score <= -1 ? 'tightening' : 'neutral';
  return { state, signals };
}

function latestDate(indicators) {
  const dates = Object.values(indicators)
    .map((v) => v?.date)
    .filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d));
  return dates.length ? dates.sort().at(-1) : todayCN();
}

// ---------------------------------------------------------------------------
// 主函数
// ---------------------------------------------------------------------------

/**
 * 宏观指标总览。契约：docs/contracts.md §6 fetchMacro({force})。
 */
export async function fetchMacro({ force = false } = {}) {
  const ttl = await ttlFor('macro');
  if (!force) {
    const cached = await readCache(CACHE_REL, ttl);
    if (cached.hit) return { ...cached.value, stale: false };
    const legacy = await readCache(LEGACY_CACHE_REL, ttl);
    if (legacy.hit) return { ...legacy.value, stale: false };
  }

  try {
    const warnings = [];
    const grab = async (name, mapper) => {
      try {
        return mapper(await fetchReport(name));
      } catch (err) {
        warnings.push(`${name}: ${err.message}`);
        return null;
      }
    };

    // 串行抓取（同一 host 走 300ms 限速，避免并发）
    const cpi = await grab('cpi', mapCpi);
    const ppi = await grab('ppi', mapPpi);
    const pmi = await grab('pmi', mapPmi);
    const gdp = await grab('gdp', mapGdp);
    const m2 = await grab('m2', mapM2);
    const rrr = await grab('rrr', mapRrr);
    let bond10y = null;
    try {
      bond10y = mapTreasury(await fetchTreasury());
    } catch (err) {
      warnings.push(`bond10y: ${err.message}`);
    }

    const indicators = {
      cpi,
      ppi,
      pmi,
      gdp,
      m2,
      rrr,
      bond10y,
      socialFinancing: null, // 东财无此报表（Lead 口径）
    };
    const { state, signals } = deriveMacroState(indicators);

    const result = {
      asOf: latestDate(indicators),
      indicators,
      state,
      signals,
      unavailable: ['socialFinancing'],
      source: SOURCE,
      fetchedAt: Date.now(),
      stale: false,
      ...(warnings.length ? { warnings } : {}),
    };
    await writeCache(CACHE_REL, result, result.asOf);
    await writeCache(LEGACY_CACHE_REL, result, result.asOf);
    return result;
  } catch (err) {
    const cached = (await readCache(CACHE_REL, 0)).value ?? (await readCache(LEGACY_CACHE_REL, 0)).value;
    if (cached != null) {
      return { ...cached, stale: true, fetchedAt: cached.fetchedAt, source: SOURCE, error: err.message };
    }
    throw err;
  }
}
