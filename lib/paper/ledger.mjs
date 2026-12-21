// 哈基金 · 模拟盘账本（账户 / 交易流水 / 校验 / T+1 净值确认 / 持仓 / 归因）
//
// 存储布局（与 docs/contracts.md §2 一致，统一用一个流水文件，不按账户拆）：
//   paper/accounts.json                     Account[]（账户数组）
//   paper/transactions.json                 Transaction[]（全账户统一流水，按 ts 升序）
//   paper/snapshots/<accountId>/<date>.json 每日估值快照（由 value.mjs 写）
//   reports/<type>-<date>.json + .md        复盘报告（由 review.mjs 写）
//
// 记账口径（重要：service / UI 按此展示）：
//   buy       amount = 净申购金额（用于折算份额），fee 单列；现金减少 amount + fee；
//             份额 = amount / nav；持仓成本 = amount + fee
//   sell      amount = 成交毛额（shares × nav），fee 从毛额里扣；现金增加 amount - fee；
//             赎回费按「先进先出」买入批次逐笔按持有天数分档累计（同一笔卖出的混合费率）
//   dividend  reinvest=true（默认，红利再投）：现金不变，新增份额 = amount / nav；
//             reinvest=false（现金分红）：现金增加 amount，不增加份额
//   cashIn    现金转入（实盘镜像入金），cashOut 现金转出
//   现金校验：任何账户都不允许透支；买入时 amount + fee ≤ 可用现金（可用现金已扣除待确认买入占用）
//
// T+1 规则（docs/framework-v0.1.md §5.3）：
//   T 日 15:00 前（含 14:59）→ 按 T 日净值；15:00 及之后 → 下一交易日净值；
//   非交易日交易 → 顺延到下一交易日。净值未公布时流水先 status='pending'，
//   resolvePending(navLookup) 拿到净值后补全 nav/navDate/shares/fee/amount 并转 'done'。
//   交易日判定默认「周一~周五」（节假日由调用方通过 options.tradeDates 注入交易日历）。
//
// 并发：同一进程内所有写操作（addTransaction / resolvePending / createAccount /
//   deleteTransaction）经模块级 promise 队列串行化，避免并发读改写丢数据。

import { readJson, writeJson } from '../store.mjs';
import { DEFAULT_CONFIG } from '../config.mjs';
import { calcBuyFee, calcRedeemFee, round2, round4, DEFAULT_BUY_DISCOUNT, DEFAULT_REDEEM_RULES } from './fee.mjs';

const ACCOUNTS_FILE = 'paper/accounts.json';
const TX_FILE = 'paper/transactions.json';
const TYPES = Object.freeze(['buy', 'sell', 'dividend', 'cashIn', 'cashOut']);
const CODE_RE = /^\d{6}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const NOTE_MAX = 200;
const TRADE_CUTOFF = '15:00';
const EPS = 1e-9;

/** 模拟盘校验/业务错误：err.code 供 service 层映射 HTTP 错误码 */
export class PaperError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'PaperError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = null) {
  throw new PaperError(code, message, details);
}

// ---------------------------------------------------------------------------
// 时间 / 日期（纯函数；统一 Asia/Shanghai，避免宿主机时区影响）
// ---------------------------------------------------------------------------

/** 上海时区今天（YYYY-MM-DD） */
export function todayShanghai(ts = Date.now()) {
  return new Date(ts + 8 * 3600e3).toISOString().slice(0, 10);
}

