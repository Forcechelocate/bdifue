// 哈基金 · 用户配置
// config.json 存在数据根目录；所有读取走内存缓存，写入原子替换。
// 设置页 API 与 agent 工具共用这一份配置。

import { readJson, writeJson } from './store.mjs';
import { RISK_TIERS, RISK_TIER_ORDER, DEFAULT_WEIGHTS, CATEGORIES, HORIZONS } from './constants.mjs';

export const DEFAULT_CONFIG = {
  version: 1,
  risk: { tier: 'mid' },
  pool: {
    categories: { equity: true, index: true, bond: true, etf: true },
    minAgeYears: 3,
    minSizeYi: 2,
    maxSizeYi: 500,
    longListSize: 200,
    shortListSize: 40,
    recommendCount: 10,
    minBuyYuan: 100,
  },
  horizon: 'mid',
  weights: {
    momentum: 25,
    trend: 15,
    riskAdjusted: 20,
    drawdown: 20,
    quality: 10,
    macro: 10,
  },
  benchmark: { key: 'hs300', code: '460300', name: '沪深300（场外联接）' },
  schedule: {
    intraday: { enabled: true, time: '14:30' },
    close: { enabled: true, time: '21:30' },
    catchUpMinutes: 120,
  },
  paper: {
    initialCash: 100000,
    buyFeeDiscount: 0.1,
    redeemFee: { lt7d: 0.015, lt1y: 0.005, ge1y: 0 },
    etfFee: { rate: 0.00025, min: 5 },
  },
  data: {
    navCacheMinutes: 1440,
    rankCacheMinutes: 1440,
    macroCacheMinutes: 10080,
    retries: 1,
  },
  // 选品流程：full = 过闸后全池打分 → 反追高 → 去重/同主题上限 → 取前 N；
  // legacy = 旧逻辑（近 1 年收益切长名单/短名单 → 短名单打分 → 类别保底）。
  selection: {
    mode: 'full',
    antiChase: { enabled: true, quantile: 0.9 },
    dedupe: { family: true, themeCap: 2 },
    // 组合层：把选出的标的变成「有目标仓位的组合」。默认关闭——回测显示固定比例
    // 会摊薄 2020/2025 这类年份的收益（docs/strategy-plan.md），是否启用交给用户。
    allocation: {
      enabled: false,
      equityTarget: 0.65,
      equityCount: 7,
      bondCount: 3,
      maxPerFund: 0.15,
      maxTheme: 0.3,
      volBrake: { enabled: true, volThreshold: 0.18, cutPp: 0.1 },
    },
  },
  plan: {
    enabled: true,
    frequency: 'weekly',
    weekday: 1,
    monthDay: 1,
    amountYuan: 1000,
    holdCount: 3,
    lastGeneratedAt: null,
  },
  ui: { theme: 'auto', showDisclaimer: true },
};

function isPlainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

