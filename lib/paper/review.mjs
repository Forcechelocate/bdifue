// 哈基金 · 模拟盘复盘（daily / weekly / monthly）
//
// 产物（与 docs/contracts.md §2 / §11 一致）：
//   reports/<type>-<date>.json   Review 对象（含 markdown 全文）
//   reports/<type>-<date>.md     markdown 报告
//
// 复盘内容：
//   1) 区间收益 / 年化 / 最大回撤 / 波动率 / 夏普 / 胜率 / 基准与超额（来自 value.computeMetrics）
//   2) 期末持仓（含浮盈浮亏、信心加权）
//   3) 区间持仓变化（对比期初前最近一份快照）
//   4) 买卖归因（每笔已确认交易对收益的贡献，来自 ledger.computeAttribution）
//   5) 建议 vs 实操（读 pool/latest.json 的 advices；没有推荐数据时留空并显式标注）
//   6) 下一期建议占位 + notes
//
// 账户选择：generateReview 契约中没有 accountId，默认选「最近有交易流水」的账户
//（都没有则选第一个账户，即实盘镜像）。可传 accountId 覆盖，供多账户/UI 使用。
// 基准：契约给 service 在 metric 层注入 benchmarkSeries；本文件额外尝试读
// cache/benchmark.json（{points:[{date,nav}]} 或 [{date,nav}]），读不到则基准留空。

import fsp from 'node:fs/promises';
import path from 'node:path';
import { readJson, readCache, writeJson, dataDir } from '../store.mjs';
import { DEFAULT_CONFIG } from '../config.mjs';
import { DISCLAIMER, DATA_DISCLAIMER } from '../constants.mjs';
import { listAccounts, listTransactions, computeAttribution, todayShanghai, daysBetween, PaperError } from './ledger.mjs';
import { loadPortfolio, listSnapshots, computeMetrics } from './value.mjs';
import { round2 } from './fee.mjs';

const TYPES = ['daily', 'weekly', 'monthly'];
const TYPE_LABEL = { daily: '每日', weekly: '每周', monthly: '每月' };
const ACTION_LABEL = { buy: '买入', observe: '观察', hold: '持有', reduce: '减仓', avoid: '回避' };
/** 原子写文本（临时文件 + rename），用于 markdown 报告 */
async function writeText(rel, text) {
  const abs = path.resolve(dataDir(), rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmp, String(text), 'utf8');
  await fsp.rename(tmp, abs);
  return abs;
}

const ADVICE_FILE_CANDIDATES = ['pool/latest.json', 'recommend/latest.json', 'recommend.json', 'cache/recommend.json'];
const BENCH_FILE_CANDIDATES = ['cache/benchmark.json', 'pool/benchmark.json', 'benchmark.json'];
const EPS = 1e-12;

function fail(code, message, details = null) {
  throw new PaperError(code, message, details);
}

function copy(obj) {
  return obj === undefined ? obj : JSON.parse(JSON.stringify(obj));
}

