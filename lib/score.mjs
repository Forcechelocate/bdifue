// 哈基金 · 评分（纯函数）
//
// 契约：docs/contracts.md §9 ——
//   normalizeCrossSection(entries, factorKeys) -> entries（附加百分位 0~100，缺失 50）
//   scoreFund(entry, config) -> {total, parts, reasons}
//   rankAndPick(scoredEntries, config) -> Recommendation[]（按 total 降序、分类别保底）
//
// 口径：
//  - 分项键固定为 constants.SCORE_PARTS = ['momentum','trend','riskAdjusted','drawdown','quality','macro']。
//  - 权重来自 config.weights（百分数，和为 100）；没有时用 getWeights(risk.tier)（小数，和为 1）。
//    两种形态统一归一化成小数权重，总分 = Σ(wᵢ × 分项ᵢ) ∈ [0,100]。
//  - 若 entry.percentiles 里有某分项的截面百分位（由 buildPool 预先 normalizeCrossSection），
//    则该分项直接用百分位，保证同一批基金横向可比；单基金页面无 percentiles 时用固定映射。
//  - 缺失指标：分项记中性 50 分，并在 reasons 里注明「缺失」。
//  - 分项四舍五入到整数；总分保留 1 位小数。

import { SCORE_PARTS, HORIZONS, CATEGORIES } from './constants.mjs';
import { getWeights } from './config.mjs';

function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function round1(v) {
  const n = toNum(v);
  return n === null ? null : Math.round(n * 10) / 10;
}

function roundPart(v) {
  const n = toNum(v);
  return n === null ? 50 : clamp(Math.round(n), 0, 100);
}

function fmtPct(v, digits = 1) {
  const n = toNum(v);
  return n === null ? '—' : `${(n * 100).toFixed(digits)}%`;
}

function fmtNum(v, digits = 2) {
  const n = toNum(v);
  return n === null ? '—' : n.toFixed(digits);
}

/** 计算两只日期（YYYY-MM-DD）之间的年数；无法解析返回 null。 */
export function yearsBetween(from, to) {
  if (typeof from !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(from)) return null;
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = typeof to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(to) ? Date.parse(`${to}T00:00:00Z`) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return (end - start) / (365.25 * 86400e3);
}

/**
 * 权重归一化为小数（和为 1）。支持 config.weights 的百分数（25）与
 * getWeights() 的小数（0.25）两种形态；全 0/缺失时回退 mid 档权重。
 */
export function weightsOf(config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  let source = cfg.weights;
  const sum = () => SCORE_PARTS.reduce((s, k) => s + Math.max(0, toNum(source?.[k]) ?? 0), 0);
  if (!source || sum() <= 0) {
    const tier = cfg.riskTier || cfg.risk?.tier || 'mid';
    source = getWeights(tier);
  }
  const raw = SCORE_PARTS.map((k) => Math.max(0, toNum(source?.[k]) ?? 0));
  let total = raw.reduce((s, v) => s + v, 0);
  if (!(total > 0)) {
    const fallback = getWeights('mid');
    return Object.fromEntries(SCORE_PARTS.map((k) => [k, fallback[k]]));
  }
  const out = {};
  SCORE_PARTS.forEach((k, i) => {
    out[k] = raw[i] / total;
  });
  return out;
}

// ---------------------------------------------------------------------------
// 原始因子提取（评分与截面归一化共用）
// ---------------------------------------------------------------------------

function indicatorsOf(entry) {
  return entry && typeof entry === 'object' ? entry.indicators || null : null;
}

/** 按期限加权的动量原始值（r20/r40/r60 的加权平均，缺项重新归一化）。 */
export function momentumValue(entry, horizon = 'mid') {
  const ret = indicatorsOf(entry)?.returns || null;
  if (!ret) return null;
  const mix = (HORIZONS[horizon] || HORIZONS.mid).momentumMix;
  let sum = 0;
  let wsum = 0;
  for (const [key, w] of Object.entries(mix)) {
    const v = toNum(ret[key]);
    if (v === null) continue;
    sum += v * w;
    wsum += w;
  }
  return wsum > 0 ? sum / wsum : null;
}