/** 深合并：对象递归合并，数组/标量直接替换。 */
export function mergeDeep(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch === undefined ? base : patch;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (isPlainObject(v) && isPlainObject(base[k])) out[k] = mergeDeep(base[k], v);
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

function clampNumber(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 规范化配置：纠正非法值，不抛异常。 */
export function normalizeConfig(input) {
  const cfg = mergeDeep(DEFAULT_CONFIG, input || {});

  if (!RISK_TIERS[cfg.risk?.tier]) cfg.risk = { ...cfg.risk, tier: 'mid' };

  const cats = {};
  for (const c of CATEGORIES) cats[c] = Boolean(cfg.pool?.categories?.[c] ?? DEFAULT_CONFIG.pool.categories[c]);
  if (!Object.values(cats).some(Boolean)) cats.equity = true;
  cfg.pool = {
    ...cfg.pool,
    categories: cats,
    minAgeYears: clampNumber(cfg.pool.minAgeYears, 0, 20, 3),
    minSizeYi: clampNumber(cfg.pool.minSizeYi, 0, 10000, 2),
    maxSizeYi: clampNumber(cfg.pool.maxSizeYi, 1, 100000, 500),
    longListSize: Math.round(clampNumber(cfg.pool.longListSize, 20, 1000, 200)),
    shortListSize: Math.round(clampNumber(cfg.pool.shortListSize, 5, 200, 40)),
    recommendCount: Math.round(clampNumber(cfg.pool.recommendCount, 3, 30, 10)),
    minBuyYuan: clampNumber(cfg.pool.minBuyYuan, 1, 10000, 100),
  };
  if (cfg.pool.maxSizeYi < cfg.pool.minSizeYi) {
    cfg.pool.maxSizeYi = Math.max(cfg.pool.minSizeYi * 2, 500);
  }

  const sel = cfg.selection && typeof cfg.selection === 'object' ? cfg.selection : {};
  const selMode = sel.mode === 'legacy' ? 'legacy' : 'full';
  cfg.selection = {
    mode: selMode,
    antiChase: {
      enabled: Boolean(sel.antiChase?.enabled ?? DEFAULT_CONFIG.selection.antiChase.enabled),
      quantile: clampNumber(
        sel.antiChase?.quantile,
        0.5,
        0.99,
        DEFAULT_CONFIG.selection.antiChase.quantile,
      ),
    },
    dedupe: {
      family: Boolean(sel.dedupe?.family ?? DEFAULT_CONFIG.selection.dedupe.family),
      themeCap: Math.round(
        clampNumber(sel.dedupe?.themeCap, 0, 10, DEFAULT_CONFIG.selection.dedupe.themeCap),
      ),
    },
  };

  const alloc = sel.allocation && typeof sel.allocation === 'object' ? sel.allocation : {};
  const defAlloc = DEFAULT_CONFIG.selection.allocation;
  cfg.selection.allocation = {
    enabled: Boolean(alloc.enabled ?? defAlloc.enabled),
    equityTarget: clampNumber(alloc.equityTarget, 0.3, 0.9, defAlloc.equityTarget),
    equityCount: Math.round(clampNumber(alloc.equityCount, 1, 10, defAlloc.equityCount)),
    bondCount: Math.round(clampNumber(alloc.bondCount, 1, 10, defAlloc.bondCount)),
    maxPerFund: clampNumber(alloc.maxPerFund, 0.05, 0.5, defAlloc.maxPerFund),
    maxTheme: clampNumber(alloc.maxTheme, 0.1, 1, defAlloc.maxTheme),
    volBrake: {
      enabled: Boolean(alloc.volBrake?.enabled ?? defAlloc.volBrake.enabled),
      volThreshold: clampNumber(
        alloc.volBrake?.volThreshold,
        0.08,
        0.6,
        defAlloc.volBrake.volThreshold,
      ),
      cutPp: clampNumber(alloc.volBrake?.cutPp, 0, 0.3, defAlloc.volBrake.cutPp),
    },
  };

  if (!HORIZONS[cfg.horizon]) cfg.horizon = 'mid';

  // 权重以「整数百分比」存储，归一到总和 100
  const w = cfg.weights || {};
  const keys = Object.keys(DEFAULT_WEIGHTS);
  const raw = {};
  let sum = 0;
  for (const k of keys) {
    const n = Number(w[k]);
    raw[k] = Number.isFinite(n) && n >= 0 ? n : DEFAULT_WEIGHTS[k] * 100;
    sum += raw[k];
  }
  if (sum <= 0) for (const k of keys) raw[k] = DEFAULT_WEIGHTS[k] * 100;
  else for (const k of keys) raw[k] = Math.round((raw[k] / sum) * 1000) / 10;
  cfg.weights = raw;

  const sch = cfg.schedule || {};
  for (const job of ['intraday', 'close']) {
    const cur = sch[job] || {};
    sch[job] = {
      enabled: Boolean(cur.enabled ?? true),
      time: TIME_RE.test(cur.time || '') ? cur.time : DEFAULT_CONFIG.schedule[job].time,
    };
  }
  sch.catchUpMinutes = Math.round(clampNumber(sch.catchUpMinutes, 0, 1440, 120));
  cfg.schedule = sch;

  cfg.paper = {
    ...cfg.paper,
    initialCash: clampNumber(cfg.paper.initialCash, 100, 1e9, 100000),
    buyFeeDiscount: clampNumber(cfg.paper.buyFeeDiscount, 0, 1, 0.1),
    redeemFee: {
      lt7d: clampNumber(cfg.paper?.redeemFee?.lt7d, 0, 0.1, 0.015),
      lt1y: clampNumber(cfg.paper?.redeemFee?.lt1y, 0, 0.1, 0.005),
      ge1y: clampNumber(cfg.paper?.redeemFee?.ge1y, 0, 0.1, 0),
    },
    etfFee: {
      rate: clampNumber(cfg.paper?.etfFee?.rate, 0, 0.01, 0.00025),
      min: clampNumber(cfg.paper?.etfFee?.min, 0, 100, 5),
    },
  };

  const plan = cfg.plan || {};
  cfg.plan = {
    enabled: Boolean(plan.enabled ?? true),
    frequency: ['weekly', 'biweekly', 'monthly'].includes(plan.frequency) ? plan.frequency : 'weekly',
    weekday: Math.round(clampNumber(plan.weekday, 1, 5, 1)),
    monthDay: Math.round(clampNumber(plan.monthDay, 1, 28, 1)),
    amountYuan: clampNumber(plan.amountYuan, 100, 1e7, 1000),
    holdCount: Math.round(clampNumber(plan.holdCount, 1, 10, 3)),
    lastGeneratedAt: plan.lastGeneratedAt || null,
  };

  cfg.version = 1;
  return cfg;
}

let memory = null;

export async function loadConfig() {
  if (memory) return memory;
  const raw = await readJson('config.json', null);
  memory = normalizeConfig(raw || DEFAULT_CONFIG);
  return memory;
}

export async function saveConfig(patch) {
  const current = await loadConfig();
  const next = normalizeConfig(mergeDeep(current, patch || {}));
  await writeJson('config.json', next);
  memory = next;
  return next;
}

export async function resetConfig() {
  memory = normalizeConfig(DEFAULT_CONFIG);
  await writeJson('config.json', memory);
  return memory;
}

/** 测试用：清空内存缓存 */
export function _resetConfigCacheForTest() {
  memory = null;
}

export function getWeights(tier = 'mid') {
  const t = RISK_TIERS[tier] || RISK_TIERS.mid;
  return { ...t.weights };
}

export function getRiskTier(tier = 'mid') {
  return RISK_TIERS[tier] || RISK_TIERS.mid;
}

export { RISK_TIERS, RISK_TIER_ORDER };