function isDateString(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function periodFor(type, date) {
  if (type === 'daily') return { periodStart: date, periodEnd: date };
  if (type === 'weekly') return { periodStart: addDays(date, -6), periodEnd: date };
  return { periodStart: `${date.slice(0, 7)}-01`, periodEnd: date };
}

function pct(v, digits = 2) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  const n = Number(v) * 100;
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}%`;
}

function pctAbs(v, digits = 2) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  return `${(Number(v) * 100).toFixed(digits)}%`;
}

function money(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  const sign = n < 0 ? '-' : '';
  const [int, frac] = Math.abs(n).toFixed(2).split('.');
  return `${sign}¥${int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${frac}`;
}

function num(v, digits = 2) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  return Number(v).toFixed(digits);
}

/** 选复盘账户：优先最近有流水的账户，其次第一个账户 */
async function pickAccount(accountId) {
  const accounts = await listAccounts();
  if (!accounts.length) fail('PAPER_NO_ACCOUNT', '没有任何模拟盘账户');
  if (accountId) {
    const hit = accounts.find((a) => a.id === accountId);
    if (!hit) fail('PAPER_ACCOUNT_NOT_FOUND', `账户不存在：${accountId}`, { accountId });
    return hit;
  }
  let best = null;
  for (const account of accounts) {
    const txs = await listTransactions({ accountId: account.id });
    const lastTs = txs.reduce((m, t) => Math.max(m, Number(t.ts) || 0), 0);
    const createdAt = Number(account.createdAt) || 0;
    // 依次比较：最近流水时间 > 账户创建时间 > 虚拟账户优先；完全平局时取列表中靠后者
    if (!best) {
      best = { account, lastTs, createdAt };
      continue;
    }
    const better =
      lastTs > best.lastTs
      || (lastTs === best.lastTs && createdAt > best.createdAt)
      || (lastTs === best.lastTs && createdAt === best.createdAt && account.kind === 'virtual' && best.account.kind !== 'virtual');
    if (better) best = { account, lastTs, createdAt };
  }
  return best ? best.account : accounts[0];
}

/** 读最近一次推荐（pool/latest.json 由 service 写入，advices 为 Advice[]） */
async function loadAdvices() {
  for (const rel of ADVICE_FILE_CANDIDATES) {
    const raw = await readJson(rel, null);
    if (!raw) continue;
    const list = Array.isArray(raw) ? raw : Array.isArray(raw.advices) ? raw.advices : Array.isArray(raw.rows) ? raw.rows : null;
    if (Array.isArray(list) && list.length) {
      return { source: rel, builtAt: raw.builtAt || null, asOf: raw.tradeDate || null, advices: list };
    }
  }
  return { source: null, builtAt: null, asOf: null, advices: [] };
}

/** 读本地缓存的基准净值序列（可缺省） */
async function loadBenchmarkSeries() {
  for (const rel of BENCH_FILE_CANDIDATES) {
    const raw = await readJson(rel, null);
    if (!raw) continue;
    const points = Array.isArray(raw) ? raw : Array.isArray(raw.points) ? raw.points : Array.isArray(raw.nav) ? raw.nav : null;
    if (points && points.length) return points;
  }
  // 本地 nav 缓存兜底（收盘/盘中刷新时 data 层会写 cache/nav/<code>.json）
  const code = DEFAULT_CONFIG.benchmark?.code;
  if (code) {
    const cached = await readCache(`nav/${code}.json`, 0);
    const payload = cached?.value;
    const points = Array.isArray(payload?.points) ? payload.points : Array.isArray(payload) ? payload : null;
    if (points && points.length) return points.map((p) => ({ date: p.date, nav: p.nav }));
  }
  return null;
}

function normalizeAdvice(a) {
  const action = String(a?.action || '').toLowerCase();
  return {
    code: a?.code ? String(a.code) : null,
    name: a?.name ? String(a.name) : '',
    score: a?.score ?? a?.total ?? null,
    action,
    actionLabel: ACTION_LABEL[action] || (action || '—'),
    confidence: a?.confidence ?? null,
    reasons: Array.isArray(a?.reasons) ? a.reasons : [],
    risks: Array.isArray(a?.risks) ? a.risks : [],
  };
}

/** 建议 vs 实操：对照区间内实际买卖 */
function buildAdviceVsActual(advices, periodTxs, positions) {
  if (!advices.length) {
    return { rows: [], missing: true, note: '未找到推荐数据（pool/latest.json），本期「建议 vs 实操」无法对照；请先刷新基金池。' };
  }
  const bought = new Map();
  const sold = new Map();
  for (const t of periodTxs) {
    if (t.status !== 'done' || !t.code) continue;
    if (t.type === 'buy') bought.set(t.code, round2((bought.get(t.code) || 0) + (Number(t.amount) || 0)));
    if (t.type === 'sell') sold.set(t.code, round2((sold.get(t.code) || 0) + (Number(t.amount) || 0)));
  }
  const heldMap = new Map(positions.map((p) => [p.code, p]));
  const rows = advices.slice(0, 20).map((raw) => {
    const adv = normalizeAdvice(raw);
    const boughtAmount = bought.get(adv.code) || 0;
    const soldAmount = sold.get(adv.code) || 0;
    const position = heldMap.get(adv.code) || null;
    let actualLabel = '未操作';
    if (boughtAmount > 0) actualLabel = `买入 ${money(boughtAmount)}`;
    else if (soldAmount > 0) actualLabel = `卖出 ${money(soldAmount)}`;
    else if (position) actualLabel = `持有 ${num(position.shares)} 份`;
    const expectBuy = adv.action === 'buy';
    const expectSell = adv.action === 'reduce' || adv.action === 'avoid';
    let match = '—';
    if (expectBuy) match = boughtAmount > 0 ? '已执行' : '未执行';
    else if (expectSell) match = soldAmount > 0 ? '已执行' : '未执行';
    return {
      code: adv.code,
      name: adv.name,
      suggestedAction: adv.actionLabel,
      score: adv.score,
      confidence: adv.confidence,
      actual: actualLabel,
      boughtAmount,
      soldAmount,
      positionShares: position ? position.shares : 0,
      match,
      reasons: adv.reasons.slice(0, 3),
      risks: adv.risks.slice(0, 3),
    };
  });
  return { rows, missing: false, note: '对照口径：区间内该基金的实际买入/卖出/持有情况；未操作指本期无该基金流水。' };
}

/** 对比期初快照与当前持仓，得出变化 */
function buildChanges(prevSnapshot, positions, periodTxs) {
  const prevMap = new Map((prevSnapshot?.holdings || []).map((h) => [h.code, h]));
  const curMap = new Map(positions.map((p) => [p.code, p]));
  const codes = new Set([...prevMap.keys(), ...curMap.keys()]);
  const rows = [];
  for (const code of codes) {
    const prev = prevMap.get(code);
    const cur = curMap.get(code);
    const prevShares = Number(prev?.shares) || 0;
    const curShares = Number(cur?.shares) || 0;
    const deltaShares = round2(curShares - prevShares);
    if (Math.abs(deltaShares) < 0.005 && prev && cur) continue; // 无变化的持仓不逐条列出
    let status = 'unchanged';
    if (!prev && cur) status = 'added';
    else if (prev && !cur) status = 'closed';
    else if (deltaShares > 0) status = 'increased';
    else if (deltaShares < 0) status = 'decreased';
    rows.push({
      code,
      name: cur?.name || prev?.name || '',
      status,
      prevShares: round2(prevShares),
      currShares: round2(curShares),
      deltaShares,
      prevMarketValue: prev ? round2(prev.marketValue) : 0,
      currMarketValue: cur ? round2(cur.marketValue) : 0,
      deltaMarketValue: round2((cur?.marketValue || 0) - (prev?.marketValue || 0)),
      lastNav: cur?.lastNav ?? prev?.lastNav ?? null,
      pnlPct: cur?.pnlPct ?? null,
    });
  }
  rows.sort((a, b) => Math.abs(b.deltaMarketValue) - Math.abs(a.deltaMarketValue));
  const summary = {
    prevDate: prevSnapshot?.date || null,
    prevTotal: prevSnapshot ? round2(prevSnapshot.total) : null,
    prevMarketValue: prevSnapshot ? round2(prevSnapshot.marketValue) : null,
    prevCash: prevSnapshot ? round2(prevSnapshot.cash) : null,
    currency: 'CNY',
    tradeCount: periodTxs.filter((t) => t.status === 'done').length,
    buyCount: periodTxs.filter((t) => t.status === 'done' && t.type === 'buy').length,
    sellCount: periodTxs.filter((t) => t.status === 'done' && t.type === 'sell').length,
    dividendCount: periodTxs.filter((t) => t.status === 'done' && t.type === 'dividend').length,
  };
  return { rows, summary };
}

function buildNotes({ type, date, period, account, metrics, portfolio, pending, adviceMissing, benchmarkMissing, prevSnapshot }) {
  const notes = [];
  const label = TYPE_LABEL[type];
  notes.push(`本期为${label}复盘：${period.periodStart} ~ ${period.periodEnd}（${account.name} / ${account.kind === 'mirror' ? '实盘镜像' : '策略模拟'}）。`);
  if (metrics.snapshotCount < 2) {
    notes.push(`本区间快照数不足（${metrics.snapshotCount} 份），收益/波动/夏普等指标无法完整计算，仅展示期末持仓。建议交易日收盘后自动快照（schedule close 任务）连续积累。`);
  }
  if (pending.length) {
    notes.push(`有 ${pending.length} 笔流水等待净值确认（pending），未计入本期市值：${pending.map((p) => `${p.code || p.type}@${p.tradeDate}`).join('、')}。`);
  }
  if (!prevSnapshot) {
    notes.push('未找到期初快照，持仓变化以「当前持仓 vs 无」展示。');
  }
  if (adviceMissing) notes.push('推荐数据缺失（pool/latest.json），建议 vs 实操留空。');
  if (benchmarkMissing) notes.push('基准净值序列缺失，benchmarkReturn/excess 未计算；service 计算指标时会注入基准，复盘 markdown 中显示为 —。');
  if (portfolio.positions.length === 0) notes.push('期末无持仓，当前为纯现金状态。');
  notes.push('下一期建议：待接入推荐引擎自动生成（占位）。当前可参考「建议 vs 实操」中未执行的买入建议并结合风险偏好决策。');
  notes.push('复盘基于模拟盘本地流水与日频快照，不含真实账户资金；交易时间按 T 日 15:00 规则处理，费率为估算值。');
  return notes;
}

function table(headers, rows) {
  const esc = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const lines = [`| ${headers.map(esc).join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`];
  for (const row of rows) lines.push(`| ${row.map(esc).join(' | ')} |`);
  return lines.join('\n');
}

function buildMarkdown(review) {
  const { type, date, periodStart, periodEnd, metrics, holdings, changes, attribution, adviceVsActual, notes, account } = review;
  const label = TYPE_LABEL[type] || type;
  const totals = review.attributionTotals || { realized: 0, dividends: 0, fees: 0, net: 0 };
  const out = [];
  out.push(`# 哈基金 · 模拟盘${label}复盘（${date}）`);
  out.push('');
  out.push(`- 账户：**${account.name}**（${account.kind === 'mirror' ? '实盘镜像' : '策略模拟'}，id: ${account.id}）`);
  out.push(`- 区间：${periodStart} ~ ${periodEnd}（${daysBetween(periodStart, periodEnd) + 1} 个自然日）`);
  out.push(`- 生成时间：${review.generatedAt || new Date().toISOString()}`);
  out.push('');
  out.push('## 一、收益与风险');
  out.push('');
  out.push(table(['指标', '数值'], [
    ['区间收益', pct(metrics.totalReturn)],
    ['年化收益', pct(metrics.annualized)],
    ['最大回撤', metrics.maxDrawdown === null ? '—' : `-${pctAbs(metrics.maxDrawdown)}`],
    ['年化波动率', pctAbs(metrics.volatility)],
    ['夏普比率', num(metrics.sharpe)],
    ['胜率', pctAbs(metrics.winRate)],
    ['基准收益', pct(metrics.benchmarkReturn)],
    ['超额收益', pct(metrics.excess)],
    ['收益观测天数', metrics.days ?? 0],
    ['期末总资产', money(review.total)],
    ['净投入', money(metrics.netDeposits)],
  ]));
  out.push('');
  out.push('## 二、期末持仓');
  out.push('');
  if (holdings.length) {
    out.push(table(['代码', '名称', '份额', '成本', '最新净值', '市值', '浮盈', '收益率', '信心'], holdings.map((h) => [
      h.code, h.name || '—', num(h.shares), money(h.costAmount), num(h.lastNav, 4),
      money(h.marketValue), money(h.pnl), pct(h.pnlPct), h.confidenceAvg === null ? '—' : `${num(h.confidenceAvg, 1)} 星`,
    ])));
  } else {
    out.push('_无持仓（纯现金）_');
  }
  out.push('');
  out.push(`现金：${money(review.cash)}（可用 ${money(review.availableCash)}，待确认占用 ${money(review.reservedCash)}），持仓市值：${money(review.marketValue)}，总资产：${money(review.total)}。`);
  out.push('');
  out.push('## 三、持仓变化');
  out.push('');
  if (changes && changes.length) {
    const statusLabel = { added: '新进', increased: '加仓', decreased: '减仓', closed: '清仓', unchanged: '不变' };
    out.push(table(['代码', '名称', '变化', '期初份额', '期末份额', '份额变动', '市值变动', '收益率'], changes.map((c) => [
      c.code, c.name || '—', statusLabel[c.status] || c.status, num(c.prevShares), num(c.currShares),
      (c.deltaShares >= 0 ? '+' : '') + num(c.deltaShares), money(c.deltaMarketValue), pct(c.pnlPct),
    ])));
  } else {
    out.push('_期初无持仓或持仓无变化。_');
  }
  out.push('');
  out.push('## 四、交易归因');
  out.push('');
  if (attribution && attribution.length) {
    out.push(table(['日期', '类型', '代码', '金额', '费用', '收益贡献', '说明'], attribution.map((r) => [
      r.tradeDate,
      { buy: '买入', sell: '卖出', dividend: '分红' }[r.type] || r.type,
      r.code || '—',
      money(r.amount),
      money(r.fee),
      `${r.contribution >= 0 ? '+' : ''}${money(r.contribution)}`,
      r.detail,
    ])));
    out.push('');
    out.push(`合计：已实现 ${money(totals.realized)}，分红 ${money(totals.dividends)}，买入费用拖累 ${money(totals.fees)}，贡献净额 ${money(totals.net)}。`);
    out.push('');
    out.push(`> ${review.attributionNote || ''}`);
  } else {
    out.push('_本期无已确认交易。_');
  }
  out.push('');
  out.push('## 五、建议 vs 实操');
  out.push('');
  if (adviceVsActual && adviceVsActual.length) {
    out.push(table(['代码', '名称', '建议', '实操', '是否执行', '建议理由'], adviceVsActual.map((r) => [
      r.code || '—', r.name || '—', r.suggestedAction, r.actual, r.match, r.reasons.join('；') || '—',
    ])));
    out.push('');
    out.push(`> ${review.adviceMeta?.note || ''}`);
  } else {
    out.push(`_${review.adviceMeta?.note || '暂无推荐数据'}。_`);
  }
  out.push('');
  out.push('## 六、备注与下一期');
  out.push('');
  for (const note of notes) out.push(`- ${note}`);
  out.push('');
  out.push('---');
  out.push('');
  out.push(`> ${DISCLAIMER}`);
  out.push('>');
  out.push(`> ${DATA_DISCLAIMER}`);
  out.push('');
  return out.join('\n');
}

/**
 * 生成复盘报告，并写 reports/<type>-<date>.json + .md。
 * @param {{type?:'daily'|'weekly'|'monthly', date?:string, accountId?:string,
 *   benchmarkSeries?:Array, navMap?:object}} input
 *   accountId / navMap / benchmarkSeries 为契约外可选扩展（service 默认只传 type/date）
 * @returns {Promise<Review>} Review = {type,date,periodStart,periodEnd,metrics,holdings,changes,
 *   attribution[],adviceVsActual[],notes,markdown, ...}（json 中 attribution 为数组，markdown 为全文）
 */
export async function generateReview(input = {}) {
  const type = String(input.type || 'daily');
  if (!TYPES.includes(type)) fail('PAPER_INVALID_TYPE', "复盘类型 type 必须是 'daily'|'weekly'|'monthly'");
  const date = input.date == null ? todayShanghai() : String(input.date);
  if (!isDateString(date)) fail('PAPER_INVALID_DATE', `非法复盘日期：${date}（要求 YYYY-MM-DD）`);
  const { periodStart, periodEnd } = periodFor(type, date);

  const account = await pickAccount(input.accountId || null);
  const portfolio = await loadPortfolio(account.id, input.navMap || null);
  const txs = await listTransactions({ accountId: account.id });
  const periodTxs = txs.filter((t) => t.tradeDate >= periodStart && t.tradeDate <= periodEnd);
  const prevSnapshots = await listSnapshots(account.id, { to: addDays(periodStart, -1) });
  const prevSnapshot = prevSnapshots.pop() || null;
  // 区间收益需要「期初前最近一份快照」作基准，否则第一天的收益无法计算
  const metricsFrom = prevSnapshot ? prevSnapshot.date : periodStart;

  const benchmarkSeries = input.benchmarkSeries || (await loadBenchmarkSeries());
  const benchmarkMissing = !benchmarkSeries;
  const metrics = await computeMetrics(account.id, { from: metricsFrom, to: periodEnd, benchmarkSeries });
  metrics.periodStart = periodStart;
  metrics.periodEnd = periodEnd;
  metrics.baseDate = prevSnapshot ? prevSnapshot.date : null;
  const attribution = await computeAttribution(account.id, { from: periodStart, to: periodEnd });

  const advicesData = await loadAdvices();
  const adviceVsActualData = buildAdviceVsActual(advicesData.advices, periodTxs, portfolio.positions);
  const changes = buildChanges(prevSnapshot, portfolio.positions, periodTxs);
  const notes = buildNotes({
    type,
    date,
    period: { periodStart, periodEnd },
    account,
    metrics,
    portfolio,
    pending: portfolio.pending,
    adviceMissing: adviceVsActualData.missing,
    benchmarkMissing,
    prevSnapshot,
  });

  const holdings = portfolio.positions.map((p) => ({
    code: p.code,
    name: p.name,
    shares: p.shares,
    costAmount: p.costAmount,
    avgCost: p.avgCost,
    lastNav: p.lastNav,
    marketValue: p.marketValue,
    pnl: p.pnl,
    pnlPct: p.pnlPct,
    confidenceAvg: p.confidenceAvg,
    estimated: p.estimated,
  }));

  const review = {
    type,
    date,
    periodStart,
    periodEnd,
    account: { id: account.id, name: account.name, kind: account.kind },
    cash: portfolio.cash,
    availableCash: portfolio.availableCash,
    reservedCash: portfolio.reservedCash,
    marketValue: portfolio.marketValue,
    total: portfolio.total,
    netDeposits: metrics.netDeposits,
    metrics,
    holdings,
    changes: changes.rows,
    changesSummary: changes.summary,
    attribution: attribution.rows,
    attributionByCode: attribution.byCode,
    attributionTotals: attribution.totals,
    attributionNote: attribution.note,
    adviceVsActual: adviceVsActualData.rows,
    adviceMeta: {
      source: advicesData.source,
      missing: adviceVsActualData.missing,
      builtAt: advicesData.builtAt,
      asOf: advicesData.asOf,
      note: adviceVsActualData.note,
    },
    benchmark: { available: !benchmarkMissing, source: benchmarkMissing ? null : 'local' },
    pending: portfolio.pending,
    notes,
    markdown: '',
    generatedAt: new Date().toISOString(),
  };
  review.markdown = buildMarkdown(review);

  const jsonRel = `reports/${type}-${date}.json`;
  const mdRel = `reports/${type}-${date}.md`;
  await writeJson(jsonRel, review);
  await writeText(mdRel, review.markdown);
  return copy(review);
}

/** 列出已有复盘报告（读 reports/ 目录，按日期倒序）；service 自带同名实现，这里方便独立使用/测试 */
export async function listReports({ type, date } = {}) {
  const dir = path.join(dataDir(), 'reports');
  let names = [];
  try {
    names = await fsp.readdir(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { rows: [] };
    throw err;
  }
  const rows = [];
  for (const name of names) {
    const m = /^(daily|weekly|monthly)-(\d{4}-\d{2}-\d{2})\.json$/.exec(name);
    if (!m) continue;
    if (type && m[1] !== type) continue;
    if (date && m[2] !== date) continue;
    rows.push({
      type: m[1],
      date: m[2],
      jsonPath: path.join(dir, name),
      mdPath: path.join(dir, `${m[1]}-${m[2]}.md`),
    });
  }
  rows.sort((a, b) => (a.date < b.date ? 1 : -1));
  return { rows };
}

/** 读某份复盘（json + markdown） */
export async function getReport(type, date) {
  if (!TYPES.includes(String(type))) fail('PAPER_INVALID_TYPE', "复盘类型 type 必须是 'daily'|'weekly'|'monthly'");
  if (!isDateString(String(date))) fail('PAPER_INVALID_DATE', `非法复盘日期：${date}`);
  const json = await readJson(`reports/${type}-${date}.json`, null);
  if (!json) fail('PAPER_NOT_FOUND', `没有 ${type} ${date} 的复盘报告`);
  let markdown = null;
  try {
    markdown = await fsp.readFile(path.join(dataDir(), 'reports', `${type}-${date}.md`), 'utf8');
  } catch {
    markdown = json.markdown || null;
  }
  return { json: copy(json), markdown };
}