/** 趋势分项 0~100：MA20/MA60 站位、MA20 斜率、MACD 状态、RSI14 区间。 */
export function trendValue(entry) {
  const ind = indicatorsOf(entry);
  if (!ind) return null;
  const ma = ind.ma || null;
  const m = ind.macd || null;
  const rsiV = toNum(ind.rsi14);
  let score = 0;
  let total = 0;
  const add = (weight, credit) => {
    total += weight;
    score += weight * clamp(credit, 0, 1);
  };
  // 25 站上 MA20 / 25 站上 MA60 / 20 MA20 斜率 / 15 MACD / 15 RSI
  if (ma) {
    add(25, ma.aboveMa20 === true ? 1 : ma.aboveMa20 === false ? 0 : 0.5);
    add(25, ma.aboveMa60 === true ? 1 : ma.aboveMa60 === false ? 0 : 0.5);
    const slope = toNum(ma.ma20Slope);
    add(20, slope === null ? 0.5 : slope > 0.0005 ? 1 : slope > 0 ? 0.75 : slope > -0.0005 ? 0.35 : 0);
  } else {
    add(25, 0.5);
    add(25, 0.5);
    add(20, 0.5);
  }
  if (m) {
    add(15, m.state === 'bull' || m.state === 'crossUp' ? 1 : m.state === 'bear' ? 0.1 : 0.4);
  } else {
    add(15, 0.5);
  }
  add(15, rsiV === null ? 0.5 : rsiV > 80 ? 0.35 : rsiV >= 45 ? 1 : rsiV >= 30 ? 0.55 : 0.25);
  return total > 0 ? clamp(Math.round((score / total) * 100), 0, 100) : null;
}

/** 风险调整收益原始值：优先近 60 日夏普，其次卡玛。 */
export function riskAdjustedValue(entry) {
  const risk = indicatorsOf(entry)?.risk;
  if (!risk) return null;
  const sharpeV = toNum(risk.sharpe);
  if (sharpeV !== null) return sharpeV;
  return toNum(risk.calmar);
}

/** 回撤原始值：正向幅度，越小越好（max60 优先，其次近 3 年最大回撤）。 */
export function drawdownValue(entry) {
  const ind = indicatorsOf(entry);
  if (!ind) return null;
  const dd60 = toNum(ind.drawdown?.max60);
  if (dd60 !== null) return dd60;
  return toNum(ind.risk?.maxDrawdownY3);
}

/** 基本面分项 0~100（规则映射）：费率 / 规模 / 成立年限 / 7 日赎回费 / 起购额。 */
export function qualityValue(entry) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const fees = e.fees || {};
  const buyRate =
    toNum(fees.buyRate) ?? (toNum(fees.sourceRate) !== null ? toNum(fees.sourceRate) * 0.1 : null);
  const scale = toNum(e.scaleYi);
  const years = yearsBetween(e.establishDate, e.navDate);
  const redeem7 = toNum(fees.redeemLt7d);
  const minBuy = toNum(e.minBuyYuan);
  let score = 0;
  let total = 0;
  const add = (weight, credit) => {
    total += weight;
    score += weight * clamp(credit, 0, 1);
  };
  add(
    30,
    buyRate === null
      ? 0.5
      : buyRate <= 0.0012
        ? 1
        : buyRate <= 0.0015
          ? 0.9
          : buyRate <= 0.003
            ? 0.7
            : buyRate <= 0.006
              ? 0.45
              : 0.2,
  );
  add(
    25,
    scale === null
      ? 0.5
      : scale >= 5 && scale <= 200
        ? 1
        : scale >= 2 && scale < 5
          ? 0.75
          : scale > 200 && scale <= 300
            ? 0.75
            : scale > 300 && scale <= 500
              ? 0.5
              : 0.2,
  );
  add(20, years === null ? 0.5 : years >= 10 ? 1 : years >= 5 ? 0.85 : years >= 3 ? 0.65 : 0.3);
  add(15, redeem7 === null ? 0.5 : redeem7 <= 0.005 ? 1 : redeem7 <= 0.01 ? 0.7 : redeem7 <= 0.015 ? 0.55 : 0.3);
  add(10, e.buyable === false ? 0 : minBuy === null ? 0.5 : minBuy <= 100 ? 1 : minBuy <= 1000 ? 0.75 : 0.45);
  return total > 0 ? clamp(Math.round((score / total) * 100), 0, 100) : 50;
}

