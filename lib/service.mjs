// 哈基金 · 服务编排层
// 职责：把 数据源 → 引擎 → 模拟盘 → 复盘 → 调度 串成 API/工具可用的一组方法。
// 契约：docs/contracts.md §13.5。所有方法 async，读接口尽量不抛（降级为 null/空），写接口抛 ApiError。
//
// 模块加载是「延迟 + 容错」的：某个 core 模块还不存在或导入失败时，
// 依赖它的接口返回 503，但 /health、/config、/schedule 仍可用。

import fsp from 'node:fs/promises';
import path from 'node:path';

import { VERSION, DISCLAIMER, DATA_DISCLAIMER, CATEGORY_LABELS, BENCHMARKS, CACHE_TTL, RISK_TIERS } from './constants.mjs';
import * as store from './store.mjs';
import * as configApi from './config.mjs';
import * as calendar from './calendar.mjs';
import * as watchlist from './watchlist.mjs';
import { ApiError, badRequest, notFound, unavailable } from './api.mjs';

const INTRA_INDEX_SECIDS = ['1.000300', '1.000905', '0.399006'];
const INTRA_ETF_SECIDS = ['1.510300', '1.510500', '0.159915'];

function nowIso() {
  return new Date().toISOString();
}

function todayShanghai() {
  return calendar.today();
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function asNumber(v, fallback = null) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function strOrNull(v, maxLen = 80) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, maxLen) : null;
}

// ---------------------------------------------------------------------------
// core 模块延迟加载
// ---------------------------------------------------------------------------

let corePromise = null;
let coreError = null;

// 插件「禁用→启用」重载时，index.js/service.mjs 等入口会被重新 import（宿主带查询串），
// 但动态 import 的 core 模块 URL 不变会被 Node ESM 缓存。这里给 core 模块 URL 加一个
// 每次加载唯一的查询串，保证重载后拿到磁盘上的最新代码（开发调试/插件热重载需要）。
const CORE_BUILD_ID = Date.now().toString(36);
const coreSpec = (spec) => `${spec}?b=${CORE_BUILD_ID}`;

export function loadCore() {
  if (!corePromise) {
    corePromise = (async () => {
      const [sources, indicators, pool, score, strategy, plan, ledger, fee, value, review] = await Promise.all([
        import(coreSpec('./sources/index.mjs')),
        import(coreSpec('./indicators.mjs')),
        import(coreSpec('./pool.mjs')),
        import(coreSpec('./score.mjs')),
        import(coreSpec('./strategy.mjs')),
        import(coreSpec('./plan.mjs')),
        import(coreSpec('./paper/ledger.mjs')),
        import(coreSpec('./paper/fee.mjs')),
        import(coreSpec('./paper/value.mjs')),
        import(coreSpec('./paper/review.mjs')),
      ]);
      coreError = null;
      return { sources, indicators, pool, score, strategy, plan, paper: { ledger, fee, value, review } };
    })();
    corePromise = corePromise.catch((err) => {
      coreError = err;
      corePromise = null;
      throw unavailable(`数据/引擎模块尚未就绪：${err.message}`);
    });
  }
  return corePromise;
}

// 组装 pool 的 deps（引擎契约 §8）
function poolDeps(sources, macroProvider) {
  return {
    fetchRanking: sources.fetchRanking,
    fetchFundInfo: sources.fetchFundInfo,
    fetchNav: sources.fetchNav,
    fetchMacro: macroProvider,
    isTradingDay: calendar.isTradingDay,
    fetchEtfList: sources.fetchEtfList,
    fetchEtfHistory: sources.fetchEtfHistory,
    fetchEtfQuotes: sources.fetchEtfQuotes,
    fetchIndexQuotes: sources.fetchIndexQuotes,
  };
}

// ---------------------------------------------------------------------------
// createService
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   scheduler?: import('./schedule.mjs').Scheduler | null,
 *   log?: (level: string, event: string, extra?: object) => Promise<void>,
 *   fetchImpl?: typeof fetch,
 * }} deps
 */
