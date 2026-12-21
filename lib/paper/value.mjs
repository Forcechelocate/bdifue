// 哈基金 · 模拟盘估值（组合 / 快照 / 指标）
//
// 存储：
//   paper/snapshots/<accountId>/<YYYY-MM-DD>.json   每日收盘估值快照（saveSnapshot 原子写）
//
// 口径：
//   - loadPortfolio 的 cash 为现金余额，reservedCash 为待确认买入占用，availableCash 可直接再买；
//   - total = cash + marketValue（持仓按 navMap 给的最新净值估，缺省退回「流水里最近一次确认净值」，
//     再缺省按成本估值并标记 estimated=true）；pending 为尚未确认净值的流水（不计入市值）；
//   - Snapshot 的 netDeposits = 初始资金 + 累计 cashIn - 累计 cashOut；
//     totalPnl = total - netDeposits；returnPct = totalPnl / netDeposits；
//     dayPnl = 当日 total 变化 - 当日外部资金净流入（无上一份快照时为 null）；
//   - computeMetrics 用「链式日收益」：r_i = (V_i - 当日净流入) / V_{i-1} - 1，
//     年化收益 = (1+totalReturn)^(252/days)-1；波动率 = 日收益标准差 × √252；
//     夏普 = (日均收益 - 无风险日利率) / 标准差 × √252（默认年化 2%）；
//     最大回撤 = 复利净值曲线相对历史高点的最大跌幅（正数表示跌幅大小）；
//     胜率 = 上涨日 / 有收益日；超额收益 = 组合区间收益 - 基准区间收益。
//   - 注意：本文件不引入写队列（ledger 的导出函数各自串行），只保证单文件原子写。

import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { dataDir, readJson, readCache, writeJson } from '../store.mjs';
import { listAccounts, listTransactions, computeCash, computePositions, todayShanghai, daysBetween, PaperError } from './ledger.mjs';
import { round2, round4 } from './fee.mjs';

const TRADING_DAYS = 252;
const DEFAULT_RISK_FREE = 0.02;
const EPS = 1e-12;

function fail(code, message, details = null) {
  throw new PaperError(code, message, details);
}

function round6(n) {
  return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : null;
}

function copy(obj) {
  return obj === undefined ? obj : JSON.parse(JSON.stringify(obj));
}