/** 宏观分项：宏观状态 × 基金类别（宽松利好权益、紧缩利好债券），中性 60。 */
export function macroFitValue(entry, macro) {
  const state = macro && ['easing', 'neutral', 'tightening'].includes(macro.state) ? macro.state : null;
  if (!state) return null;
  const category = CATEGORIES.includes(entry?.category) ? entry.category : 'equity';
  const table = {
    easing: { equity: 78, index: 76, etf: 76, bond: 64 },
    neutral: { equity: 60, index: 60, etf: 60, bond: 60 },
    tightening: { equity: 42, index: 45, etf: 45, bond: 70 },
  };
  return table[state][category] ?? 55;
}

/** 评分使用的原始因子表（供 normalizeCrossSection 用，值均为「越大越好」）。 */
const FACTOR_EXTRACTORS = {
  momentum: (entry, opts) => momentumValue(entry, opts.horizon),
  trend: (entry) => trendValue(entry),
  riskAdjusted: (entry) => riskAdjustedValue(entry),
  drawdown: (entry) => {
    const dd = drawdownValue(entry);
    return dd === null ? null : -dd;
  },
};

function factorValue(entry, key, opts) {
  const extractor = FACTOR_EXTRACTORS[key];
  if (extractor) return extractor(entry, opts);
  // 支持点号路径（如 'indicators.risk.sharpe'）或顶层字段
  let cur = entry;
  for (const part of String(key).split('.')) {
    if (cur === null || cur === undefined) return null;
    cur = cur[part];
  }
  return toNum(cur);
}

/**
 * 截面百分位归一化：给每条 entry 附加 `percentiles: {factorKey: 0~100}`。
 * 百分位 = 100 × (平均名次 − 1) / (n − 1)，并列取平均名次；缺失值给 50。
 * 不修改入参（返回浅拷贝数组）。
 */