export function createService(deps = {}) {
  const log = deps.log || ((level, event, extra = {}) => store.appendLog(level, event, extra));
  const scheduler = deps.scheduler || null;

  // 同一时刻只允许一个重数据任务（pool/refresh/close）
  let pipeline = null;

  async function withPipeline(name, fn) {
    if (pipeline) {
      throw new ApiError(409, 'busy', `已有数据任务在运行（${pipeline}），请稍后再试`);
    }
    pipeline = name;
    try {
      return await fn();
    } finally {
      pipeline = null;
    }
  }

  async function getConfigFull() {
    return configApi.loadConfig();
  }

  async function saveConfigDeep(patch) {
    const current = await configApi.loadConfig();
    const merged = configApi.normalizeConfig(configApi.mergeDeep(current, patch || {}));
    await configApi.saveConfig(merged);
    return configApi.loadConfig();
  }

  async function loadMacroCached() {
    const c = await loadCore();
    const cfg = await getConfigFull();
    let macro = null;
    let stale = false;
    let fetchedAt = null;
    try {
      macro = await c.sources.fetchMacro({ force: false });
      fetchedAt = macro?.fetchedAt || null;
      stale = Boolean(macro?.stale);
    } catch (err) {
      await log('warn', 'service:macro-fetch-failed', { error: err.message });
    }
    const cache = await store.readCache('macro.json');
    if (!macro && cache.value) {
      macro = cache.value;
      fetchedAt = cache.fetchedAt;
      stale = cache.stale;
    }
    if (!macro) throw unavailable('宏观数据尚未抓取，请先刷新（POST /refresh {scope:"macro"}）');
    const ttl = (cfg.data?.macroCacheMinutes ?? 10080) * 60e3;
    const cacheForMeta = await store.readCache('macro.json', ttl);
    return {
      state: macro.state || 'neutral',
      indicators: macro.indicators || {},
      signals: macro.signals || [],
      asOf: macro.asOf || cache.asOf || null,
      fetchedAt: fetchedAt || cacheForCacheMeta(cacheForMeta),
      stale: stale || cacheForMeta.stale,
    };
    function cacheForCacheMeta(c) {
      return c.fetchedAt || null;
    }
  }

  /** 重建基金池快照（重活；调用方负责 withPipeline） */
  async function rebuildPool({ force = false, warnings = [] } = {}) {
    const cfg = await getConfigFull();
    const c = await loadCore();
    const macro = await c.sources.fetchMacro({ force });
    const snapshot = await c.pool.buildPool(
      cfg,
      poolDeps(c.sources, async () => macro)
    );
    const holdings = [];
    try {
      const accounts = await c.paper.ledger.listAccounts();
      for (const account of accounts) {
        const positions = await c.paper.ledger.computePositions(account.id);
        holdings.push(...positions.map((p) => ({ accountId: account.id, code: p.code, name: p.name })));
      }
    } catch {
      /* 模拟盘还没数据时忽略 */
    }
    const advices = [];
    const weights = snapshot.portfolio?.byCode || null;
    for (const rec of snapshot.topList || []) {
      try {
        const weight =
          rec && rec.portfolioWeight !== undefined
            ? rec.portfolioWeight
            : weights
              ? weights[String(rec.code)]
              : undefined;
        advices.push(c.strategy.buildAdvice(rec, cfg, { holdings, weight }));
      } catch (err) {
        warnings.push(`建议生成失败 ${rec?.code || '?'}: ${err.message}`);
      }
    }
    const payload = {
      builtAt: snapshot.builtAt || nowIso(),
      tradeDate: snapshot.tradeDate || (await calendar.lastTradingDay()),
      params: snapshot.params || cfg.pool,
      stats: snapshot.stats || null,
      macro: { state: macro.state, indicators: macro.indicators, signals: macro.signals, asOf: macro.asOf },
      longList: snapshot.longList || [],
      shortList: snapshot.shortList || [],
      topList: snapshot.topList || [],
      portfolio: snapshot.portfolio || null,
      advices,
      rejected: snapshot.rejected || [],
      warnings,
    };
    await store.writeJson('pool/latest.json', payload);
    // 前瞻样本存档：每交易日一份，用于以后算 IC / 超额（不覆盖、不参与选品）。
    try {
      const day = String(payload.tradeDate || '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        await store.writeJson(`pool/history/${day}.json`, {
          date: day,
          builtAt: payload.builtAt,
          mode: payload.stats?.selection?.mode ?? 'unknown',
          allocation: payload.stats?.selection?.allocation ?? null,
          picks: (payload.topList || []).map((r) => ({
            code: String(r.code),
            name: r.name,
            category: r.category,
            score: typeof r.score === 'number' ? r.score : r.score?.total ?? null,
            weight: r.portfolioWeight ?? null,
          })),
          poolSize: payload.stats?.shortList ?? null,
        });
      }
    } catch (err) {
      warnings.push(`选品存档失败：${err.message}`);
    }
    return payload;
  }

  async function readPoolSnapshot() {
    return store.readJson('pool/latest.json', null);
  }

  // -------------------------------------------------------------------------
  // 基础
  // -------------------------------------------------------------------------

  async function getHealth() {
    let modules = false;
    let modulesError = null;
    try {
      await loadCore();
      modules = true;
    } catch (err) {
      modulesError = err.message;
    }
    return {
      version: VERSION,
      node: process.version,
      dataDir: store.dataDir(),
      now: nowIso(),
      today: todayShanghai(),
      scheduler: Boolean(scheduler),
      modules,
      modulesError: modules ? null : modulesError,
      disclaimer: DISCLAIMER,
    };
  }

  async function getStatus() {
    const cfg = await getConfigFull();
    const macroCache = await store.readCache('macro.json', CACHE_TTL.macro);
    const pool = await readPoolSnapshot();
    let paper = { accounts: [] };
    try {
      const c = await loadCore();
      const accounts = await c.paper.ledger.listAccounts();
      paper.accounts = accounts;
    } catch {
      /* 模拟盘模块未就绪 */
    }
    let watch = { total: 0 };
    try {
      const rows = await watchlist.load();
      watch = { total: rows.length };
    } catch {
      /* 自选文件读失败不影响状态 */
    }
    let schedule = null;
    try {
      if (scheduler) schedule = await scheduler.state_view();
    } catch (err) {
      schedule = { error: err.message };
    }
    return {
      version: VERSION,
      dataDir: store.dataDir(),
      today: todayShanghai(),
      configSummary: {
        riskTier: cfg.risk?.tier,
        horizon: cfg.horizon,
        categories: cfg.pool?.categories,
        recommendCount: cfg.pool?.recommendCount,
        benchmark: cfg.benchmark,
        plan: cfg.plan,
      },
      dataFreshness: {
        macro: { fetchedAt: macroCache.fetchedAt, asOf: macroCache.asOf, stale: macroCache.stale },
        pool: pool ? { builtAt: pool.builtAt, tradeDate: pool.tradeDate } : null,
      },
      pool: pool
        ? {
            builtAt: pool.builtAt,
            tradeDate: pool.tradeDate,
            counts: {
              longList: pool.longList?.length || 0,
              shortList: pool.shortList?.length || 0,
              topList: pool.topList?.length || 0,
            },
          }
        : { builtAt: null, counts: { longList: 0, shortList: 0, topList: 0 } },
      paper,
      watch,
      schedule,
      lastError: coreError ? coreError.message : null,
      disclaimer: DISCLAIMER,
      dataDisclaimer: DATA_DISCLAIMER,
    };
  }

  async function getConfig() {
    const cfg = await getConfigFull();
    return {
      ...cfg,
      meta: {
        version: VERSION,
        dataDir: store.dataDir(),
        categories: CATEGORY_LABELS,
        benchmarks: BENCHMARKS,
        disclaimer: DISCLAIMER,
        dataDisclaimer: DATA_DISCLAIMER,
      },
    };
  }

  const PATCH_WHITELIST = ['risk', 'pool', 'horizon', 'weights', 'benchmark', 'schedule', 'paper', 'data', 'plan', 'ui'];

  async function patchConfig(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw badRequest('config patch 必须是对象');
    const clean = {};
    for (const key of PATCH_WHITELIST) {
      if (patch[key] !== undefined) clean[key] = patch[key];
    }
    if (!Object.keys(clean).length) throw badRequest('patch 里没有可修改的字段', { allowed: PATCH_WHITELIST });
    // 只改风险档位、没显式给权重时，套用该档位的默认权重（设置页/工具都按这个约定）
    if (clean.risk && clean.risk.tier !== undefined && clean.weights === undefined) {
      const tierDef = RISK_TIERS[clean.risk.tier];
      if (tierDef && tierDef.weights) {
        clean.weights = Object.fromEntries(
          Object.entries(tierDef.weights).map(([k, v]) => [k, Math.round(v * 1000) / 10])
        );
      }
    }
    const merged = await saveConfigDeep(clean);
    await log('info', 'service:config-patched', { keys: Object.keys(clean) });
    return getConfigWithMeta(merged);
  }

  function getConfigWithMeta(cfg) {
    return {
      ...cfg,
      meta: {
        version: VERSION,
        dataDir: store.dataDir(),
        categories: CATEGORY_LABELS,
        benchmarks: BENCHMARKS,
        disclaimer: DISCLAIMER,
        dataDisclaimer: DATA_DISCLAIMER,
      },
    };
  }

  async function resetConfig() {
    await configApi.resetConfig();
    return getConfigWithMeta(await configApi.loadConfig());
  }

  // -------------------------------------------------------------------------
  // 刷新
  // -------------------------------------------------------------------------

  async function refresh(scope = 'all', codes) {
    const allowed = ['all', 'macro', 'pool', 'nav'];
    if (!allowed.includes(scope)) throw badRequest(`未知 refresh scope：${scope}`, { allowed });
    return withPipeline(`refresh:${scope}`, async () => {
      const started = Date.now();
      const warnings = [];
      const c = await loadCore();

      if (scope === 'macro' || scope === 'all') {
        try {
          const macro = await c.sources.fetchMacro({ force: true });
          for (const s of macro?.signals || []) {
            if (/warn|失败|不可用|fallback/i.test(String(s))) warnings.push(String(s));
          }
        } catch (err) {
          warnings.push(`宏观刷新失败：${err.message}`);
        }
      }

      let pool = null;
      if (scope === 'pool' || scope === 'all') {
        pool = await rebuildPool({ warnings });
      }

      if (scope === 'nav' || scope === 'all') {
        const cfg = await getConfigFull();
        const targets = new Set(codes || []);
        if (!targets.size && pool) {
          for (const rec of pool.topList || []) targets.add(rec.code);
          for (const e of pool.shortList || []) targets.add(e.code);
        }
        let ok = 0;
        for (const code of [...targets].slice(0, 80)) {
          if (!/^\d{6}$/.test(String(code))) continue;
          try {
            await c.sources.fetchNav(String(code), { force: true });
            ok++;
          } catch (err) {
            warnings.push(`净值 ${code} 刷新失败：${err.message}`);
          }
        }
        if (scope === 'nav') warnings.push(`已刷新 ${ok} 只基金净值`);
        void cfg;
      }

      const ms = Date.now() - started;
      await log('info', 'service:refresh', { scope, ms, warnings: warnings.length });
      return { scope, ok: true, ms, warnings: warnings.slice(0, 30), poolBuiltAt: pool?.builtAt || null };
    });
  }

  // -------------------------------------------------------------------------
  // 宏观 / 基金池 / 单基金 / 推荐
  // -------------------------------------------------------------------------

  async function getMacro({ refresh: force = false } = {}) {
    if (force) {
      return withPipeline('macro', async () => {
        const c = await loadCore();
        const macro = await c.sources.fetchMacro({ force: true });
        const cache = await store.readCache('macro.json');
        return {
          state: macro.state || 'neutral',
          indicators: macro.indicators || {},
          signals: macro.signals || [],
          asOf: macro.asOf || cache.asOf || null,
          fetchedAt: macro.fetchedAt || cache.fetchedAt,
          stale: false,
        };
      });
    }
    return loadMacroCached();
  }

  async function getPool(opts = {}) {
    const pool = await readPoolSnapshot();
    if (!pool) {
      return { builtAt: null, tradeDate: null, stats: null, rows: [], total: 0, needsRefresh: true };
    }
    let rows = Array.isArray(pool.shortList) && pool.shortList.length ? pool.shortList : pool.longList || [];
    if (opts.category && opts.category !== 'all') rows = rows.filter((r) => r.category === opts.category);
    const q = (opts.q || '').toLowerCase();
    if (q) {
      rows = rows.filter(
        (r) =>
          String(r.code || '').includes(q) ||
          String(r.name || '').toLowerCase().includes(q) ||
          String(r.pinyin || '').toLowerCase().includes(q)
      );
    }
    const sortKey = opts.sort || 'score';
    const desc = opts.order !== 'asc';
    rows = [...rows].sort((a, b) => {
      const av = sortValue(a, sortKey);
      const bv = sortValue(b, sortKey);
      if (av === bv) return 0;
      return (av < bv ? -1 : 1) * (desc ? -1 : 1);
    });
    const total = rows.length;
    const page = clamp(asNumber(opts.page, 1) || 1, 1, 1000);
    const pageSize = clamp(asNumber(opts.pageSize, 50) || 50, 1, 300);
    const slice = rows.slice((page - 1) * pageSize, page * pageSize);
    return {
      builtAt: pool.builtAt,
      tradeDate: pool.tradeDate,
      stats: pool.stats,
      total,
      page,
      pageSize,
      rows: slice,
    };
  }

  function sortValue(entry, key) {
    if (key === 'score') return asNumber(entry.score?.total, -1);
    if (key === 'mom60') return asNumber(entry.indicators?.returns?.r60, -999);
    if (key === 'drawdown') return asNumber(entry.indicators?.drawdown?.max60, 999);
    if (key === 'risk') return asNumber(entry.riskLevel, 99);
    if (key === 'scale') return asNumber(entry.scaleYi, 0);
    if (key === 'name') return String(entry.name || '');
    if (key === 'code') return String(entry.code || '');
    return asNumber(entry.score?.total, -1);
  }

  async function getFund(code) {
    if (!/^\d{6}$/.test(String(code || ''))) throw badRequest('基金代码必须是 6 位数字');
    const c = await loadCore();
    const cfg = await getConfigFull();
    const warnings = [];
    let info = null;
    let nav = null;
    try {
      info = await c.sources.fetchFundInfo(code);
    } catch (err) {
      warnings.push(`基本信息失败：${err.message}`);
    }
    try {
      nav = await c.sources.fetchNav(code);
    } catch (err) {
      warnings.push(`净值失败：${err.message}`);
    }
    if (!info && !nav) throw notFound(`未找到基金 ${code} 的数据`);
    const points = nav?.points || [];
    let indicators = null;
    try {
      indicators = c.indicators.computeIndicators(points);
    } catch (err) {
      warnings.push(`指标失败：${err.message}`);
    }
    const pool = await readPoolSnapshot();
    const entry =
      (pool?.shortList || []).find((e) => e.code === code) ||
      (pool?.longList || []).find((e) => e.code === code) ||
      null;
    let score = null;
    let advice = null;
    if (entry) {
      try {
        score = c.score.scoreFund({ ...entry, indicators: indicators || entry.indicators }, cfg);
        advice = c.strategy.buildAdvice({ ...entry, score }, cfg, { holdings: [] });
      } catch (err) {
        warnings.push(`评分/建议失败：${err.message}`);
      }
    }
    return {
      meta: info || { code, name: entry?.name || code },
      nav: points.slice(-250),
      indicators,
      entry,
      score,
      advice,
      warnings,
      disclaimer: DISCLAIMER,
      dataDisclaimer: DATA_DISCLAIMER,
    };
  }

  async function getRecommend({ refresh: force = false, count = 0 } = {}) {
    let pool;
    if (force) {
      pool = await withPipeline('recommend', () => rebuildPool({}));
    } else {
      pool = await readPoolSnapshot();
    }
    if (!pool) {
      return { builtAt: null, macro: null, rows: [], needsRefresh: true };
    }
    const cfg = await getConfigFull();
    const limit = count > 0 ? count : cfg.pool?.recommendCount || 10;
    return {
      builtAt: pool.builtAt,
      tradeDate: pool.tradeDate,
      macro: pool.macro,
      stats: pool.stats,
      rows: (pool.advices || pool.topList || []).slice(0, limit),
    };
  }

  // -------------------------------------------------------------------------
  // 定投计划
  // -------------------------------------------------------------------------

  async function buildPlanFromConfig(cfg, params = {}) {
    const c = await loadCore();
    const pool = await readPoolSnapshot();
    const advices = pool?.advices || [];
    if (!advices.length) throw unavailable('还没有推荐数据，请先刷新基金池（POST /refresh {scope:"pool"}）');
    const holdCount = clamp(asNumber(params.holdCount, cfg.plan?.holdCount) || 3, 1, 10);
    const totalAmount = clamp(asNumber(params.amountYuan, cfg.plan?.amountYuan) || 1000, 100, 1_000_000);
    const plan = c.plan.buildDcaPlan(advices.slice(0, holdCount), {
      ...cfg,
      plan: {
        ...cfg.plan,
        ...(params.frequency ? { frequency: params.frequency } : {}),
        amountYuan: totalAmount,
        holdCount,
      },
    });
    const nextDates = plan?.nextDates || [];
    const saved = {
      generatedAt: nowIso(),
      plan,
      nextDate: nextDates[0] || null,
      amountYuan: totalAmount,
      holdCount,
    };
    await store.writeJson('plan/latest.json', saved);
    const nextCfg = await saveConfigDeep({
      plan: { ...cfg.plan, ...(params.frequency ? { frequency: params.frequency } : {}), amountYuan: totalAmount, holdCount, lastGeneratedAt: nowIso() },
    });
    return { ...saved, config: nextCfg.plan };
  }

  async function getPlan() {
    const cfg = await getConfigFull();
    const saved = await store.readJson('plan/latest.json', null);
    let nextDate = null;
    try {
      const c = await loadCore();
      if (typeof c.plan.previewNextDate === 'function') nextDate = await c.plan.previewNextDate(cfg, calendar);
    } catch {
      /* plan 模块未就绪 */
    }
    return { config: cfg.plan, plan: saved?.plan || null, generatedAt: saved?.generatedAt || null, nextDate: nextDate || saved?.nextDate || null };
  }

  async function generatePlan(params = {}) {
    return withPipeline('plan', async () => {
      const cfg = await getConfigFull();
      return buildPlanFromConfig(cfg, params || {});
    });
  }

  // -------------------------------------------------------------------------
  // 模拟盘
  // -------------------------------------------------------------------------

  async function paperCore() {
    const c = await loadCore();
    return c.paper;
  }

  async function resolveAccountId(accountId) {
    const paper = await paperCore();
    const accounts = await paper.ledger.listAccounts();
    if (!accounts.length) throw notFound('还没有模拟盘账户');
    const wanted = strOrNull(accountId, 40);
    if (wanted) {
      const hit = accounts.find((a) => a.id === wanted);
      if (!hit) throw notFound(`账户不存在：${wanted}`);
      return { accounts, account: hit };
    }
    return { accounts, account: accounts[0] };
  }

  async function paperNavMap(codes) {
    const c = await loadCore();
    const map = {};
    for (const code of [...new Set(codes)].slice(0, 100)) {
      try {
        const nav = await c.sources.fetchNav(code);
        const last = nav?.points?.[nav.points.length - 1];
        if (last) map[code] = { nav: last.nav, navDate: last.date, adjNav: last.adjNav ?? last.nav };
      } catch {
        /* 单只失败忽略 */
      }
    }
    return map;
  }

  async function paperListAccounts() {
    const paper = await paperCore();
    const accounts = await paper.ledger.listAccounts();
    return { accounts };
  }

  async function paperCreateAccount(input = {}) {
    const paper = await paperCore();
    const kind = input.kind === 'mirror' ? 'mirror' : input.kind === 'virtual' ? 'virtual' : null;
    if (!kind) throw badRequest('kind 必须是 mirror 或 virtual');
    const name = strOrNull(input.name, 40) || (kind === 'mirror' ? '实盘镜像' : '策略模拟');
    const cfg = await getConfigFull();
    const initialCash = clamp(asNumber(input.initialCash, kind === 'virtual' ? cfg.paper?.initialCash || 100000 : 0) || 0, 0, 1e9);
    return paper.ledger.createAccount({ name, kind, initialCash });
  }

  async function paperListTransactions(opts = {}) {
    const paper = await paperCore();
    const { account, accounts } = await resolveAccountId(opts.accountId);
    const rows = await paper.ledger.listTransactions({ accountId: account.id, from: opts.from, to: opts.to, limit: opts.limit });
    return { account, accounts, rows };
  }

  async function paperAddTransaction(input = {}) {
    const paper = await paperCore();
    const { account } = await resolveAccountId(input.accountId);
    return paper.ledger.addTransaction({ ...input, accountId: account.id });
  }

  async function paperDeleteTransaction(id) {
    const paper = await paperCore();
    if (typeof paper.ledger.deleteTransaction !== 'function') throw unavailable('模拟盘账本缺少删除接口（契约外）');
    return paper.ledger.deleteTransaction(id);
  }

  async function paperPortfolio(opts = {}) {
    const paper = await paperCore();
    const { account, accounts } = await resolveAccountId(opts.accountId);
    const positions = typeof paper.ledger.computePositions === 'function' ? await paper.ledger.computePositions(account.id) : [];
    const navMap = await paperNavMap(positions.map((p) => p.code));
    const portfolio = await paper.value.loadPortfolio(account.id, navMap);
    const pending = (await paper.ledger.listTransactions({ accountId: account.id, limit: 1000 })).filter((t) => t.status === 'pending');
    return { account, accounts, navMap, positions, pending, ...portfolio };
  }

  async function paperSnapshots(opts = {}) {
    const paper = await paperCore();
    const { account } = await resolveAccountId(opts.accountId);
    const rows = await paper.value.listSnapshots(account.id, { from: opts.from, to: opts.to });
    let metrics = null;
    try {
      metrics = await paper.value.computeMetrics(account.id, { from: opts.from, to: opts.to });
    } catch {
      /* 数据不足时忽略 */
    }
    return { account, rows, metrics };
  }

  async function paperMetrics(opts = {}) {
    const paper = await paperCore();
    const { account } = await resolveAccountId(opts.accountId);
    let benchmarkSeries = null;
    try {
      const cfg = await getConfigFull();
      const c = await loadCore();
      const bench = await c.sources.fetchNav(cfg.benchmark?.code || '460300');
      benchmarkSeries = (bench?.points || []).map((p) => ({ date: p.date, nav: p.nav }));
    } catch {
      benchmarkSeries = null;
    }
    return paper.value.computeMetrics(account.id, { from: opts.from, to: opts.to, benchmarkSeries });
  }

  // -------------------------------------------------------------------------
  // 自选跟踪
  // -------------------------------------------------------------------------

  function watchRow(item, nav, error) {
    const points = Array.isArray(nav && nav.points) ? nav.points : [];
    const series = points.map((p) => asNumber(p.adjNav, asNumber(p.nav))).filter((v) => v != null && v > 0);
    const last = points.length ? points[points.length - 1] : null;
    const lastAdj = series.length ? series[series.length - 1] : null;
    const prevAdj = series.length > 1 ? series[series.length - 2] : null;
    const addNav = item.addNav != null && item.addNav > 0 ? item.addNav : null;
    const returnsOver = (bars) => {
      if (series.length < bars + 1) return null;
      const end = series[series.length - 1];
      const start = series[series.length - 1 - bars];
      return start > 0 ? end / start - 1 : null;
    };
    return {
      code: item.code,
      name: item.name || '',
      note: item.note || '',
      addedAt: item.addedAt,
      addNav,
      addNavDate: item.addNavDate || null,
      nav: last ? asNumber(last.nav) : null,
      navAdj: lastAdj,
      navDate: last ? last.date : null,
      dayReturn: lastAdj != null && prevAdj != null && prevAdj > 0 ? lastAdj / prevAdj - 1 : null,
      sinceAdd: addNav != null && lastAdj != null ? lastAdj / addNav - 1 : null,
      r20: returnsOver(20),
      r60: returnsOver(60),
      bars: series.length,
      error: error || null,
    };
  }

  /**
   * 自选列表（每日净值 + 加入至今/近 20/60 日收益）。
   * @param {{refresh?: boolean}} opts refresh=true 时强制联网取最新净值
   */
  async function listWatchlist(opts = {}) {
    const c = await loadCore();
    const items = await watchlist.load();
    const rows = await Promise.all(
      items.map(async (item) => {
        let nav = null;
        let error = null;
        try {
          nav = await c.sources.fetchNav(item.code, { force: Boolean(opts.refresh) });
        } catch (err) {
          error = err.message;
        }
        return watchRow(item, nav, error);
      })
    );
    // 老数据/首次取数失败时，把当前复权净值补成「加入净值」
    const updates = {};
    for (const row of rows) if (row.addNav == null && row.navAdj != null) updates[row.code] = row.navAdj;
    if (Object.keys(updates).length) {
      try {
        await watchlist.backfill(updates);
      } catch (err) {
        await log('warn', 'watchlist:backfill-failed', { error: err.message });
      }
    }
    return { rows, total: rows.length, asOf: todayShanghai(), refreshedAt: nowIso() };
  }

  /** 加入自选（代码） */
  async function addWatchlist(input = {}) {
    const code = String(input.code == null ? '' : input.code).trim();
    if (!/^\d{6}$/.test(code)) throw badRequest('基金代码必须是 6 位数字');
    const c = await loadCore();
    let name = strOrNull(input.name, 80) || '';
    let adj = null;
    let navDate = null;
    try {
      const payload = await c.sources.fetchNav(code);
      const points = Array.isArray(payload && payload.points) ? payload.points : [];
      const last = points.length ? points[points.length - 1] : null;
      if (last) {
        adj = asNumber(last.adjNav, asNumber(last.nav));
        navDate = last.date || null;
      }
    } catch (err) {
      await log('warn', 'watchlist:nav-fetch-failed', { code, error: err.message });
    }
    if (!name) {
      try {
        const info = await c.sources.fetchFundInfo(code);
        name = (info && (info.name || info.shortName)) || '';
      } catch {
        /* 名称取不到不阻塞 */
      }
    }
    if (adj == null && !name) throw notFound(`未找到基金 ${code}，请确认代码`);
    const result = await watchlist.add({ code, name, note: strOrNull(input.note, 120), nav: adj, navDate });
    if (result.added) await log('info', 'watchlist:added', { code, name });
    return { added: result.added, item: result.item, total: result.rows.length };
  }

  /** 移出自选 */
  async function removeWatchlist(code) {
    const target = String(code == null ? '' : code).trim();
    const result = await watchlist.remove(target);
    if (!result.removed) throw notFound(`自选里没有 ${target}`);
    await log('info', 'watchlist:removed', { code: target });
    return { removed: true, total: result.rows.length };
  }

  // -------------------------------------------------------------------------
  // 复盘报告
  // -------------------------------------------------------------------------

  async function generateReport(input = {}) {
    const paper = await paperCore();
    const type = ['daily', 'weekly', 'monthly'].includes(input.type) ? input.type : 'daily';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(input.date || '')) ? input.date : todayShanghai();
    const review = await paper.review.generateReview({ type, date });
    await log('info', 'service:review-generated', { type, date });
    return review;
  }

  async function listReports(opts = {}) {
    const dir = path.join(store.dataDir(), 'reports');
    let names = [];
    try {
      names = await fsp.readdir(dir);
    } catch {
      names = [];
    }
    const rows = [];
    for (const name of names) {
      const m = /^(daily|weekly|monthly)-(\d{4}-\d{2}-\d{2})\.json$/.exec(name);
      if (!m) continue;
      if (opts.type && m[1] !== opts.type) continue;
      if (opts.date && m[2] !== opts.date) continue;
      rows.push({ type: m[1], date: m[2], jsonPath: path.join(dir, name), mdPath: path.join(dir, `${m[1]}-${m[2]}.md`) });
    }
    rows.sort((a, b) => (a.date < b.date ? 1 : -1));
    return { rows };
  }

  async function getReport(type, date) {
    if (!['daily', 'weekly', 'monthly'].includes(type)) throw badRequest('type 必须是 daily/weekly/monthly');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw badRequest('date 必须是 YYYY-MM-DD');
    const json = await store.readJson(`reports/${type}-${date}.json`, null);
    if (!json) throw notFound(`没有 ${type} ${date} 的复盘报告`);
    let markdown = null;
    try {
      markdown = await fsp.readFile(path.join(store.dataDir(), 'reports', `${type}-${date}.md`), 'utf8');
    } catch {
      markdown = null;
    }
    return { json, markdown };
  }

  // -------------------------------------------------------------------------
  // 调度
  // -------------------------------------------------------------------------

  async function getSchedule() {
    if (!scheduler) return { jobs: [], running: null, lastError: '调度器未启动' };
    return scheduler.state_view();
  }

  async function runSchedule(jobId) {
    if (!scheduler) throw unavailable('调度器未启动');
    if (!['intraday', 'close'].includes(jobId)) throw badRequest(`未知任务：${jobId}`);
    const result = await scheduler.runNow(jobId);
    if (!result?.ok) throw new ApiError(500, 'job_failed', result?.error || '任务执行失败');
    return { jobId, ...result };
  }

  async function toggleSchedule(jobId, enabled) {
    if (!['intraday', 'close'].includes(jobId)) throw badRequest(`未知任务：${jobId}`);
    const cfg = await getConfigFull();
    const next = {
      ...(cfg.schedule || {}),
      [jobId]: { ...(cfg.schedule?.[jobId] || {}), enabled: Boolean(enabled) },
    };
    await saveConfigDeep({ schedule: next });
    await log('info', 'service:schedule-toggle', { jobId, enabled: Boolean(enabled) });
    return scheduler ? scheduler.state_view() : { jobs: [] };
  }

  // -------------------------------------------------------------------------
  // 调度任务实现（与 Scheduler 装配）
  // -------------------------------------------------------------------------

  async function runIntraday() {
    const c = await loadCore();
    const clock = calendar.shanghaiClock();
    const asOf = clock?.date || todayShanghai();
    const warnings = [];
    let index = [];
    let etf = [];
    try {
      if (typeof c.sources.fetchIndexQuotes === 'function') index = await c.sources.fetchIndexQuotes(INTRA_INDEX_SECIDS);
    } catch (err) {
      warnings.push(`指数快照失败：${err.message}`);
    }
    try {
      if (typeof c.sources.fetchEtfQuotes === 'function') etf = await c.sources.fetchEtfQuotes(INTRA_ETF_SECIDS);
    } catch (err) {
      warnings.push(`ETF 快照失败：${err.message}`);
    }
    const payload = { asOf, at: nowIso(), index, etf, warnings };
    await store.writeCache('intraday/latest.json', payload, asOf);
    await log('info', 'service:intraday', { asOf, index: index.length, etf: etf.length, warnings: warnings.length });
    return { summary: `盘中快照 ${asOf}：指数 ${index.length} 条 / ETF ${etf.length} 条`, warnings, asOf };
  }

  async function runClose() {
    return withPipeline('close', async () => {
      const warnings = [];
      const c = await loadCore();
      const cfg = await getConfigFull();
      let pool = null;
      let review = null;
      let paperSummary = null;

      try {
        pool = await rebuildPool({ force: true, warnings });
      } catch (err) {
        warnings.push(`基金池重建失败：${err.message}`);
      }

      try {
        const date = todayShanghai();
        // 注入精确交易日历（处理国庆/调休），拿不到时模拟盘回退到周一~五规则
        let tradeDates = null;
        try {
          tradeDates = await calendar.getTradeDates({ days: 400 });
        } catch (err) {
          warnings.push(`交易日历加载失败（按周一~五判定 T+1）：${err.message}`);
        }
        if (typeof c.paper.ledger.resolvePending === 'function') {
          const navLookup = async (code) => {
            const nav = await c.sources.fetchNav(code, { force: true });
            const last = nav?.points?.[nav.points.length - 1];
            return last ? { nav: last.nav, navDate: last.date } : null;
          };
          paperSummary = await c.paper.ledger.resolvePending(navLookup, tradeDates?.length ? { tradeDates } : {});
        }
        const accounts = await c.paper.ledger.listAccounts();
        for (const account of accounts) {
          // 为快照准备当前净值表：优先联网/缓存拿最新点，失败则交给 takeSnapshot 的本地兜底
          const navMap = {};
          try {
            const positions = await c.paper.ledger.computePositions(account.id);
            for (const pos of positions || []) {
              try {
                const nav = await c.sources.fetchNav(pos.code, { force: false });
                const last = nav?.points?.[nav.points.length - 1];
                if (last?.nav > 0) navMap[pos.code] = { nav: last.nav, navDate: last.date };
              } catch {
                /* 单只失败不影响整体 */
              }
            }
          } catch (err) {
            warnings.push(`账户 ${account.name} 持仓读取失败：${err.message}`);
          }
          if (typeof c.paper.value?.takeSnapshot === 'function') {
            await c.paper.value.takeSnapshot(account.id, date, Object.keys(navMap).length ? navMap : null);
          }
        }
      } catch (err) {
        warnings.push(`模拟盘收盘处理失败：${err.message}`);
      }

      try {
        await listWatchlist({ refresh: true });
      } catch (err) {
        warnings.push(`自选净值刷新失败：${err.message}`);
      }

      try {
        review = await generateReport({ type: 'daily', date: todayShanghai() });
      } catch (err) {
        warnings.push(`当日复盘生成失败：${err.message}`);
      }

      const summary = `收盘作业完成：推荐 ${pool?.advices?.length || 0} 只 / 复盘${review ? '已生成' : '未生成'} / 模拟盘${paperSummary ? `补录 ${paperSummary.resolved || 0} 笔` : '跳过'}`;
      await log('info', 'service:close', { summary, warnings: warnings.length });
      return { summary, warnings, poolBuiltAt: pool?.builtAt || null, reviewDate: review?.date || null };
    });
  }

  return {
    // 基础
    getHealth,
    getStatus,
    getConfig,
    patchConfig,
    resetConfig,
    // 刷新/数据
    refresh,
    getMacro,
    getPool,
    getFund,
    getRecommend,
    // 计划
    getPlan,
    generatePlan,
    // 模拟盘
    paperListAccounts,
    paperCreateAccount,
    paperListTransactions,
    paperAddTransaction,
    paperDeleteTransaction,
    paperPortfolio,
    paperSnapshots,
    paperMetrics,
    // 自选
    listWatchlist,
    addWatchlist,
    removeWatchlist,
    // 复盘
    listReports,
    generateReport,
    getReport,
    // 调度
    getSchedule,
    runSchedule,
    toggleSchedule,
    // 调度任务（供 Scheduler 注入）
    runIntraday,
    runClose,
    // 测试/内部
    _rebuildPool: rebuildPool,
    _loadCore: loadCore,
    _log: log,
    _isBusy: () => Boolean(pipeline),
  };
}
