// 哈基金 · 基金池（漏斗：全市场排名 → 硬过滤 → 观察池 → 指标/风险门槛 → 候选池 → 推荐池）
//
// 契约：docs/contracts.md §8 ——
//   export async function buildPool(config, deps) -> PoolSnapshot
//   deps = { fetchRanking, fetchFundInfo, fetchNav, fetchMacro, isTradingDay,
//            fetchEtfList, fetchEtfHistory }（后两个可选，来自 service.poolDeps）
//
// 容错约定：
//  - 数据源可能返回契约扁平结构，也可能返回 SourceResult={data,asOf,...}，这里统一 unwrap；
//  - 单只基金取数/校验失败不抛异常，只计入 rejected（最多采样 100 条）与 warnings；
//  - 只有「排名数据整体缺失/为空」这种无法构建池子的情况才抛错（带 code）。
//  - 支持 deps.rankSnapshot / deps.rankRows / deps.fundInfoMap / deps.navMap 注入（离线测试/缓存）。

import { CATEGORIES } from './constants.mjs';
import { normalizeConfig, getRiskTier } from './config.mjs';
import { today } from './calendar.mjs';
import { computeIndicators, maxDrawdown, returnsOver } from './indicators.mjs';
import { normalizeCrossSection, rankAndPick, scoreFund } from './score.mjs';
import { buildPortfolio } from './portfolio.mjs';

const BAR_RETURN_MAP = { w1: 5, m1: 21, m3: 63, m6: 126, y1: 250, y2: 500, y3: 750 };
const REJECTED_SAMPLE_LIMIT = 100;
const DEFAULT_CONCURRENCY = 4;
const MIN_BARS = 60; // 计算 60 日指标/回撤门槛所需的最少净值点数
const ETF_HISTORY_LIMIT = 40;
const ETF_HISTORY_DAYS = 750;
const GATE_RETURN_KEYS = ['momentum', 'trend', 'riskAdjusted', 'drawdown'];
// m00287：回撤门槛以「近期回撤」为主，3 年回撤仅作极端波动的软约束；
// 观察池候选改为「类别配额 + 混合收益排序」，避免 2023-2024 熊市的 3 年回撤把权益类一刀切。
const NEAR_DRAWDOWN_BARS = 250; // 近期回撤窗口（约 1 年）
const DETAIL_POOL_DEFAULT = 260; // 送进 detail 阶段的候选总数上限（可用 config.pool.detailPoolSize 覆盖）
const DETAIL_QUOTA_REFERENCE_LONG = 200; // 配额基准：longListSize=200 时 equity/index/bond = 120/60/40
const CATEGORY_DETAIL_QUOTA = { equity: 120, index: 60, bond: 40 };
// m00390：候选池 shortList 也要有类别配额，否则 ETF 会被权益类按收益挤出（/pool?category=etf 为空）。
const SHORTLIST_QUOTA_REFERENCE = 40;
const SHORTLIST_QUOTA = { equity: 20, index: 8, bond: 5, etf: 7 };

function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