function isDateString(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function snapshotPath(accountId, date) {
  return path.join(dataDir(), 'paper', 'snapshots', String(accountId), `${date}.json`);
}

async function existsAccount(accountId) {
  const accounts = await listAccounts();
  const account = accounts.find((a) => a.id === accountId);
  if (!account) fail('PAPER_ACCOUNT_NOT_FOUND', `账户不存在：${accountId}`, { accountId });
  return account;
}

/** 交易流水里每只基金最新一次确认的净值 {code: {nav, navDate}} */
function latestTxNavs(txs) {
  const map = new Map();
  for (const t of txs) {
    if (t.status !== 'done' || !t.code || !(Number(t.nav) > 0)) continue;
    const prev = map.get(t.code);
    const navDate = t.navDate || t.tradeDate || null;
    if (!prev || (t.ts || 0) >= (prev.ts || 0)) {
      map.set(t.code, { nav: Number(t.nav), navDate, ts: t.ts || 0 });
    }
  }
  return map;
}

/** 持仓相关代码（买/卖/分红的全部代码；用于尝试本地 nav 缓存） */
function heldCodes(txs) {
  const set = new Set();
  for (const t of txs) {
    if (t.status === 'done' && t.code && t.type !== 'cashIn' && t.type !== 'cashOut') set.add(t.code);
  }
  return [...set];
}

/** 尝试从 data 层本地缓存 cache/nav/<code>.json 取最新净值（收盘作业未显式传 navMap 时兜底） */
async function latestCachedNavs(codes) {
  const map = new Map();
  for (const code of codes) {
    const cached = await readCache(`nav/${code}.json`, 0);
    const payload = cached?.value;
    const points = Array.isArray(payload?.points) ? payload.points : Array.isArray(payload) ? payload : null;
    const last = points && points.length ? points[points.length - 1] : null;
    if (last && Number(last.nav) > 0) map.set(code, { nav: Number(last.nav), navDate: last.date || cached?.asOf || null });
  }
  return map;
}

/**
 * 读账户组合（供 UI / 快照 / 复盘使用）。
 * @param {string} accountId
 * @param {Record<string, number|{nav:number}>|Map<string, any>} [navMap] 最新净值
 * @returns {Promise<{accountId,account,kind,cash,reservedCash,availableCash,marketValue,total,positions,pending,ts}>}
 */
export async function loadPortfolio(accountId, navMap = null) {
  const account = await existsAccount(accountId);
  const txs = await listTransactions({ accountId });
  const cashInfo = await computeCash(accountId);
  const positions = await computePositions(accountId, navMap);
  const pending = txs
    .filter((t) => t.status === 'pending')
    .map((t) => ({
      id: t.id,
      type: t.type,
      code: t.code,
      name: t.name,
      tradeDate: t.tradeDate,
      expectedNavDate: t.expectedNavDate || null,
      amount: t.amount,
      shares: t.shares,
      confidence: t.confidence,
      note: t.note,
    }));
  const marketValue = round2(positions.reduce((sum, p) => sum + (p.marketValue || 0), 0));
  const total = round2(cashInfo.cash + marketValue);
  return {
    accountId,
    account: copy(account),
    kind: account.kind,
    cash: round2(cashInfo.cash),
    reservedCash: round2(cashInfo.reserved),
    availableCash: round2(cashInfo.available),
    marketValue,
    total,
    positions,
    pending,
    ts: Date.now(),
  };
}

/** 读某账户全部快照（升序），以及最近一份快照 */
async function readSnapshots(accountId) {
  const dir = path.join(dataDir(), 'paper', 'snapshots', String(accountId));
  let names;
  try {
    names = await readdir(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const files = names.filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort();
  const snaps = [];
  for (const file of files) {
    const raw = await readJson(path.join(dir, file), null);
    if (raw && isDateString(raw.date)) snaps.push(raw);
  }
  return snaps.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * 生成（或覆盖）某日收盘快照。同一天重复调用结果幂等（覆盖写）。
 * @param {string} accountId
 * @param {string|{date?:string, navMap?:object}} [asOf] 快照日期，默认上海今天；兼容只传日期字符串
 * @param {Record<string, number|{nav:number}>} [navMap] 最新净值（收盘作业由 service 传入时通常为空）
 * @returns {Promise<Snapshot>} {date,accountId,cash,reservedCash,marketValue,total,dayPnl,totalPnl,returnPct,netDeposits,holdings,ts}
 */
export async function takeSnapshot(accountId, asOf, navMap = null) {
  const account = await existsAccount(accountId);
  const date = isDateString(asOf) ? asOf : isDateString(asOf?.date) ? asOf.date : todayShanghai();
  const explicitNavMap = navMap && typeof navMap === 'object' ? navMap : asOf?.navMap && typeof asOf.navMap === 'object' ? asOf.navMap : null;
  const snapshots = await readSnapshots(accountId);
  const prev = snapshots.filter((s) => s.date < date).pop() || null;
  const txs = await listTransactions({ accountId });

  // 净值来源优先级：显式 navMap > 上一份快照里记录的净值（比流水更新） > 流水里最近一次确认净值
  let effectiveNavMap = explicitNavMap;
  if (!effectiveNavMap) {
    const txNavs = latestTxNavs(txs);
    const merged = new Map();
    for (const [code, info] of txNavs) merged.set(code, info);
    for (const h of prev?.holdings || []) {
      if (!h || !h.code || !(Number(h.lastNav) > 0)) continue;
      const cur = merged.get(h.code);
      const hDate = h.navDate || '';
      if (!cur || hDate >= (cur.navDate || '')) merged.set(h.code, { nav: Number(h.lastNav), navDate: hDate || null });
    }
    // 再尝试 data 层本地 nav 缓存（service 收盘作业只传日期、不传 navMap 时也能拿到新净值）
    const cachedNavs = await latestCachedNavs(heldCodes(txs));
    for (const [code, info] of cachedNavs) {
      const cur = merged.get(code);
      if (!cur || (info.navDate || '') >= (cur.navDate || '')) merged.set(code, info);
    }
    effectiveNavMap = Object.fromEntries([...merged.entries()].map(([code, info]) => [code, info.nav]));
  }

  const portfolio = await loadPortfolio(accountId, effectiveNavMap);

  const done = txs.filter((t) => t.status === 'done');
  const netDeposits = round2(
    (Number(account.initialCash) || 0)
    + done.filter((t) => t.type === 'cashIn').reduce((s, t) => s + (Number(t.amount) || 0), 0)
    - done.filter((t) => t.type === 'cashOut').reduce((s, t) => s + (Number(t.amount) || 0), 0)
  );
  const totalPnl = round2(portfolio.total - netDeposits);
  const returnPct = netDeposits > 0 ? round6(totalPnl / netDeposits) : null;

  let dayPnl = null;
  if (prev) {
    const flows = done
      .filter((t) => (t.type === 'cashIn' || t.type === 'cashOut') && t.tradeDate > prev.date && t.tradeDate <= date)
      .reduce((s, t) => s + (t.type === 'cashIn' ? 1 : -1) * (Number(t.amount) || 0), 0);
    dayPnl = round2(portfolio.total - (Number(prev.total) || 0) - flows);
  }

  const snapshot = {
    date,
    accountId,
    ts: Date.now(),
    cash: portfolio.cash,
    reservedCash: portfolio.reservedCash,
    marketValue: portfolio.marketValue,
    total: portfolio.total,
    dayPnl,
    totalPnl,
    returnPct,
    netDeposits,
    holdings: portfolio.positions.map((p) => ({
      code: p.code,
      name: p.name,
      shares: p.shares,
      costAmount: p.costAmount,
      avgCost: p.avgCost,
      lastNav: p.lastNav,
      navDate: p.navDate || null,
      marketValue: p.marketValue,
      pnl: p.pnl,
      pnlPct: p.pnlPct,
      estimated: p.estimated,
    })),
  };
  await writeJson(snapshotPath(accountId, date), snapshot);
  return copy(snapshot);
}

/**
 * 列出快照（按日期升序）。
 * @param {string} accountId
 * @param {{from?:string, to?:string}} [opts]
 * @returns {Promise<object[]>}
 */
export async function listSnapshots(accountId, { from, to } = {}) {
  await existsAccount(accountId);
  let snaps = await readSnapshots(accountId);
  if (from && isDateString(String(from))) snaps = snaps.filter((s) => s.date >= String(from));
  if (to && isDateString(String(to))) snaps = snaps.filter((s) => s.date <= String(to));
  return snaps.map(copy);
}

/** 把 benchmarkSeries 归一化成 [{date,value}]（支持 {date,nav|value|total} 与纯数字数组） */
function normalizeBenchmark(series) {
  if (!Array.isArray(series) || !series.length) return [];
  return series
    .map((item, index) => {
      if (typeof item === 'number') return { date: null, value: item, index };
      if (!item || typeof item !== 'object') return null;
      const value = Number(item.nav ?? item.value ?? item.total ?? item.close);
      return Number.isFinite(value) && value > 0 ? { date: isDateString(item.date) ? item.date : null, value, index } : null;
    })
    .filter(Boolean)
    .sort((a, b) => (a.date && b.date ? (a.date < b.date ? -1 : 1) : a.index - b.index));
}

/** 逐快照日对齐基准（取不晚于该日的最后一个基准值） */
function alignBenchmark(benchmark, dates) {
  if (!benchmark.length || !dates.length) return [];
  const aligned = [];
  let cursor = 0;
  let last = null;
  for (const date of dates) {
    if (benchmark[0].date) {
      while (cursor < benchmark.length && benchmark[cursor].date && benchmark[cursor].date <= date) {
        last = benchmark[cursor].value;
        cursor++;
      }
    } else {
      // 无日期的序列：按快照序号线性对齐
      const idx = Math.min(benchmark.length - 1, dates.indexOf(date));
      last = benchmark[idx].value;
    }
    aligned.push(last);
  }
  return aligned;
}

function mean(arr) {
  return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0;
}

function stddev(arr) {
  if (arr.length < 2) return null;
  const m = mean(arr);
  const variance = arr.reduce((s, x) => s + (x - m) ** 2, 0) / (arr.length - 1);
  return Math.sqrt(variance);
}

/**
 * 由日频快照计算区间指标。
 * @param {string} accountId
 * @param {{from?:string, to?:string, benchmarkSeries?:Array, riskFreeRate?:number}} [opts]
 *   benchmarkSeries: [{date,nav}] 或 [number, ...]（基准净值序列，与快照日对齐）
 * @returns {Promise<object>} {totalReturn, annualized, maxDrawdown, volatility, sharpe, winRate,
 *   benchmarkReturn, excess, days, ...}；样本不足时相应字段为 null，days 为收益观测数
 */
export async function computeMetrics(accountId, { from, to, benchmarkSeries = null, riskFreeRate = DEFAULT_RISK_FREE } = {}) {
  await existsAccount(accountId);
  let snaps = await readSnapshots(accountId);
  if (from && isDateString(String(from))) snaps = snaps.filter((s) => s.date >= String(from));
  if (to && isDateString(String(to))) snaps = snaps.filter((s) => s.date <= String(to));
  const txs = await listTransactions({ accountId });
  const flowByDate = new Map();
  for (const t of txs) {
    if (t.status !== 'done' || (t.type !== 'cashIn' && t.type !== 'cashOut')) continue;
    const delta = (t.type === 'cashIn' ? 1 : -1) * (Number(t.amount) || 0);
    flowByDate.set(t.tradeDate, (flowByDate.get(t.tradeDate) || 0) + delta);
  }

  const dates = snaps.map((s) => s.date);
  const values = snaps.map((s) => Number(s.total) || 0);
  const returns = [];
  const series = [];
  if (snaps.length) series.push({ date: dates[0], total: values[0], return: null });
  for (let i = 1; i < snaps.length; i++) {
    const prevValue = values[i - 1];
    const flow = flowByDate.get(dates[i]) || 0;
    const r = prevValue > EPS ? (values[i] - flow) / prevValue - 1 : null;
    if (r !== null) returns.push(r);
    series.push({ date: dates[i], total: values[i], return: r === null ? null : round6(r) });
  }

  const days = returns.length;
  // 样本不足（区间只有 1 份快照）时不做「成立以来收益」冒充区间收益，由调用方按需展示快照 totalPnl
  const totalReturn = returns.length
    ? round6(returns.reduce((acc, r) => acc * (1 + r), 1) - 1)
    : null;

  const annualized = totalReturn !== null && days > 0
    ? round6(Math.pow(1 + totalReturn, TRADING_DAYS / days) - 1)
    : null;
  const vol = stddev(returns);
  const volatility = vol === null ? null : round6(vol * Math.sqrt(TRADING_DAYS));
  const meanReturn = returns.length ? mean(returns) : null;
  const sharpe = vol !== null && vol > EPS && meanReturn !== null
    ? round6(((meanReturn - riskFreeRate / TRADING_DAYS) / vol) * Math.sqrt(TRADING_DAYS))
    : null;

  let equity = 1;
  let peak = 1;
  let maxDrawdown = 0;
  for (const r of returns) {
    equity *= 1 + r;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak > EPS ? (peak - equity) / peak : 0);
  }
  maxDrawdown = round6(maxDrawdown);

  const winDays = returns.filter((r) => r > 0).length;
  const winRate = returns.length ? round6(winDays / returns.length) : null;

  // 基准
  let benchmarkReturn = null;
  let excess = null;
  const benchmark = normalizeBenchmark(benchmarkSeries);
  if (benchmark.length) {
    if (benchmark[0].date && dates.length) {
      const aligned = alignBenchmark(benchmark, dates).filter((v) => Number.isFinite(v));
      if (aligned.length >= 2) benchmarkReturn = round6(aligned[aligned.length - 1] / aligned[0] - 1);
    } else if (benchmark.length >= 2) {
      benchmarkReturn = round6(benchmark[benchmark.length - 1].value / benchmark[0].value - 1);
    }
  }
  if (benchmarkReturn !== null && totalReturn !== null) excess = round6(totalReturn - benchmarkReturn);

  return {
    totalReturn,
    annualized,
    maxDrawdown,
    volatility,
    sharpe,
    winRate,
    benchmarkReturn,
    excess,
    days,
    periodDays: snaps.length ? daysBetween(dates[0], dates[dates.length - 1]) + 1 : 0,
    startDate: dates[0] || null,
    endDate: dates[dates.length - 1] || null,
    startTotal: snaps.length ? round2(values[0]) : null,
    endTotal: snaps.length ? round2(values[values.length - 1]) : null,
    netDeposits: snaps.length ? round2(Number(snaps[snaps.length - 1].netDeposits) || 0) : null,
    winDays,
    bestDay: returns.length ? round6(Math.max(...returns)) : null,
    worstDay: returns.length ? round6(Math.min(...returns)) : null,
    riskFreeRate: Number(riskFreeRate) || 0,
    snapshotCount: snaps.length,
    series,
  };
}