export function normalizeCrossSection(entries, factorKeys, opts = {}) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && typeof e === 'object') : [];
  const keys = Array.isArray(factorKeys) && factorKeys.length ? factorKeys : [];
  const out = list.map((e) => ({ ...e }));
  for (const key of keys) {
    const values = out.map((e) => factorValue(e, key, opts));
    const present = values.filter((v) => v !== null);
    const n = present.length;
    out.forEach((entry, i) => {
      const v = values[i];
      if (v === null) {
        entry.percentiles = { ...(entry.percentiles || {}), [key]: 50 };
        return;
      }
      let less = 0;
      let equal = 0;
      for (const other of present) {
        if (other < v) less += 1;
        else if (other === v) equal += 1;
      }
      const midRank = less + (equal + 1) / 2; // 1-based 平均名次
      const pct = n > 1 ? (100 * (midRank - 1)) / (n - 1) : 50;
      entry.percentiles = { ...(entry.percentiles || {}), [key]: round1(pct) };
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// scoreFund
// ---------------------------------------------------------------------------

function momentumRawToScore(raw) {
  if (raw === null) return 50;
  // tanh 平滑映射：加权动量 0% → 50；+12% → 88；-12% → 12；边界收敛到 0/100
  return clamp(50 + 50 * Math.tanh(raw / 0.12), 0, 100);
}

function riskAdjustedToScore(entry) {
  const ind = indicatorsOf(entry);
  if (!ind) return null;
  const sharpeV = toNum(ind.risk?.sharpe);
  if (sharpeV !== null) return clamp(55 + 20 * sharpeV, 0, 100);
  const calmarV = toNum(ind.risk?.calmar);
  if (calmarV !== null) return clamp(50 + 25 * calmarV, 0, 100);
  return null;
}

function drawdownToScore(dd) {
  if (dd === null) return 50;
  // 0% 回撤 → 100；10% → 70；20% → 40；33%+ → 0
  return clamp(100 - 300 * dd, 0, 100);
}

const HORIZON_LABELS = { short: '短线', mid: '中线', long: '长线' };
const MACRO_LABELS = { easing: '宽松', neutral: '中性', tightening: '紧缩' };
const CATEGORY_LABELS_SCORE = { equity: '主动权益', index: '指数', bond: '债券/固收', etf: '场内 ETF' };

/**
 * 给单只基金打分。entry 为 PoolEntry（可含 percentiles）；config 为完整配置。
 * 返回 {total, parts, reasons}。
 */
export function scoreFund(entry, config = {}) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const cfg = config && typeof config === 'object' ? config : {};
  const weights = weightsOf(cfg);
  const horizon = HORIZONS[cfg.horizon] ? cfg.horizon : 'mid';
  const macro = cfg.macro || cfg.__macro || e.macro || null;
  const ind = indicatorsOf(e);
  const percentiles = e.percentiles && typeof e.percentiles === 'object' ? e.percentiles : null;
  const parts = {};
  const details = [];
  const missing = [];

  // --- 动量 ---
  const pctMom = toNum(percentiles?.momentum);
  const momRaw = momentumValue(e, horizon);
  const momentumPart = pctMom !== null ? roundPart(pctMom) : roundPart(momentumRawToScore(momRaw));
  parts.momentum = momentumPart;
  if (momRaw === null) {
    missing.push('动量');
  } else {
    const r = ind?.returns || {};
    details.push({
      key: 'momentum',
      part: momentumPart,
      text: `动量 ${momentumPart} 分：近20/40/60日收益 ${fmtPct(r.r20)}/${fmtPct(r.r40)}/${fmtPct(r.r60)}，按${HORIZON_LABELS[horizon]}期限加权`,
    });
  }

  // --- 趋势 ---
  const pctTrend = toNum(percentiles?.trend);
  const trendRaw = trendValue(e);
  const trendPart = pctTrend !== null ? roundPart(pctTrend) : roundPart(trendRaw === null ? 50 : trendRaw);
  parts.trend = trendPart;
  if (trendRaw === null) {
    missing.push('趋势');
  } else {
    const ma = ind?.ma || {};
    const macdState = ind?.macd?.state;
    const macdText =
      macdState === 'bull'
        ? '多头'
        : macdState === 'bear'
          ? '空头'
          : macdState === 'crossUp'
            ? '刚金叉'
            : macdState === 'crossDown'
              ? '刚死叉'
              : '—';
    const slope = toNum(ma.ma20Slope);
    details.push({
      key: 'trend',
      part: trendPart,
      text:
        `趋势 ${trendPart} 分：${ma.aboveMa20 === true ? '站上 MA20' : '跌破 MA20'}、` +
        `${ma.aboveMa60 === true ? '站上 MA60' : '跌破 MA60'}，` +
        `MA20 斜率 ${slope === null ? '—' : `${(slope * 100).toFixed(2)}%/日`}，MACD ${macdText}，RSI14 ${fmtNum(ind?.rsi14, 1)}`,
    });
  }

  // --- 风险调整收益 ---
  const pctRisk = toNum(percentiles?.riskAdjusted);
  const riskRaw = riskAdjustedToScore(e);
  const riskPart = pctRisk !== null ? roundPart(pctRisk) : roundPart(riskRaw === null ? 50 : riskRaw);
  parts.riskAdjusted = riskPart;
  if (riskRaw === null) {
    missing.push('风险调整收益');
  } else {
    const risk = ind?.risk || {};
    details.push({
      key: 'riskAdjusted',
      part: riskPart,
      text: `风险调整 ${riskPart} 分：近60日夏普 ${fmtNum(risk.sharpe, 2)}，卡玛 ${fmtNum(risk.calmar, 2)}`,
    });
  }

  // --- 回撤控制 ---
  const pctDD = toNum(percentiles?.drawdown);
  const ddRaw = drawdownValue(e);
  const ddPart = pctDD !== null ? roundPart(pctDD) : roundPart(drawdownToScore(ddRaw));
  parts.drawdown = ddPart;
  if (ddRaw === null) {
    missing.push('回撤');
  } else {
    const dd = ind?.drawdown || {};
    details.push({
      key: 'drawdown',
      part: ddPart,
      text: `回撤控制 ${ddPart} 分：近60日最大回撤 ${fmtPct(dd.max60)}，当前回撤 ${fmtPct(dd.current60)}`,
    });
  }

  // --- 基本面 ---
  const qualityPart = qualityValue(e);
  parts.quality = qualityPart;
  {
    const fees = e.fees || {};
    const buyRate =
      toNum(fees.buyRate) ?? (toNum(fees.sourceRate) !== null ? toNum(fees.sourceRate) * 0.1 : null);
    details.push({
      key: 'quality',
      part: qualityPart,
      text: `基本面 ${qualityPart} 分：规模 ${toNum(e.scaleYi) === null ? '—' : `${fmtNum(e.scaleYi, 1)} 亿`}、成立 ${toNum(yearsBetween(e.establishDate, e.navDate)) === null ? '—' : `${fmtNum(yearsBetween(e.establishDate, e.navDate), 1)} 年`}、申购费率 ${fmtPct(buyRate, 2)}`,
    });
  }

  // --- 宏观适配 ---
  const macroPart = roundPart(macroFitValue(e, macro) ?? 50);
  parts.macro = macroPart;
  if (!macro || !macro.state) {
    // 宏观未知不算「缺失指标」，只按中性处理，不在 reasons 里刷屏
  } else {
    const catLabel = CATEGORY_LABELS_SCORE[e.category] || '该类';
    details.push({
      key: 'macro',
      part: macroPart,
      text: `宏观适配 ${macroPart} 分：宏观${MACRO_LABELS[macro.state] || macro.state}，${catLabel}${macroPart >= 60 ? '偏顺风' : '偏逆风'}`,
    });
  }

  // --- 总分 ---
  let total = 0;
  for (const key of SCORE_PARTS) total += weights[key] * parts[key];
  total = clamp(round1(total), 0, 100);
  if (total === null) total = 50;

  // --- reasons：先给贡献最大的 3 个分项，再补缺失提示 ---
  const reasons = details
    .slice()
    .sort((a, b) => b.part - a.part)
    .slice(0, 3)
    .map((d) => d.text);
  for (const label of missing.slice(0, 2)) reasons.push(`缺失${label}指标，${label}按中性 50 分处理`);
  if (!reasons.length) reasons.push('净值数据不足，暂按中性 50 分处理');

  return { total, parts, reasons };
}

/** 从 entry 上取已存在的评分（rankAndPick 支持「已评分」入参）。 */
function pickScore(entry, config) {
  const existing = entry?.score;
  if (existing && typeof existing === 'object' && toNum(existing.total) !== null) {
    const parts = {};
    for (const k of SCORE_PARTS) parts[k] = roundPart(existing.parts?.[k]);
    return {
      total: clamp(round1(existing.total), 0, 100),
      parts,
      reasons: Array.isArray(existing.reasons) ? existing.reasons.slice(0, 8) : [],
    };
  }
  return scoreFund(entry, config);
}

/**
 * 同族份额键：去掉名称末尾的 A/B/C/D/E/I/O（含 "A/B" 这种组合），A/C 份额归为一族。
 * 用于推荐池去重，避免 10 个名额里出现同一只基金的 A/C 两份。
 */
export function familyKey(name) {
  return String(name == null ? '' : name)
    .replace(/\s+/g, '')
    .replace(/[A-Z](\/[A-Z])?$/, '');
}

/** 名称的 4 字片段集合（去空格/括号/连字符），用于"同一主题最多 N 只"的粗粒度聚类。 */
export function themeGrams(name) {
  const text = String(name == null ? '' : name).replace(/[\s()（）\-]/g, '');
  const out = new Set();
  for (let i = 0; i + 4 <= text.length; i += 1) out.add(text.slice(i, i + 4));
  return out;
}

/**
 * 排序并选出推荐池。入参可以是未评分条目（内部会 scoreFund）或已评分条目。
 * 按 total 降序；同分时依次比较 quality / riskAdjusted / code（升序），保证稳定确定。
 * 分类别保底：池子里有的类别（equity/index/bond/etf）至少保留 1 只，再按总分补足。
 * options:
 *   - reserveCategories=false 关闭类别保底（全池打分模式用）
 *   - dedupeFamilies=true 同一只基金的 A/C 等份额只留一只
 *   - themeCap=N 名称 4 字片段相同的最多 N 只（0 = 不限制）
 * 返回 Recommendation[]（带 rank，score 为对象）；额外在数组上挂了不可枚举的 stats。
 */
export function rankAndPick(scoredEntries, config = {}, options = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const opts = options && typeof options === 'object' ? options : {};
  const reserveCategories = opts.reserveCategories !== false;
  const dedupeFamilies = Boolean(opts.dedupeFamilies);
  const themeCap = Math.max(0, Math.round(toNum(opts.themeCap) ?? 0));
  const list = (Array.isArray(scoredEntries) ? scoredEntries : [])
    .filter((e) => e && typeof e === 'object')
    .map((e) => ({ ...e, score: pickScore(e, cfg) }));
  const sorted = list
    .slice()
    .sort((a, b) => {
      const dt = b.score.total - a.score.total;
      if (dt !== 0) return dt;
      const dq = (b.score.parts.quality ?? 0) - (a.score.parts.quality ?? 0);
      if (dq !== 0) return dq;
      const dr = (b.score.parts.riskAdjusted ?? 0) - (a.score.parts.riskAdjusted ?? 0);
      if (dr !== 0) return dr;
      return String(a.code ?? '').localeCompare(String(b.code ?? ''));
    });

  // 同族去重：sorted 已按分数降序，保留每族第一个即最高分那只
  const ranked = dedupeFamilies
    ? (() => {
        const seen = new Set();
        const out = [];
        for (const e of sorted) {
          const key = familyKey(e.name) || String(e.code ?? '');
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(e);
        }
        return out;
      })()
    : sorted;

  const limit = Math.min(30, Math.max(1, Math.round(toNum(cfg.pool?.recommendCount) ?? 10)));
  const picked = [];
  const pickedCodes = new Set();
  const themeUse = new Map();
  const codeOf = (e) => String(e.code ?? '');
  const take = (e) => {
    if (!e || picked.length >= limit) return false;
    const code = codeOf(e);
    if (pickedCodes.has(code)) return false;
    let grams = null;
    if (themeCap > 0) {
      grams = [...themeGrams(e.name)];
      if (grams.some((g) => (themeUse.get(g) || 0) >= themeCap)) return false;
    }
    pickedCodes.add(code);
    picked.push(e);
    if (grams) for (const g of grams) themeUse.set(g, (themeUse.get(g) || 0) + 1);
    return true;
  };

  // 1) 分类别保底（池子里有的类别各取最高分 1 只）
  if (reserveCategories) {
    const presentCategories = CATEGORIES.filter((cat) => ranked.some((e) => e.category === cat));
    for (const cat of presentCategories) take(ranked.find((e) => e.category === cat));
  }

  // 2) 按总分补足
  for (const e of ranked) {
    if (picked.length >= limit) break;
    take(e);
  }

  // 分类别保底只影响「谁入选」，最终顺序仍严格按 total 降序（同分走相同 tie-break）
  picked.sort((a, b) => {
    const dt = b.score.total - a.score.total;
    if (dt !== 0) return dt;
    const dq = (b.score.parts.quality ?? 0) - (a.score.parts.quality ?? 0);
    if (dq !== 0) return dq;
    const dr = (b.score.parts.riskAdjusted ?? 0) - (a.score.parts.riskAdjusted ?? 0);
    if (dr !== 0) return dr;
    return String(a.code ?? '').localeCompare(String(b.code ?? ''));
  });
  const result = picked.map((e, i) => ({ ...e, rank: i + 1 }));
  const stats = {
    universe: list.length,
    picked: result.length,
    limit,
    avgScore: result.length
      ? round1(result.reduce((s, e) => s + e.score.total, 0) / result.length)
      : null,
    byCategory: Object.fromEntries(
      CATEGORIES.map((cat) => [cat, result.filter((e) => e.category === cat).length]),
    ),
  };
  // 数组本身就是契约返回值；stats 只是给内部/测试用的附加信息（不可枚举，不影响 JSON）
  Object.defineProperty(result, 'stats', { value: stats, enumerable: false, configurable: true });
  return result;
}

export default { scoreFund, rankAndPick, normalizeCrossSection };