/** 线性插值分位数（与回测脚本同一口径：先过滤空值，再 (n-1)*q 插值）。 */
function quantile(values, q) {
  const v = values.filter((x) => x !== null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const pos = (v.length - 1) * clamp(q, 0, 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

function formatReasonPct(v) {
  return `${(v * 100).toFixed(1)}%`;
}

/**
 * 近期回撤（约近 1 年，最多 250 个净值点，正值幅度）。
 * 优先级：指标里的 maxDrawdown1y → maxDrawdown → 由 series.adjNav 现算 → 最后退回 maxDrawdownY3。
 * 注：契约 §7 的 Indicators 字段保持严格，不新增字段，所以缺 maxDrawdown1y 时从序列计算。
 */
function nearDrawdown(indicators) {
  const direct = toNum(indicators?.risk?.maxDrawdown1y) ?? toNum(indicators?.risk?.maxDrawdown);
  if (direct !== null) return direct;
  const series = indicators?.series?.adjNav;
  if (Array.isArray(series) && series.length >= 2) {
    const dd = maxDrawdown(series.slice(-NEAR_DRAWDOWN_BARS));
    const max = toNum(dd?.max);
    if (max !== null) return max;
  }
  return toNum(indicators?.risk?.maxDrawdownY3);
}

/**
 * 回撤门槛（m00287 口径）：
 *  - 硬门槛看「近期回撤」> gateMaxDD；
 *  - 3 年回撤只作软约束：仅当近期回撤超门槛且 3 年回撤 > gateMaxDD×2.5 时拒绝；
 *  - 其余通过（不额外标注）。
 */
function drawdownGate(indicators, gateMaxDD) {
  const near = nearDrawdown(indicators);
  const mdd3 = toNum(indicators?.risk?.maxDrawdownY3);
  const nearExceeds = near !== null && near > gateMaxDD;
  const extreme3y = mdd3 !== null && mdd3 > gateMaxDD * 2.5;
  if (nearExceeds && extreme3y) {
    return {
      pass: false,
      reason: `近 1 年最大回撤 ${formatReasonPct(near)}（近 3 年 ${formatReasonPct(mdd3)}）超过风险门槛 ${formatReasonPct(gateMaxDD)}`,
    };
  }
  return { pass: true, near, mdd3 };
}

/** 解包 SourceResult（{data,...}）与 {ok:false,error}；失败时抛错。 */
function unwrapPayload(res) {
  if (!res || typeof res !== 'object') return res;
  if (res.ok === false) {
    const err = res.error;
    throw new Error(
      typeof err === 'string' ? err : err?.message || err?.code || '数据源返回失败',
    );
  }
  if (res.data !== undefined && res.data !== null) return res.data;
  return res;
}

/** 宽松解包：只取 data，不抛错（用于容错路径）。 */
function unwrapMaybe(res) {
  if (!res || typeof res !== 'object') return res;
  return res.data !== undefined && res.data !== null ? res.data : res;
}

/** 固定并发度的 map（保持输出顺序）。 */
async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const size = Math.max(1, Math.min(Math.round(limit) || 1, list.length || 1));
  const results = new Array(list.length);
  let cursor = 0;
  const workers = Array.from({ length: size }, async () => {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(list[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// 分类 / 年限
// ---------------------------------------------------------------------------

/**
 * 基金类型 → 四类之一（equity|index|bond|etf），无法归入 v0.1 范围返回 null。
 * 兼容入参 (typeString, row) 或 (row)；row.category 已合法时优先。
 */
export function classifyCategory(type, row = {}) {
  const rowObj = type && typeof type === 'object' ? type : row && typeof row === 'object' ? row : {};
  let text = type && typeof type === 'object' ? rowObj.type : type;
  const explicit = rowObj.category;
  if (CATEGORIES.includes(explicit)) return explicit;
  if (rowObj.secid) return 'etf';
  text = String(text ?? rowObj.type ?? '').trim();
  if (!text) return null;
  const s = text.toLowerCase().replace(/\s+/g, '').replace(/[（）()]/g, '');
  // v0.1 不纳入：QDII / 海外 / 黄金商品 / REITs / FOF
  if (/qdii|海外|港股|香港|美股|美国|黄金|商品|reits?|房地产信托|fof/.test(s)) return null;
  // ETF 联接是场外指数基金，归 index（必须先于 ETF 判断）
  if (/联接/.test(s)) return 'index';
  if (/etf/.test(s)) return 'etf';
  if (/货币|债券|固收|纯债|短债|中短债|理财/.test(s)) return 'bond';
  if (/指数|指增/.test(s)) return 'index';
  if (/股票|混合|偏股|灵活配置|平衡|成长|价值/.test(s)) return 'equity';
  return null;
}

/** 两个日期之间的年数（refDate 缺省用当前时间）；无法解析返回 null。 */
export function yearsSince(date, refDate) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const start = Date.parse(`${date}T00:00:00Z`);
  const ref =
    typeof refDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(refDate)
      ? Date.parse(`${refDate}T00:00:00Z`)
      : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(ref) || ref < start) return null;
  return (ref - start) / (365.25 * 86400e3);
}

// ---------------------------------------------------------------------------
// 数据整备
// ---------------------------------------------------------------------------

function normalizeRankRow(row) {
  if (!row || typeof row !== 'object') return null;
  const raw = String(row.code ?? row.fundCode ?? '').trim();
  const code = raw.replace(/\D/g, '').slice(0, 6);
  if (!/^\d{6}$/.test(code)) return null;
  return { ...row, code };
}

function extractPoints(nav) {
  const container = nav && typeof nav === 'object' ? nav : {};
  const raw = Array.isArray(container.points)
    ? container.points
    : Array.isArray(nav)
      ? nav
      : Array.isArray(container.list)
        ? container.list
        : [];
  const out = [];
  for (const p of raw) {
    if (!p || typeof p !== 'object') continue;
    const date = typeof p.date === 'string' ? p.date : p.navDate;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const navV = toNum(p.nav) ?? toNum(p.unitNav) ?? toNum(p.close);
    const adjV = toNum(p.adjNav) ?? toNum(p.adj) ?? toNum(p.close);
    const accV = toNum(p.accNav) ?? toNum(p.acc) ?? navV;
    if (!(navV > 0) && !(adjV > 0)) continue;
    out.push({
      date,
      nav: navV > 0 ? navV : adjV,
      adjNav: adjV > 0 ? adjV : navV,
      accNav: accV > 0 ? accV : navV > 0 ? navV : adjV,
      equityReturn: toNum(p.equityReturn),
    });
  }
  return out;
}

/** 从净值点列推导 w1/m1/m3/m6/y1/y2/y3（复权收益）。 */
function returnsFromPoints(points) {
  const values = (Array.isArray(points) ? points : [])
    .map((p) => toNum(p.adjNav) ?? toNum(p.nav))
    .filter((v) => v !== null && v > 0);
  const out = {};
  for (const [key, bars] of Object.entries(BAR_RETURN_MAP)) out[key] = returnsOver(values, bars);
  return out;
}

function buildTags(entry, indicators, category) {
  const tags = [];
  if (category === 'etf') tags.push('场内 ETF');
  else if (category === 'index') tags.push('指数');
  else if (category === 'bond') tags.push('固收');
  else if (category === 'equity') tags.push('主动权益');
  const sharpe = toNum(indicators?.risk?.sharpe);
  if (sharpe !== null && sharpe >= 1) tags.push('夏普≥1');
  const dd60 = toNum(indicators?.drawdown?.max60);
  if (dd60 !== null && dd60 <= 0.08) tags.push('低回撤');
  const r60 = toNum(indicators?.returns?.r60);
  if (r60 !== null && r60 >= 0.1) tags.push('近60日强势');
  const scale = toNum(entry.scaleYi);
  if (scale !== null && scale >= 2 && scale <= 200) tags.push('规模适中');
  const buyRate = toNum(entry.fees?.buyRate);
  if (buyRate !== null && buyRate <= 0.0015) tags.push('低费率');
  return tags.slice(0, 6);
}

/**
 * 组装 PoolEntry（§8 字段全集）。
 * opts = { row, info, indicators, points, config, category }
 */
export function buildPoolEntry({ row = {}, info = {}, indicators = null, points = [], config = {}, category } = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const cat = CATEGORIES.includes(category) ? category : classifyCategory(info.type || row.type, row);
  const cleanPoints = (Array.isArray(points) ? points : []).filter(
    (p) => p && typeof p === 'object' && typeof p.date === 'string',
  );
  const last = cleanPoints[cleanPoints.length - 1] || {};
  const rankReturns = row.returns && typeof row.returns === 'object' ? row.returns : {};
  const pointReturns = returnsFromPoints(cleanPoints);
  const returns = {};
  for (const key of Object.keys(BAR_RETURN_MAP)) {
    returns[key] = toNum(rankReturns[key]) ?? pointReturns[key] ?? null;
  }
  const paper = cfg.paper && typeof cfg.paper === 'object' ? cfg.paper : {};
  const redeem = paper.redeemFee && typeof paper.redeemFee === 'object' ? paper.redeemFee : {};
  const infoFees = info.fees && typeof info.fees === 'object' ? info.fees : {};
  const etfFee = paper.etfFee && typeof paper.etfFee === 'object' ? paper.etfFee : {};
  const fees =
    cat === 'etf'
      ? {
          buyRate: toNum(infoFees.buyRate) ?? toNum(etfFee.rate) ?? null,
          sourceRate: toNum(infoFees.sourceRate) ?? toNum(etfFee.rate) ?? null,
          redeemLt7d: toNum(infoFees.redeemLt7d) ?? toNum(redeem.lt7d) ?? 0.015,
          redeemLt1y: toNum(infoFees.redeemLt1y) ?? toNum(redeem.lt1y) ?? 0.005,
          redeemGe1y: toNum(infoFees.redeemGe1y) ?? toNum(redeem.ge1y) ?? 0,
        }
      : {
          buyRate: toNum(infoFees.buyRate) ?? toNum(row.fee) ?? null,
          sourceRate: toNum(infoFees.sourceRate) ?? toNum(row.sourceRate) ?? null,
          redeemLt7d: toNum(infoFees.redeemLt7d) ?? toNum(redeem.lt7d) ?? 0.015,
          redeemLt1y: toNum(infoFees.redeemLt1y) ?? toNum(redeem.lt1y) ?? 0.005,
          redeemGe1y: toNum(infoFees.redeemGe1y) ?? toNum(redeem.ge1y) ?? 0,
        };
  const entry = {
    code: String(row.code ?? info.code ?? ''),
    name: String(info.name ?? row.name ?? ''),
    pinyin: String(row.pinyin ?? info.pinyin ?? ''),
    type: String(info.type ?? row.type ?? ''),
    category: cat ?? null,
    secid: cat === 'etf' ? String(row.secid ?? info.secid ?? '') || null : null,
    scaleYi: toNum(info.scaleYi) ?? toNum(row.scaleYi),
    riskLevel: toNum(info.riskLevel) ?? toNum(row.riskLevel),
    manager: info.manager ?? null,
    establishDate: info.establishDate ?? row.establishDate ?? null,
    buyable: info.buyable !== false && row.buyable !== false,
    minBuyYuan: toNum(info.minBuyYuan) ?? toNum(cfg.pool?.minBuyYuan) ?? 100,
    fees,
    navDate: last.date ?? info.navDate ?? row.date ?? null,
    nav: toNum(last.nav) ?? toNum(row.nav),
    accNav: toNum(last.accNav) ?? toNum(row.accNav),
    returns,
    indicators: indicators || null,
    score: null, // 仅候选池/推荐池会被打分（shortList/topList）
    tags: [],
  };
  entry.tags = buildTags(entry, indicators, cat);
  return entry;
}

// ---------------------------------------------------------------------------
// 排名 / 宏观
// ---------------------------------------------------------------------------

async function resolveRanking(deps) {
  let snapshot = deps.rankSnapshot ?? deps.ranking ?? null;
  if (snapshot == null && Array.isArray(deps.rankRows)) snapshot = { rows: deps.rankRows };
  if (snapshot == null && typeof deps.fetchRanking === 'function') {
    try {
      snapshot = await deps.fetchRanking();
    } catch (error) {
      throw Object.assign(new Error(`获取基金排名失败：${error?.message || error}`), { code: 'RANKING_FAILED' });
    }
  }
  if (snapshot == null) {
    throw Object.assign(new Error('缺少排名数据：deps.fetchRanking / deps.rankSnapshot 均不可用'), {
      code: 'NO_RANKING',
    });
  }
  const data = unwrapMaybe(snapshot);
  let rows = [];
  if (Array.isArray(data)) rows = data;
  else if (Array.isArray(data?.rows)) rows = data.rows;
  else if (Array.isArray(snapshot?.rows) && data !== snapshot) rows = snapshot.rows;
  const asOf = data?.asOf ?? snapshot?.asOf ?? null;
  return { rows, asOf };
}

async function resolveMacro(deps, fallbackAsOf) {
  const neutral = (extra = {}) => ({
    state: 'neutral',
    indicators: {},
    signals: [],
    asOf: fallbackAsOf ?? null,
    ...extra,
  });
  let raw = deps.macro ?? null;
  if (raw == null && typeof deps.fetchMacro === 'function') {
    try {
      raw = await deps.fetchMacro();
    } catch (error) {
      return neutral({ note: `宏观数据获取失败：${error?.message || error}` });
    }
  }
  const m = unwrapMaybe(raw);
  if (!m || typeof m !== 'object' || !['easing', 'neutral', 'tightening'].includes(m.state)) {
    return neutral({ note: '宏观数据缺失，按中性处理' });
  }
  return {
    state: m.state,
    indicators: m.indicators && typeof m.indicators === 'object' ? m.indicators : {},
    signals: Array.isArray(m.signals) ? m.signals.filter((s) => typeof s === 'string').slice(0, 12) : [],
    asOf: m.asOf ?? fallbackAsOf ?? null,
  };
}

// ---------------------------------------------------------------------------
// 场内 ETF 分支
// ---------------------------------------------------------------------------

async function buildEtfCandidates(cfg, deps, ctx) {
  if (typeof deps.fetchEtfList !== 'function') {
    ctx.warnings.push('未提供 ETF 列表数据源，跳过场内 ETF');
    return [];
  }
  let listing;
  try {
    listing = unwrapPayload(await deps.fetchEtfList());
  } catch (error) {
    ctx.warnings.push(`ETF 列表获取失败：${error?.message || error}`);
    return [];
  }
  const rows = Array.isArray(listing)
    ? listing
    : Array.isArray(listing?.rows)
      ? listing.rows
      : [];
  const candidates = rows
    .map((row) => ({
      ...row,
      code: String(row?.code ?? '').trim(),
      amount: toNum(row?.amount) ?? 0,
    }))
    .filter((row) => /^\d{6}$/.test(row.code));
  if (!candidates.length) return [];
  if (typeof deps.fetchEtfHistory !== 'function') {
    ctx.warnings.push('未提供 ETF 历史行情数据源，跳过场内 ETF');
    return [];
  }
  const limit = Math.max(1, Math.round(toNum(deps.etfLimit) ?? ETF_HISTORY_LIMIT));
  const top = candidates.sort((a, b) => b.amount - a.amount).slice(0, limit);
  const results = await mapLimit(top, ctx.concurrency, async (row) => {
    try {
      const history = unwrapPayload(await deps.fetchEtfHistory(row.secid, { days: ETF_HISTORY_DAYS }));
      const rawPoints = Array.isArray(history?.points) ? history.points : [];
      const points = [];
      for (const p of rawPoints) {
        if (!p || typeof p !== 'object') continue;
        const close = toNum(p.close) ?? toNum(p.nav);
        if (typeof p.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.date) || !(close > 0)) continue;
        points.push({ date: p.date, nav: close, adjNav: close, accNav: close });
      }
      if (points.length < MIN_BARS) {
        ctx.pushRejected(row.code, row.name, `ETF 历史行情不足 ${MIN_BARS} 个点`);
        return null;
      }
      const indicators = computeIndicators(points);
      const gate = drawdownGate(indicators, ctx.gateMaxDD);
      if (!gate.pass) {
        ctx.pushRejected(row.code, row.name, gate.reason);
        return null;
      }
      return buildPoolEntry({
        row: { ...row, returns: returnsFromPoints(points) },
        info: { code: row.code, name: row.name, type: 'ETF', buyable: true },
        indicators,
        points,
        config: cfg,
        category: 'etf',
      });
    } catch (error) {
      ctx.warnings.push(`ETF ${row.code} 行情获取失败：${error?.message || error}`);
      return null;
    }
  });
  return results.filter(Boolean);
}

// ---------------------------------------------------------------------------
// buildPool
// ---------------------------------------------------------------------------

/**
 * 构建基金池快照。config 为完整配置（内部会 normalizeConfig），deps 见文件头。
 * @returns {Promise<object>} PoolSnapshot（§8）
 */
export async function buildPool(config, deps = {}) {
  const cfg = normalizeConfig(config);
  const d = deps && typeof deps === 'object' ? deps : {};
  const poolCfg = cfg.pool || {};
  const categories = poolCfg.categories || {};
  const tier = getRiskTier(cfg.risk?.tier);
  const gateMaxDD = toNum(tier.gateMaxDD) ?? 0.225;
  const concurrency = Math.max(1, Math.min(8, Math.round(toNum(d.concurrency) ?? DEFAULT_CONCURRENCY)));
  const rejected = [];
  const warnings = [];
  const pushRejected = (code, name, reason) => {
    if (rejected.length < REJECTED_SAMPLE_LIMIT) {
      rejected.push({ code: String(code ?? ''), name: String(name ?? ''), reason: String(reason) });
    }
  };

  // --- 阶段 0：全市场排名 ---
  const ranking = await resolveRanking(d);
  const seen = new Set();
  const rows = [];
  for (const raw of ranking.rows) {
    const row = normalizeRankRow(raw);
    if (!row || seen.has(row.code)) continue;
    seen.add(row.code);
    rows.push(row);
  }
  if (!rows.length) {
    throw Object.assign(new Error('排名数据为空，无法构建基金池'), { code: 'EMPTY_UNIVERSE' });
  }
  const universe = rows.length;

  // --- 阶段 A：便宜硬过滤（类别 / 类别开关 / 申购状态）---
  const cheap = [];
  for (const row of rows) {
    const category = classifyCategory(row.type, row);
    if (!category) continue; // 非目标类型（QDII/货币/黄金等）不采样，避免 2 万条刷屏
    if (categories[category] === false) continue;
    if (row.buyable === false) continue;
    // 场内 ETF 统一走 fetchEtfList / fetchEtfHistory 分支（行情字段与场外不同）；
    // 没有 ETF 数据源时也跳过，避免用场外净值接口误判场内基金。
    if (category === 'etf') continue;
    cheap.push({ ...row, category });
  }
  const afterHardFilter = cheap.length;
  if (!afterHardFilter) {
    warnings.push('硬过滤后没有可分析基金：请检查类别开关与排名数据');
  }

  // --- 阶段 B：类别配额 + 混合收益排序，决定送进 detail 的候选（不再是单一「近 1 年收益 topN」）---
  const rankSort = (a, b) => {
    const ra = toNum(a.returns?.y1) ?? toNum(a.returns?.m6) ?? toNum(a.returns?.m3) ?? -Infinity;
    const rb = toNum(b.returns?.y1) ?? toNum(b.returns?.m6) ?? toNum(b.returns?.m3) ?? -Infinity;
    if (ra !== rb) return rb - ra;
    return String(a.code).localeCompare(String(b.code));
  };
  const longListSize = Math.max(1, Math.round(toNum(poolCfg.longListSize) ?? 200));
  const detailLimit = Math.max(1, Math.round(toNum(poolCfg.detailPoolSize) ?? DETAIL_POOL_DEFAULT));
  // 混合收益分：0.6×近 1 年 + 0.4×近 3 年；缺失时用 6 月/3 月、2 年兜底
  const mixedScore = (row) => {
    const near = toNum(row.returns?.y1) ?? toNum(row.returns?.m6) ?? toNum(row.returns?.m3);
    const long =
      toNum(row.returns?.y3) ??
      toNum(row.returns?.y2) ??
      toNum(row.returns?.y1) ??
      toNum(row.returns?.m6) ??
      toNum(row.returns?.m3);
    if (near === null && long === null) return -Infinity;
    if (near === null) return long;
    if (long === null) return near;
    return 0.6 * near + 0.4 * long;
  };
  const mixedSort = (a, b) => {
    const sa = mixedScore(a);
    const sb = mixedScore(b);
    if (sa !== sb) return sb - sa;
    return String(a.code).localeCompare(String(b.code));
  };
  // 类别配额（longListSize 小于基准时等比收缩；detail 预算不足时按比例收缩，每类至少 1 只）
  const quotaScale = Math.min(1, longListSize / DETAIL_QUOTA_REFERENCE_LONG);
  const quotas = {};
  let quotaTotal = 0;
  for (const cat of ['equity', 'index', 'bond']) {
    quotas[cat] = Math.max(1, Math.round((CATEGORY_DETAIL_QUOTA[cat] ?? 0) * quotaScale));
    quotaTotal += quotas[cat];
  }
  if (quotaTotal > detailLimit) {
    const ratio = detailLimit / quotaTotal;
    for (const cat of ['equity', 'index', 'bond']) {
      quotas[cat] = Math.max(detailLimit >= 3 ? 1 : 0, Math.floor(quotas[cat] * ratio));
    }
    let sum = Object.values(quotas).reduce((a, b) => a + b, 0);
    while (sum > detailLimit) {
      const cat = ['equity', 'index', 'bond'].reduce((best, c) => (quotas[c] > quotas[best] ? c : best), 'equity');
      if (quotas[cat] <= 1) break;
      quotas[cat] -= 1;
      sum -= 1;
    }
  }
  const byCategory = new Map();
  for (const row of cheap) {
    if (!byCategory.has(row.category)) byCategory.set(row.category, []);
    byCategory.get(row.category).push(row);
  }
  const detailRows = [];
  const pickedCodes = new Set();
  for (const cat of ['equity', 'index', 'bond']) {
    const bucket = (byCategory.get(cat) || []).slice().sort(mixedSort);
    for (const row of bucket.slice(0, quotas[cat])) {
      detailRows.push(row);
      pickedCodes.add(row.code);
    }
  }
  // 配额之外仍有预算时，用全局混合排序补足（不挤占已选类别）
  if (detailRows.length < detailLimit) {
    const rest = cheap.filter((row) => !pickedCodes.has(row.code)).sort(mixedSort);
    for (const row of rest) {
      if (detailRows.length >= detailLimit) break;
      detailRows.push(row);
      pickedCodes.add(row.code);
    }
  }
  detailRows.sort(mixedSort);

  // --- 阶段 C：抓 info + nav，校验成立年限/规模/申购/净值历史/回撤门槛 ---
  const minAge = toNum(poolCfg.minAgeYears) ?? 3;
  const minSize = toNum(poolCfg.minSizeYi) ?? 2;
  const maxSize = toNum(poolCfg.maxSizeYi) ?? 500;
  const detailResults = await mapLimit(detailRows, concurrency, async (row) => {
    try {
      const infoRaw =
        d.fundInfoMap?.[row.code] ??
        d.infoMap?.[row.code] ??
        d.fundInfo?.[row.code] ??
        undefined;
      const navRaw = d.navMap?.[row.code] ?? d.nav?.[row.code] ?? undefined;
      const info =
        infoRaw !== undefined
          ? unwrapMaybe(infoRaw)
          : typeof d.fetchFundInfo === 'function'
            ? unwrapPayload(await d.fetchFundInfo(row.code))
            : null;
      const nav =
        navRaw !== undefined
          ? unwrapMaybe(navRaw)
          : typeof d.fetchNav === 'function'
            ? unwrapPayload(await d.fetchNav(row.code))
            : null;
      return { row, info, nav };
    } catch (error) {
      return { row, error: error?.message || String(error) };
    }
  });

  const passed = [];
  for (const item of detailResults) {
    const { row } = item;
    const name = item.info?.name ?? row.name ?? row.code;
    if (item.error) {
      pushRejected(row.code, name, `数据获取失败：${item.error}`);
      continue;
    }
    const info = item.info;
    if (!info || typeof info !== 'object' || !(info.name || info.code)) {
      pushRejected(row.code, name, '缺少基金信息');
      continue;
    }
    const establishDate = info.establishDate ?? row.establishDate ?? null;
    const age = yearsSince(establishDate);
    if (age === null) {
      pushRejected(row.code, name, '缺少成立日期');
      continue;
    }
    if (age < minAge - 1e-9) {
      pushRejected(row.code, name, `成立不足 ${minAge} 年`);
      continue;
    }
    const scale = toNum(info.scaleYi);
    if (scale === null) {
      pushRejected(row.code, name, '缺少规模数据');
      continue;
    }
    if (scale < minSize) {
      pushRejected(row.code, name, `规模 ${scale.toFixed(1)} 亿低于下限 ${minSize} 亿`);
      continue;
    }
    if (scale > maxSize) {
      pushRejected(row.code, name, `规模 ${scale.toFixed(1)} 亿超过上限 ${maxSize} 亿`);
      continue;
    }
    if (info.buyable === false || row.buyable === false) {
      pushRejected(row.code, name, '暂停申购');
      continue;
    }
    const points = extractPoints(item.nav);
    if (points.length < MIN_BARS) {
      pushRejected(row.code, name, `净值历史不足 ${MIN_BARS} 个交易日`);
      continue;
    }
    const indicators = computeIndicators(points);
    const gate = drawdownGate(indicators, gateMaxDD);
    if (!gate.pass) {
      pushRejected(row.code, name, gate.reason);
      continue;
    }
    passed.push(buildPoolEntry({ row, info, indicators, points, config: cfg, category: row.category }));
  }

  // --- 场内 ETF 分支（可选）---
  let etfEntries = [];
  if (categories.etf !== false) {
    try {
      etfEntries = await buildEtfCandidates(cfg, d, { gateMaxDD, concurrency, pushRejected, warnings });
    } catch (error) {
      warnings.push(`ETF 分支处理失败：${error?.message || error}`);
    }
  }

  // --- 观察池 longList：按近 1 年收益排序截断（页面观察用；full 模式下不参与选品）---
  const allEntries = [...passed, ...etfEntries].sort(rankSort);
  const longList = allEntries.slice(0, longListSize);

  // --- 候选池 shortList：类别配额 + 类内收益/夏普排序（m00390），避免 ETF 被权益类全局挤出 ---
  const shortSort = (a, b) => {
    const ra = toNum(a.returns?.y1) ?? toNum(a.returns?.m6) ?? 0;
    const rb = toNum(b.returns?.y1) ?? toNum(b.returns?.m6) ?? 0;
    if (ra !== rb) return rb - ra;
    const sa = toNum(a.indicators?.risk?.sharpe) ?? -Infinity;
    const sb = toNum(b.indicators?.risk?.sharpe) ?? -Infinity;
    if (sa !== sb) return sb - sa;
    return String(a.code).localeCompare(String(b.code));
  };
  const shortListSize = Math.max(1, Math.round(toNum(poolCfg.shortListSize) ?? 40));
  const enabledCategories = CATEGORIES.filter((cat) => categories[cat] !== false);
  // 配额按 shortListSize/40 等比缩放，启用类别每类至少 1 只
  const shortQuotas = {};
  let shortQuotaSum = 0;
  for (const cat of enabledCategories) {
    shortQuotas[cat] = Math.max(1, Math.round((SHORTLIST_QUOTA[cat] ?? 1) * (shortListSize / SHORTLIST_QUOTA_REFERENCE)));
    shortQuotaSum += shortQuotas[cat];
  }
  // 预算不足时从配额最大的类别开始收缩（保持每类至少 1）
  while (shortQuotaSum > shortListSize) {
    const shrunk = enabledCategories
      .filter((cat) => shortQuotas[cat] > 1)
      .sort((a, b) => shortQuotas[b] - shortQuotas[a]);
    if (!shrunk.length) break;
    shortQuotas[shrunk[0]] -= 1;
    shortQuotaSum -= 1;
  }
  const entriesByCategory = new Map();
  for (const entry of allEntries) {
    if (!entriesByCategory.has(entry.category)) entriesByCategory.set(entry.category, []);
    entriesByCategory.get(entry.category).push(entry);
  }
  const shortPicked = [];
  const shortPickedCodes = new Set();
  for (const cat of CATEGORIES) {
    if (categories[cat] === false) continue;
    const quota = shortQuotas[cat] ?? 0;
    if (!quota) continue;
    const bucket = (entriesByCategory.get(cat) || []).slice().sort(shortSort);
    for (const entry of bucket.slice(0, quota)) {
      shortPicked.push(entry);
      shortPickedCodes.add(entry.code);
    }
  }
  // 某些类别数量不足时，用其它类别按全局排序补满
  if (shortPicked.length < shortListSize) {
    for (const entry of allEntries.slice().sort(shortSort)) {
      if (shortPicked.length >= shortListSize) break;
      if (shortPickedCodes.has(entry.code)) continue;
      shortPicked.push(entry);
      shortPickedCodes.add(entry.code);
    }
  }
  const shortListBase = shortPicked.slice(0, shortListSize).sort(shortSort);

  // --- 宏观 ---
  const lastNavDate = longList[0]?.navDate ?? shortListBase[0]?.navDate ?? null;
  const macro = await resolveMacro(d, ranking.asOf ?? lastNavDate);
  const scoreCfg = { ...cfg, macro };

  // --- 横向归一化 + 评分 + 推荐池 topList ---
  // full：过闸后全池打分（不再按近 1 年收益预筛）→ 反追高 → 同族去重/同主题上限 → 取前 N
  // legacy：旧逻辑（长/短名单 → 短名单打分 → 类别保底），保留可回切
  const selCfg = cfg.selection && typeof cfg.selection === 'object' ? cfg.selection : {};
  const selectionMode = selCfg.mode === 'legacy' ? 'legacy' : 'full';
  let shortList;
  let topList;
  let selectionStats;
  let portfolioCandidates = null;

  if (selectionMode === 'full') {
    const normalizedAll = normalizeCrossSection(allEntries, GATE_RETURN_KEYS, { horizon: cfg.horizon });
    const scoredByCode = (a, b) => {
      const dt = b.score.total - a.score.total;
      if (dt !== 0) return dt;
      return String(a.code).localeCompare(String(b.code));
    };
    const scoredPool = normalizedAll
      .map((entry) => ({ ...entry, score: scoreFund(entry, scoreCfg) }))
      .sort(scoredByCode);
    shortList = scoredPool.slice(0, shortListSize);

    let candidates = scoredPool;
    let antiChaseCut = null;
    let antiChaseDropped = 0;
    if (selCfg.antiChase?.enabled) {
      const r60s = scoredPool.map((e) => toNum(e.indicators?.returns?.r60)).filter((v) => v !== null);
      if (r60s.length >= 20) {
        antiChaseCut = quantile(r60s, toNum(selCfg.antiChase.quantile) ?? 0.9);
        const kept = candidates.filter((e) => {
          const r = toNum(e.indicators?.returns?.r60);
          return r === null || r <= antiChaseCut;
        });
        antiChaseDropped = candidates.length - kept.length;
        candidates = kept;
      }
    }

    topList = rankAndPick(candidates, scoreCfg, {
      reserveCategories: false,
      dedupeFamilies: selCfg.dedupe?.family !== false,
      themeCap: toNum(selCfg.dedupe?.themeCap) ?? 0,
    });
    portfolioCandidates = candidates;
    selectionStats = {
      mode: 'full',
      scoredPool: scoredPool.length,
      antiChase: {
        enabled: Boolean(selCfg.antiChase?.enabled),
        cut: antiChaseCut === null ? null : Math.round(antiChaseCut * 10000) / 10000,
        dropped: antiChaseDropped,
      },
      dedupe: { family: selCfg.dedupe?.family !== false, themeCap: toNum(selCfg.dedupe?.themeCap) ?? 0 },
    };
  } else {
    const normalized = normalizeCrossSection(shortListBase, GATE_RETURN_KEYS, { horizon: cfg.horizon });
    shortList = normalized.map((entry) => ({ ...entry, score: scoreFund(entry, scoreCfg) }));
    topList = rankAndPick(shortList, scoreCfg);
    selectionStats = { mode: 'legacy', scoredPool: shortList.length };
    portfolioCandidates = shortList;
  }

  // --- 组合层（可选）：给选出的标的分配目标仓位 ---
  let portfolio = null;
  const allocCfg = selCfg.allocation;
  if (allocCfg?.enabled && portfolioCandidates?.length) {
    portfolio = buildPortfolio({ scored: portfolioCandidates, config: cfg, macro });
    if (Array.isArray(portfolio.warnings)) warnings.push(...portfolio.warnings);
  }
  // 组合层启用时，推荐榜直接等于组合成分（按袖与权重排序），避免出现
  // 「榜上有它但组合里没有、仓位却按单只上限给」的不一致。
  if (portfolio && portfolio.sleeves?.length) {
    const byCodeEntries = new Map(portfolioCandidates.map((e) => [String(e.code), e]));
    const ordered = [];
    for (const sleeve of portfolio.sleeves) {
      for (const pick of sleeve.picks) {
        const entry = byCodeEntries.get(String(pick.code));
        if (entry) ordered.push({ ...entry, sleeve: sleeve.key, portfolioWeight: pick.weight });
      }
    }
    if (ordered.length) topList = ordered;
  }
  if (selectionStats && selectionStats.mode === 'full') {
    selectionStats.allocation = portfolio
      ? {
          enabled: true,
          targets: portfolio.targets,
          cash: portfolio.cashWeight,
          brake: portfolio.brake,
        }
      : { enabled: false };
  }

  const tradeDate =
    d.tradeDate ?? ranking.asOf ?? shortList.find((e) => e.navDate)?.navDate ?? today();

  return {
    builtAt: new Date().toISOString(),
    tradeDate: String(tradeDate),
    params: poolCfg,
    stats: {
      universe,
      afterHardFilter,
      longList: longList.length,
      shortList: shortList.length,
      topList: topList.length,
      selection: selectionStats,
    },
    longList,
    shortList,
    topList,
    portfolio,
    rejected,
    macro,
    warnings,
  };
}

export default { buildPool, classifyCategory, buildPoolEntry, yearsSince };