/** 上海时区当前时刻（HH:mm） */
export function clockShanghai(ts = Date.now()) {
  const d = new Date(ts + 8 * 3600e3);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function isValidDate(date) {
  if (typeof date !== 'string' || !DATE_RE.test(date)) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

function isWeekend(date) {
  const w = new Date(`${date}T00:00:00Z`).getUTCDay();
  return w === 0 || w === 6;
}

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 两个 YYYY-MM-DD 之间的自然日差（b - a，向上取整到整数天） */
export function daysBetween(fromDate, toDate) {
  const a = new Date(`${fromDate}T00:00:00Z`).getTime();
  const b = new Date(`${toDate}T00:00:00Z`).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86400e3);
}

function nextWeekday(date) {
  let d = date;
  for (let i = 0; i < 31; i++) {
    d = addDays(d, 1);
    if (!isWeekend(d)) return d;
  }
  return d;
}

function isValidTime(time) {
  return typeof time === 'string' && TIME_RE.test(time);
}

/**
 * T+1 净值确认日判定（纯函数，可单测）。
 * - 15:00 前（严格小于 cutoff）→ 交易日当日净值；15:00 及之后 → 下一交易日。
 * - 非交易日（周末/options.tradeDates 未包含）→ 下一交易日。
 * @param {{tradeDate?:string, tradeTime?:string}} input
 * @param {{cutoff?:string, tradeDates?:string[]}} [options]
 *   tradeDates：升序交易日数组（由调用方注入 lib/calendar.mjs 的真实日历）；缺省按周一~周五。
 * @returns {string} 预期确认净值日期 YYYY-MM-DD
 */
export function effectiveNavDate(input = {}, options = {}) {
  const tradeDate = input.tradeDate || todayShanghai();
  if (!isValidDate(tradeDate)) fail('PAPER_INVALID_DATE', `非法交易日期：${tradeDate}`);
  const cutoff = isValidTime(options.cutoff) ? options.cutoff : TRADE_CUTOFF;
  const rawTime = input.tradeTime == null ? TRADE_CUTOFF : String(input.tradeTime).slice(0, 5);
  const tradeTime = isValidTime(rawTime) ? rawTime : TRADE_CUTOFF;
  const dates = Array.isArray(options.tradeDates) && options.tradeDates.length
    ? options.tradeDates.filter(isValidDate).slice().sort()
    : null;
  const isTrading = (d) => (dates ? dates.includes(d) : !isWeekend(d));
  const nextTrading = (d) => {
    if (dates) {
      const next = dates.find((x) => x > d);
      if (next) return next;
    }
    return nextWeekday(d);
  };
  if (!isTrading(tradeDate)) return nextTrading(tradeDate);
  return tradeTime < cutoff ? tradeDate : nextTrading(tradeDate);
}

// ---------------------------------------------------------------------------
// 串行化队列：所有写操作按调用顺序执行，避免「读-改-写」并发丢数据
// ---------------------------------------------------------------------------

let queue = Promise.resolve();

function enqueue(fn) {
  const run = queue.then(() => fn());
  queue = run.then(() => undefined, () => undefined);
  return run;
}

// ---------------------------------------------------------------------------
// 读写账户 / 流水
// ---------------------------------------------------------------------------

function defaultAccounts() {
  const initialVirtual = DEFAULT_CONFIG.paper.initialCash; // ¥100,000
  return [
    { id: 'mirror', name: '实盘镜像', kind: 'mirror', initialCash: 0 },
    { id: 'virtual', name: '策略模拟', kind: 'virtual', initialCash: initialVirtual },
  ];
}

async function readAccounts() {
  const raw = await readJson(ACCOUNTS_FILE, null);
  if (Array.isArray(raw) && raw.length) return raw;
  const seeded = defaultAccounts().map((a) => ({ ...a, createdAt: Date.now() }));
  await writeJson(ACCOUNTS_FILE, seeded);
  return seeded;
}

async function readTransactions() {
  const raw = await readJson(TX_FILE, null);
  return Array.isArray(raw) ? raw : [];
}

function byTs(a, b) {
  return (a.ts || 0) - (b.ts || 0);
}

function copy(obj) {
  return JSON.parse(JSON.stringify(obj));
}

// ---------------------------------------------------------------------------
// 现金 / 份额 / 批次计算
// ---------------------------------------------------------------------------

/** 已确认流水的现金余额（不含 pending 占用） */
function cashFrom(account, txs) {
  let cash = Number(account.initialCash) || 0;
  for (const t of txs) {
    if (t.status !== 'done') continue;
    switch (t.type) {
      case 'buy':
        cash -= (Number(t.amount) || 0) + (Number(t.fee) || 0);
        break;
      case 'sell':
        cash += (Number(t.amount) || 0) - (Number(t.fee) || 0);
        break;
      case 'dividend':
        if (t.reinvest === false) cash += Number(t.amount) || 0;
        break;
      case 'cashIn':
        cash += Number(t.amount) || 0;
        break;
      case 'cashOut':
        cash -= Number(t.amount) || 0;
        break;
      default:
        break;
    }
  }
  return round2(cash);
}

/** 待确认买入占用的现金（amount + fee） */
function pendingCashReserved(txs) {
  return round2(txs
    .filter((t) => t.status === 'pending' && t.type === 'buy')
    .reduce((sum, t) => sum + (Number(t.amount) || 0) + (Number(t.fee) || 0), 0));
}

/** 已确认持仓份额（按代码） */
function heldShares(doneTxs, code) {
  let shares = 0;
  for (const t of doneTxs) {
    if (code && t.code !== code) continue;
    if (t.type === 'buy') shares += Number(t.shares) || 0;
    else if (t.type === 'sell') shares -= Number(t.shares) || 0;
    else if (t.type === 'dividend' && t.reinvest !== false) shares += Number(t.shares) || 0;
  }
  return shares;
}

/** 待确认卖出占用的份额（按代码） */
function pendingSharesReserved(txs, code) {
  return txs
    .filter((t) => t.status === 'pending' && t.type === 'sell' && (!code || t.code === code))
    .reduce((sum, t) => sum + (Number(t.shares) || 0), 0);
}

/** 某代码最新的已知净值（来自已确认流水；pending 的 nav 为空，不参与） */
function lastKnownNav(txs, code) {
  let hit = null;
  for (const t of txs) {
    if (t.status !== 'done' || t.code !== code || !(Number(t.nav) > 0)) continue;
    if (!hit || (t.ts || 0) >= (hit.ts || 0)) hit = t;
  }
  return hit ? { nav: Number(hit.nav), navDate: hit.navDate || hit.tradeDate || null } : null;
}

/**
 * 买入批次（FIFO）：卖出时按批次持有天数分档累计赎回费。
 * 分红再投也形成一个批次（成本 = 分红金额）。
 */
function buildLots(doneTxs, code) {
  const lots = [];
  for (const t of doneTxs) {
    if (t.code !== code) continue;
    if (t.type === 'buy' && (Number(t.shares) || 0) > 0) {
      lots.push({
        shares: Number(t.shares),
        costPerShare: (Number(t.amount) + Number(t.fee || 0)) / Number(t.shares),
        navDate: t.navDate || t.tradeDate,
      });
    } else if (t.type === 'dividend' && t.reinvest !== false && (Number(t.shares) || 0) > 0) {
      lots.push({
        shares: Number(t.shares),
        costPerShare: (Number(t.amount) || 0) / Number(t.shares),
        navDate: t.navDate || t.tradeDate,
      });
    } else if (t.type === 'sell') {
      let remaining = Number(t.shares) || 0;
      while (remaining > EPS && lots.length) {
        const lot = lots[0];
        const take = Math.min(lot.shares, remaining);
        lot.shares -= take;
        remaining -= take;
        if (lot.shares <= EPS) lots.shift();
      }
    }
  }
  return lots;
}

/** FIFO 消耗批次，返回释放成本 */
function consumeLots(lots, shares) {
  let remaining = Number(shares) || 0;
  let cost = 0;
  while (remaining > EPS && lots.length) {
    const lot = lots[0];
    const take = Math.min(lot.shares, remaining);
    cost += take * lot.costPerShare;
    lot.shares -= take;
    remaining -= take;
    if (lot.shares <= EPS) lots.shift();
  }
  return { cost, remaining };
}

function normalizeRules(rules) {
  const r = rules && typeof rules === 'object' ? rules : {};
  const base = DEFAULT_REDEEM_RULES;
  const pick = (key, fallback) => {
    const n = Number(r[key]);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return { lt7d: pick('lt7d', base.lt7d), lt1y: pick('lt1y', base.lt1y), ge1y: pick('ge1y', base.ge1y) };
}

/**
 * 一笔卖出的赎回费：按 FIFO 批次逐段计算持有天数费率后累计。
 * @returns {{fee:number, rate:number, gross:number, net:number}}
 */
function redeemFeeForSale(doneTxs, code, shares, nav, sellNavDate, rules) {
  const normalized = normalizeRules(rules);
  const lots = buildLots(doneTxs, code);
  let remaining = Number(shares) || 0;
  let rawFee = 0;
  for (const lot of lots) {
    if (remaining <= EPS) break;
    const take = Math.min(lot.shares, remaining);
    const holdDays = Math.max(0, daysBetween(lot.navDate || sellNavDate, sellNavDate));
    rawFee += calcRedeemFee({ shares: take, nav, holdingDays: holdDays, rules: normalized }).fee;
    remaining -= take;
  }
  // 数据异常（卖出份额找不到对应买入批次）：剩余部分按最短持有档位保守计费
  if (remaining > EPS) {
    rawFee += calcRedeemFee({ shares: remaining, nav, holdingDays: 0, rules: normalized }).fee;
  }
  const gross = round2(shares * nav);
  const fee = Math.min(round2(rawFee), gross);
  return { fee, rate: gross > 0 ? fee / gross : 0, gross, net: round2(gross - fee) };
}

function resolveNav(navMap, code) {
  if (!navMap) return null;
  let raw;
  if (navMap instanceof Map) raw = navMap.get(code);
  else if (typeof navMap === 'object') raw = navMap[code];
  if (raw == null) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null;
  if (typeof raw === 'object') {
    const n = Number(raw.nav ?? raw.latestNav ?? raw.value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 账户
// ---------------------------------------------------------------------------

/** 列出全部账户；首次调用自动写入默认的两个账户（实盘镜像 / 策略模拟） */
export async function listAccounts() {
  return enqueue(async () => copy(await readAccounts()));
}

function uniqueAccountId(accounts, kind) {
  const used = new Set(accounts.map((a) => a.id));
  for (let i = 1; i < 10000; i++) {
    const id = `${kind}-${String(i).padStart(2, '0')}`;
    if (!used.has(id)) return id;
  }
  return `${kind}-${Date.now().toString(36)}`;
}

/**
 * 新建账户。
 * @param {{name?:string, kind?:'mirror'|'virtual', initialCash?:number}} input
 * @returns {Promise<Account>} {id, name, kind, initialCash, createdAt}
 */
export async function createAccount(input = {}) {
  return enqueue(async () => {
    const kind = input.kind || 'virtual';
    if (kind !== 'mirror' && kind !== 'virtual') {
      fail('PAPER_INVALID_KIND', "账户类型 kind 只能是 'mirror'（实盘镜像）或 'virtual'（策略模拟）");
    }
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 40) : '';
    const fallbackCash = kind === 'virtual' ? DEFAULT_CONFIG.paper.initialCash : 0;
    const initialCash = input.initialCash == null ? fallbackCash : Number(input.initialCash);
    if (!Number.isFinite(initialCash) || initialCash < 0) {
      fail('PAPER_INVALID_INITIAL_CASH', '初始现金 initialCash 必须是非负数字');
    }
    const accounts = await readAccounts();
    const id = uniqueAccountId(accounts, kind);
    const account = {
      id,
      name: name || (kind === 'virtual' ? `策略模拟 ${accounts.filter((a) => a.kind === 'virtual').length + 1}` : `实盘镜像 ${accounts.filter((a) => a.kind === 'mirror').length + 1}`),
      kind,
      initialCash: round2(initialCash),
      createdAt: Date.now(),
    };
    accounts.push(account);
    await writeJson(ACCOUNTS_FILE, accounts);
    return copy(account);
  });
}

// ---------------------------------------------------------------------------
// 流水
// ---------------------------------------------------------------------------

function requirePositive(value, field, code) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) fail(code || 'PAPER_INVALID_AMOUNT', `${field} 必须是大于 0 的数字`);
  return n;
}

function normalizeConfidence(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 5) fail('PAPER_INVALID_CONFIDENCE', '信心分 confidence 必须是 1~5 的整数');
  return n;
}

function normalizeNote(value) {
  if (value === undefined || value === null) return '';
  const note = String(value);
  if (note.length > NOTE_MAX) fail('PAPER_INVALID_NOTE', `备注 note 最多 ${NOTE_MAX} 个字（当前 ${note.length}）`);
  return note;
}

function normalizeCodeInput(input, required) {
  if (input.code === undefined || input.code === null || input.code === '') {
    if (required) fail('PAPER_INVALID_CODE', '基金代码 code 必须是 6 位数字');
    return null;
  }
  const code = String(input.code).trim();
  if (required && !CODE_RE.test(code)) fail('PAPER_INVALID_CODE', '基金代码 code 必须是 6 位数字', { code });
  return code;
}

function normalizeNavInput(value) {
  if (value === undefined || value === null || value === '') return null;
  const nav = Number(value);
  if (!Number.isFinite(nav) || nav <= 0) fail('PAPER_INVALID_NAV', '净值 nav 必须是大于 0 的数字');
  return round4(nav);
}

let idCounter = 0;
function newTransactionId() {
  idCounter = (idCounter + 1) % 1296;
  const rand = Math.random().toString(36).slice(2, 8);
  return `tx-${Date.now().toString(36)}-${idCounter.toString(36)}${rand}`;
}

/**
 * 记一笔交易。
 * @param {object} input
 *   accountId      账户 id（默认 'virtual'）
 *   type           buy|sell|dividend|cashIn|cashOut
 *   code/name      基金代码（6 位）/名称；cashIn/cashOut 不需要
 *   tradeDate      交易日 YYYY-MM-DD（默认上海今天）
 *   tradeTime      交易时刻 HH:mm（默认今天=当前时刻，历史日期=15:00）
 *   nav            确认净值（buy/sell/dividend 可空 → status='pending'，等待 resolvePending）
 *   amount         buy=净申购金额；sell=可空（由 shares×nav 推导）；dividend/cashIn/cashOut=金额
 *   shares         sell 必填；buy/dividend 由 amount/nav 推导
 *   sourceRate     原申购费率（小数，如 0.015）；不传且不传 fee → fee=0（用户自报费用场景）
 *   discount/minFee 覆盖申购费折扣/最低费用
 *   fee            用户已知的实际费用（优先于按费率估算；卖出同理）
 *   redeemRules    卖出赎回费分档覆盖（默认 config.paper.redeemFee）
 *   reinvest       dividend 用：true=红利再投（默认），false=现金分红
 *   confidence     1~5（可空）
 *   note           备注（≤200 字）
 * @returns {Promise<Transaction>}
 */
export async function addTransaction(input = {}) {
  if (!input || typeof input !== 'object') fail('PAPER_INVALID_INPUT', '交易入参必须是对象');
  return enqueue(async () => {
    const accounts = await readAccounts();
    const accountId = input.accountId || 'virtual';
    const account = accounts.find((a) => a.id === accountId);
    if (!account) fail('PAPER_ACCOUNT_NOT_FOUND', `账户不存在：${accountId}`, { accountId });

    const type = String(input.type || '').trim();
    if (!TYPES.includes(type)) fail('PAPER_INVALID_TYPE', `交易类型 type 必须是 ${TYPES.join(' / ')} 之一`, { type });

    const all = await readTransactions();
    const accountTxs = all.filter((t) => t.accountId === accountId);
    const codeRequired = type === 'buy' || type === 'sell' || type === 'dividend';
    const code = normalizeCodeInput(input, codeRequired);
    const name = input.name == null ? '' : String(input.name).slice(0, 80);
    const today = todayShanghai();
    const tradeDate = input.tradeDate == null ? today : String(input.tradeDate);
    if (!isValidDate(tradeDate)) fail('PAPER_INVALID_DATE', `非法交易日期：${tradeDate}`);
    const defaultTime = tradeDate === today ? clockShanghai() : TRADE_CUTOFF;
    const rawTime = input.tradeTime == null ? defaultTime : String(input.tradeTime).slice(0, 5);
    if (!isValidTime(rawTime)) fail('PAPER_INVALID_TIME', `非法交易时刻：${rawTime}（要求 HH:mm）`);
    const tradeTime = rawTime;
    const confidence = normalizeConfidence(input.confidence);
    const note = normalizeNote(input.note);
    const ts = Date.now();

    const tx = {
      id: newTransactionId(),
      accountId,
      ts,
      type,
      code,
      name,
      tradeDate,
      tradeTime,
      navDate: null,
      nav: null,
      shares: null,
      amount: 0,
      fee: 0,
      confidence,
      note,
      status: 'pending',
      expectedNavDate: null,
      createdAt: ts,
      updatedAt: ts,
    };

    const cashBalance = cashFrom(account, accountTxs);
    const reserved = pendingCashReserved(accountTxs);
    const availableCash = round2(cashBalance - reserved);

    if (type === 'buy') {
      const amount = requirePositive(input.amount, '买入金额 amount');
      let fee = 0;
      if (input.fee !== undefined && input.fee !== null) {
        fee = round2(input.fee);
        if (!Number.isFinite(fee) || fee < 0) fail('PAPER_INVALID_FEE', '费用 fee 不能为负数');
      } else if (input.sourceRate !== undefined && input.sourceRate !== null) {
        fee = calcBuyFee({
          amount,
          sourceRate: Number(input.sourceRate),
          discount: input.discount == null ? DEFAULT_BUY_DISCOUNT : Number(input.discount),
          minFee: input.minFee == null ? 0 : Number(input.minFee),
        }).fee;
      }
      const required = round2(amount + fee);
      if (required > round2(availableCash) + EPS) {
        fail(
          'PAPER_INSUFFICIENT_CASH',
          `买入失败：需要 ¥${required.toFixed(2)}（申购 ¥${amount.toFixed(2)} + 费用 ¥${fee.toFixed(2)}），账户可用现金仅 ¥${availableCash.toFixed(2)}`,
          { required, availableCash }
        );
      }
      tx.amount = round2(amount);
      tx.fee = round2(fee);
      const nav = normalizeNavInput(input.nav);
      if (nav) {
        tx.nav = nav;
        tx.navDate = input.navDate && isValidDate(String(input.navDate)) ? String(input.navDate) : tradeDate;
        tx.shares = round2(amount / nav);
        if (tx.shares <= 0) fail('PAPER_INVALID_AMOUNT', '买入金额过小，折算份额为 0');
        tx.status = 'done';
      } else {
        tx.status = 'pending';
        tx.expectedNavDate = expectedNavDateFor(tx);
      }
    } else if (type === 'sell') {
      const shares = requirePositive(input.shares, '卖出份额 shares', 'PAPER_INVALID_SHARES');
      const doneTxs = accountTxs.filter((t) => t.status === 'done');
      const held = heldShares(doneTxs, code);
      const reservedShares = pendingSharesReserved(accountTxs, code);
      const sellable = held - reservedShares;
      if (shares > sellable + 1e-6) {
        fail(
          'PAPER_INSUFFICIENT_SHARES',
          `卖出失败：${code} 可卖份额 ${round2(Math.max(0, sellable))}，本次申请 ${shares}`,
          { code, sellable: round2(Math.max(0, sellable)), requested: shares }
        );
      }
      const nav = normalizeNavInput(input.nav);
      const rules = normalizeRules(input.redeemRules || input.rules);
      if (nav) {
        const navDate = input.navDate && isValidDate(String(input.navDate)) ? String(input.navDate) : tradeDate;
        const feeInfo = input.fee !== undefined && input.fee !== null
          ? { fee: round2(input.fee), gross: round2(shares * nav) }
          : redeemFeeForSale(doneTxs, code, shares, nav, navDate, rules);
        tx.shares = round2(shares);
        tx.nav = nav;
        tx.navDate = navDate;
        tx.amount = round2(feeInfo.gross ?? shares * nav);
        tx.fee = round2(Math.min(feeInfo.fee, tx.amount));
        tx.status = 'done';
      } else {
        const last = lastKnownNav(doneTxs, code);
        const estimate = input.amount != null
          ? round2(Number(input.amount))
          : last
            ? round2(shares * last.nav)
            : 0;
        if (!(estimate > 0)) {
          fail('PAPER_INVALID_AMOUNT', '净值未确认时卖出需要能估算成交金额（请提供 amount，或该基金已有历史净值）');
        }
        tx.shares = round2(shares);
        tx.amount = estimate;
        tx.fee = 0;
        tx.status = 'pending';
        tx.expectedNavDate = expectedNavDateFor(tx);
        tx.redeemRules = rules;
      }
    } else if (type === 'dividend') {
      const amount = requirePositive(input.amount, '分红金额 amount');
      tx.amount = round2(amount);
      tx.reinvest = input.reinvest !== false;
      const nav = normalizeNavInput(input.nav);
      if (tx.reinvest) {
        if (nav) {
          tx.nav = nav;
          tx.navDate = input.navDate && isValidDate(String(input.navDate)) ? String(input.navDate) : tradeDate;
          tx.shares = round2(amount / nav);
          if (tx.shares <= 0) fail('PAPER_INVALID_AMOUNT', '分红金额过小，折算份额为 0');
          tx.status = 'done';
        } else {
          tx.status = 'pending';
          tx.expectedNavDate = expectedNavDateFor(tx);
        }
      } else {
        // 现金分红：金额确定，立即入账
        tx.navDate = input.navDate && isValidDate(String(input.navDate)) ? String(input.navDate) : tradeDate;
        tx.status = 'done';
      }
    } else {
      // cashIn / cashOut
      const amount = requirePositive(input.amount, '金额 amount');
      if (type === 'cashOut' && round2(amount) > round2(availableCash) + EPS) {
        fail(
          'PAPER_INSUFFICIENT_CASH',
          `转出失败：需要 ¥${round2(amount).toFixed(2)}，账户可用现金仅 ¥${availableCash.toFixed(2)}`,
          { required: round2(amount), availableCash }
        );
      }
      tx.amount = round2(amount);
      tx.status = 'done';
      tx.navDate = tradeDate;
    }

    all.push(tx);
    all.sort(byTs);
    await writeJson(TX_FILE, all);
    return copy(tx);
  });
}

function expectedNavDateFor(tx) {
  return effectiveNavDate({ tradeDate: tx.tradeDate, tradeTime: tx.tradeTime });
}

/**
 * 把净值命中结果归一化为 {nav, navDate}；返回 null 表示暂不可确认。
 * navLookup 允许返回：number | {nav, navDate} | null。
 */
function normalizeNavHit(hit, expectedNavDate) {
  if (hit === undefined || hit === null) return null;
  if (typeof hit === 'number') {
    if (!(Number.isFinite(hit) && hit > 0)) return null;
    return { nav: round4(hit), navDate: expectedNavDate || null };
  }
  if (typeof hit === 'object') {
    if (hit.nav !== undefined) {
      const nav = Number(hit.nav);
      if (!Number.isFinite(nav) || nav <= 0) return null;
      const navDate = isValidDate(String(hit.navDate || hit.date || '')) ? String(hit.navDate || hit.date) : expectedNavDate || null;
      // 净值日期早于预期确认日 → 当天净值还没公布，继续挂起
      if (navDate && expectedNavDate && navDate < expectedNavDate) return null;
      return { nav: round4(nav), navDate };
    }
    // 支持「日期 → 净值」映射：{ '2026-11-03': 1.2345 }
    if (expectedNavDate && hit[expectedNavDate] !== undefined) {
      const nav = Number(hit[expectedNavDate]);
      if (Number.isFinite(nav) && nav > 0) return { nav: round4(nav), navDate: expectedNavDate };
      return null;
    }
    // 支持数组 [{date, nav}]
    if (Array.isArray(hit)) {
      const row = hit.find((r) => r && String(r.date || r.navDate || '') === expectedNavDate);
      if (row) return normalizeNavHit({ nav: row.nav, navDate: row.navDate || row.date }, expectedNavDate);
    }
  }
  return null;
}

function applyResolution(tx, navInfo, allTxs) {
  const nav = navInfo.nav;
  const navDate = navInfo.navDate || tx.expectedNavDate || tx.tradeDate;
  tx.nav = nav;
  tx.navDate = navDate;
  tx.updatedAt = Date.now();
  if (tx.type === 'buy') {
    const shares = round2(tx.amount / nav);
    if (!(shares > 0)) return false;
    tx.shares = shares;
    tx.status = 'done';
  } else if (tx.type === 'sell') {
    const doneTxs = allTxs.filter((t) => t.accountId === tx.accountId && t.status === 'done');
    const feeInfo = redeemFeeForSale(doneTxs, tx.code, tx.shares, nav, navDate, tx.redeemRules || DEFAULT_REDEEM_RULES);
    tx.amount = round2(tx.shares * nav);
    tx.fee = Math.min(round2(feeInfo.fee), tx.amount);
    tx.status = 'done';
  } else if (tx.type === 'dividend' && tx.reinvest !== false) {
    const shares = round2(tx.amount / nav);
    if (!(shares > 0)) return false;
    tx.shares = shares;
    tx.status = 'done';
  } else {
    return false;
  }
  tx.expectedNavDate = null;
  delete tx.redeemRules;
  return true;
}

function normalizeLookupHit(hit) {
  return hit;
}

/**
 * 把 pending 流水补全为 done。
 * @param {(code:string, expectedNavDate:string, tx:object)=>({nav:number, navDate?:string}|number|null)
 *   | Record<string, any>} navLookup
 *   函数：Service 收盘作业用「代码 → 最新净值」查询；返回的 navDate 若早于预期确认日视为未公布、继续挂起。
 *   对象：{ '161005': {nav, navDate} | 1.2345 }（离线测试/批量补录用）。
 * @param {{tradeDates?:string[], cutoff?:string}} [options] 交易日历注入（缺省周一~周五）
 * @returns {Promise<{resolved:number, pending:number}>}
 */
export async function resolvePending(navLookup, options = {}) {
  const usable = typeof navLookup === 'function' || (navLookup && typeof navLookup === 'object');
  if (!usable) fail('PAPER_INVALID_INPUT', 'resolvePending 需要 navLookup 函数或 {code: nav} 映射对象');
  return enqueue(async () => {
    const all = await readTransactions();
    let resolved = 0;
    let remaining = 0;
    const pendingRows = all.filter((t) => t.status === 'pending').sort(byTs);
    for (const tx of pendingRows) {
      const expected = effectiveNavDate({ tradeDate: tx.tradeDate, tradeTime: tx.tradeTime }, options);
      let hit = null;
      try {
        if (typeof navLookup === 'function') hit = await navLookup(tx.code, expected, tx);
        else hit = navLookup[tx.code];
      } catch {
        hit = null;
      }
      const navInfo = normalizeNavHit(normalizeLookupHit(hit), expected);
      if (!navInfo) {
        remaining++;
        continue;
      }
      if (applyResolution(tx, navInfo, all)) resolved++;
      else remaining++;
    }
    if (resolved > 0) {
      all.sort(byTs);
      await writeJson(TX_FILE, all);
    }
    return { resolved, pending: remaining };
  });
}

/**
 * 查询流水。
 * @param {{accountId?:string, from?:string, to?:string, limit?:number}} [opts]
 *   from/to 按 tradeDate（含端点）过滤；limit 取最近 N 条（返回仍按 ts 升序）。
 */
export async function listTransactions({ accountId, from, to, limit } = {}) {
  return enqueue(async () => {
    const all = await readTransactions();
    let rows = all;
    if (accountId) rows = rows.filter((t) => t.accountId === accountId);
    if (from !== undefined && from !== null && from !== '') {
      if (!isValidDate(String(from))) fail('PAPER_INVALID_DATE', `非法起始日期 from：${from}`);
      rows = rows.filter((t) => t.tradeDate >= String(from));
    }
    if (to !== undefined && to !== null && to !== '') {
      if (!isValidDate(String(to))) fail('PAPER_INVALID_DATE', `非法结束日期 to：${to}`);
      rows = rows.filter((t) => t.tradeDate <= String(to));
    }
    rows = rows.slice().sort(byTs);
    const n = Number(limit);
    if (Number.isFinite(n) && n > 0) rows = rows.slice(-Math.floor(n));
    return rows.map(copy);
  });
}

/** 删除待确认流水（已确认流水不可删，避免账实不符） */
export async function deleteTransaction(id) {
  return enqueue(async () => {
    const all = await readTransactions();
    const idx = all.findIndex((t) => t.id === id);
    if (idx < 0) fail('PAPER_NOT_FOUND', `流水不存在：${id}`);
    if (all[idx].status !== 'pending') fail('PAPER_NOT_PENDING', '只有待确认（pending）的流水可以删除');
    all.splice(idx, 1);
    await writeJson(TX_FILE, all);
    return { deleted: true, id };
  });
}

// ---------------------------------------------------------------------------
// 估值 / 持仓
// ---------------------------------------------------------------------------

/** 账户现金：{cash, reserved, available}（reserved 为待确认买入占用） */
export async function computeCash(accountId) {
  return enqueue(async () => {
    const accounts = await readAccounts();
    const account = accounts.find((a) => a.id === accountId);
    if (!account) fail('PAPER_ACCOUNT_NOT_FOUND', `账户不存在：${accountId}`, { accountId });
    const all = (await readTransactions()).filter((t) => t.accountId === accountId);
    const cash = cashFrom(account, all);
    const reserved = pendingCashReserved(all);
    return { cash, reserved, available: round2(cash - reserved) };
  });
}

/**
 * 计算持仓（由已确认流水推导；平均成本法 + FIFO 批次计算赎回费）。
 * @param {string} accountId
 * @param {Record<string, number|{nav:number}>|Map<string, any>} [navMap] 最新净值 {code: nav}
 * @returns {Promise<Position[]>}
 */
export async function computePositions(accountId, navMap = null) {
  return enqueue(async () => {
    const accounts = await readAccounts();
    const account = accounts.find((a) => a.id === accountId);
    if (!account) fail('PAPER_ACCOUNT_NOT_FOUND', `账户不存在：${accountId}`, { accountId });
    const done = (await readTransactions())
      .filter((t) => t.accountId === accountId && t.status === 'done')
      .sort(byTs);

    const map = new Map();
    for (const t of done) {
      if (!t.code) continue;
      let h = map.get(t.code);
      if (!h) {
        h = { code: t.code, name: t.name || '', shares: 0, cost: 0, lastNav: null, lastNavDate: null, confWeight: 0, confSum: 0 };
        map.set(t.code, h);
      }
      if (t.name) h.name = t.name;
      if (t.type === 'buy') {
        const shares = Number(t.shares) || 0;
        const cost = (Number(t.amount) || 0) + (Number(t.fee) || 0);
        h.shares += shares;
        h.cost += cost;
        if (Number(t.nav) > 0) {
          h.lastNav = Number(t.nav);
          h.lastNavDate = t.navDate || t.tradeDate || null;
        }
        if (t.confidence != null) {
          const w = cost > 0 ? cost : 1;
          h.confWeight += w;
          h.confSum += w * Number(t.confidence);
        }
      } else if (t.type === 'sell') {
        const sold = Number(t.shares) || 0;
        const avgCost = h.shares > EPS ? h.cost / h.shares : 0;
        h.shares -= sold;
        h.cost = Math.max(0, h.cost - avgCost * sold);
        if (h.shares <= 0.004) {
          h.shares = 0;
          h.cost = 0;
        }
      } else if (t.type === 'dividend' && t.reinvest !== false) {
        h.shares += Number(t.shares) || 0;
        h.cost += Number(t.amount) || 0;
        if (Number(t.nav) > 0) {
          h.lastNav = Number(t.nav);
          h.lastNavDate = t.navDate || t.tradeDate || null;
        }
      }
    }

    const positions = [];
    for (const h of map.values()) {
      if (!(h.shares > 0.004)) continue;
      const fromMap = resolveNav(navMap, h.code);
      const lastNav = fromMap || h.lastNav || null;
      let marketValue;
      let pnl;
      let pnlPct;
      let estimated = false;
      if (lastNav && lastNav > 0) {
        marketValue = round2(h.shares * lastNav);
        pnl = round2(marketValue - h.cost);
        pnlPct = h.cost > 0 ? pnl / h.cost : null;
      } else {
        // 从没拿到过净值：按成本估值兜底（estimated=true，UI 应提示）
        marketValue = round2(h.cost);
        pnl = 0;
        pnlPct = null;
        estimated = true;
      }
      positions.push({
        code: h.code,
        name: h.name,
        shares: round2(h.shares),
        costAmount: round2(h.cost),
        avgCost: h.shares > 0 ? round4(h.cost / h.shares) : 0,
        lastNav: lastNav || null,
        navDate: fromMap ? null : h.lastNavDate,
        marketValue,
        pnl,
        pnlPct,
        confidenceAvg: h.confWeight > 0 ? round2(h.confSum / h.confWeight) : null,
        estimated,
      });
    }
    positions.sort((a, b) => (b.marketValue || 0) - (a.marketValue || 0) || a.code.localeCompare(b.code));
    return positions;
  });
}

// ---------------------------------------------------------------------------
// 收益归因（复盘用）
// ---------------------------------------------------------------------------

/**
 * 区间内每笔交易对收益的贡献（近似归因口径，供复盘 markdown 展示）：
 *   buy      contribution = -fee（买入费用是确定的收益拖累）
 *   sell     contribution = (amount - fee) - FIFO 释放成本（已实现盈亏）
 *   dividend contribution = amount（分红收益；红利再投同样计为收益）
 *   cashIn/cashOut 属于外部资金流，不参与收益归因
 * 未实现浮盈/浮亏不计入单笔交易贡献，而体现在持仓市值中（复盘会另行展示）。
 * @returns {Promise<{rows:object[], totals:object, byCode:object[], note:string}>}
 */
export async function computeAttribution(accountId, { from, to } = {}) {
  return enqueue(async () => {
    const accounts = await readAccounts();
    const account = accounts.find((a) => a.id === accountId);
    if (!account) fail('PAPER_ACCOUNT_NOT_FOUND', `账户不存在：${accountId}`, { accountId });
    const done = (await readTransactions())
      .filter((t) => t.accountId === accountId && t.status === 'done')
      .sort(byTs);
    const inPeriod = (t) => (!from || t.tradeDate >= String(from)) && (!to || t.tradeDate <= String(to));
    const lots = new Map();
    const rows = [];
    for (const t of done) {
      const code = t.code;
      if (code && !lots.has(code)) lots.set(code, []);
      if (t.type === 'buy') {
        if (code) {
          lots.get(code).push({
            shares: Number(t.shares) || 0,
            costPerShare: Number(t.shares) > 0 ? ((Number(t.amount) || 0) + (Number(t.fee) || 0)) / Number(t.shares) : 0,
            navDate: t.navDate || t.tradeDate,
          });
        }
        if (inPeriod(t)) {
          rows.push({
            transactionId: t.id,
            ts: t.ts,
            type: 'buy',
            code,
            name: t.name || '',
            tradeDate: t.tradeDate,
            amount: round2(t.amount),
            fee: round2(t.fee || 0),
            contribution: -round2(t.fee || 0),
            costReleased: 0,
            detail: '买入：费用计入成本，费用本身记为负贡献',
          });
        }
      } else if (t.type === 'sell') {
        const consumed = consumeLots(lots.get(code) || [], t.shares || 0);
        const costReleased = round2(consumed.cost);
        const net = round2((Number(t.amount) || 0) - (Number(t.fee) || 0));
        const contribution = round2(net - costReleased);
        if (inPeriod(t)) {
          rows.push({
            transactionId: t.id,
            ts: t.ts,
            type: 'sell',
            code,
            name: t.name || '',
            tradeDate: t.tradeDate,
            amount: round2(t.amount),
            fee: round2(t.fee || 0),
            contribution,
            costReleased,
            detail: `卖出：净回款 ¥${net.toFixed(2)} - 释放成本 ¥${costReleased.toFixed(2)}`,
          });
        }
      } else if (t.type === 'dividend') {
        const reinvest = t.reinvest !== false;
        if (reinvest && code) {
          lots.get(code).push({
            shares: Number(t.shares) || 0,
            costPerShare: Number(t.shares) > 0 ? (Number(t.amount) || 0) / Number(t.shares) : 0,
            navDate: t.navDate || t.tradeDate,
          });
        }
        if (inPeriod(t)) {
          rows.push({
            transactionId: t.id,
            ts: t.ts,
            type: 'dividend',
            code,
            name: t.name || '',
            tradeDate: t.tradeDate,
            amount: round2(t.amount),
            fee: 0,
            contribution: round2(t.amount),
            costReleased: 0,
            detail: reinvest ? '分红（红利再投，按分红金额计收益）' : '分红（现金分红，直接计入现金）',
          });
        }
      }
    }

    const totals = {
      realized: round2(rows.filter((r) => r.type === 'sell').reduce((s, r) => s + r.contribution, 0)),
      dividends: round2(rows.filter((r) => r.type === 'dividend').reduce((s, r) => s + r.contribution, 0)),
      fees: round2(rows.filter((r) => r.type === 'buy').reduce((s, r) => s + r.fee, 0)),
      net: round2(rows.reduce((s, r) => s + r.contribution, 0)),
    };
    const byCodeMap = new Map();
    for (const r of rows) {
      const key = r.code || '-';
      const cur = byCodeMap.get(key) || { code: r.code, name: r.name, contribution: 0, realized: 0, dividends: 0, fees: 0 };
      cur.contribution = round2(cur.contribution + r.contribution);
      if (r.type === 'sell') cur.realized = round2(cur.realized + r.contribution);
      if (r.type === 'dividend') cur.dividends = round2(cur.dividends + r.contribution);
      if (r.type === 'buy') cur.fees = round2(cur.fees + r.fee);
      byCodeMap.set(key, cur);
    }
    const byCode = [...byCodeMap.values()].sort((a, b) => b.contribution - a.contribution);
    return {
      rows,
      totals,
      byCode,
      note: '归因口径：已实现盈亏 + 分红 + 买入费用拖累；未实现浮盈浮亏体现在持仓市值中，不计入单笔交易贡献。',
    };
  });
}
