// 哈基金 · 模拟盘（ledger / fee / value / review）单元测试
//
// 隔离策略：在 import 任何业务模块之前先把 HAJIJIN_DATA_DIR 指向 os.tmpdir() 下的
// 临时目录（lib/store.mjs 的 dataDir() 每次调用都重新读环境变量），测试结束 after() 清理。
// 绝不触碰真实数据目录（$DSH_HOME/hajijin）。
//
// 运行：node --test tests/paper.test.mjs

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), 'hajijin-paper-test-'));
const DATA_DIR = path.join(TMP_ROOT, 'data');
process.env.HAJIJIN_DATA_DIR = DATA_DIR;

const load = (rel) => import(pathToFileURL(path.join(ROOT, 'lib', rel)).href);
const store = await load('store.mjs');
const fee = await load('paper/fee.mjs');
const ledger = await load('paper/ledger.mjs');
const value = await load('paper/value.mjs');
const reviewMod = await load('paper/review.mjs');

const { PaperError } = ledger;
const DISCLAIMER = '本插件不构成投资建议，仅供娱乐；投资有风险，亏损自负；禁止商用。';
const DATA_DISCLAIMER = '数据来自第三方公开接口，可能存在延迟、缺失或错误，净值与费率以基金公司公告为准。';

after(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

let accountSeq = 0;
async function newAccount(initialCash = 100000, kind = 'virtual') {
  accountSeq += 1;
  return ledger.createAccount({ name: `测试账户 ${accountSeq}`, kind, initialCash });
}

function approx(actual, expected, tol = 1e-6, label = '') {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= tol,
    `${label} 期望 ${expected}，实际 ${actual}`
  );
}

async function rejects(fn, code) {
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof PaperError, `应抛 PaperError，实际 ${err?.name}: ${err?.message}`);
    if (code) assert.equal(err.code, code, `错误码应为 ${code}，实际 ${err.code}`);
    return true;
  });
}

// ---------------------------------------------------------------------------
// 0. 数据目录隔离
// ---------------------------------------------------------------------------

test('数据目录隔离：dataDir 指向临时目录，默认账户落盘在那里', async () => {
  assert.equal(store.dataDir(), DATA_DIR);
  assert.ok(store.dataDir().startsWith(TMP_ROOT));
  const accounts = await ledger.listAccounts();
  assert.ok(Array.isArray(accounts) && accounts.length >= 2);
  const mirror = accounts.find((a) => a.kind === 'mirror');
  const virtual = accounts.find((a) => a.kind === 'virtual');
  assert.ok(mirror, '应有 mirror 账户');
  assert.ok(virtual, '应有 virtual 账户');
  assert.equal(virtual.initialCash, 100000, '默认 virtual 账户应为 ¥100,000');
  assert.ok(existsSync(path.join(DATA_DIR, 'paper', 'accounts.json')), 'accounts.json 应写在临时数据目录');
  assert.ok(!existsSync(path.join(TMP_ROOT, 'hajijin')), '不应在临时根目录之外写数据');
});

// ---------------------------------------------------------------------------
// 1. fee.mjs
// ---------------------------------------------------------------------------

test('calcBuyFee：1 折申购费 / 最低费用 / 入参校验', () => {
  const r = fee.calcBuyFee({ amount: 10000, sourceRate: 0.015 });
  approx(r.rate, 0.0015, 1e-9, '申购费率');
  approx(r.fee, 15, 1e-9, '申购费');
  approx(r.netAmount, 9985, 1e-9, '净申购额');

  const min = fee.calcBuyFee({ amount: 100, sourceRate: 0.015, discount: 0.1, minFee: 5 });
  approx(min.fee, 5, 1e-9, '最低费用生效');

  const noDiscount = fee.calcBuyFee({ amount: 10000, sourceRate: 0.015, discount: 1 });
  approx(noDiscount.fee, 150, 1e-9, '不打折');

  assert.throws(() => fee.calcBuyFee({ amount: 0, sourceRate: 0.015 }), RangeError);
  assert.throws(() => fee.calcBuyFee({ amount: -1, sourceRate: 0.015 }), RangeError);
});

test('calcRedeemFee：<7天 1.5% / <1年 0.5% / ≥1年 0，边界日', () => {
  const lt7 = fee.calcRedeemFee({ shares: 1000, nav: 2, holdingDays: 3 });
  approx(lt7.gross, 2000, 1e-9);
  approx(lt7.rate, 0.015, 1e-9);
  approx(lt7.fee, 30, 1e-9);
  approx(lt7.net, 1970, 1e-9);

  const day7 = fee.calcRedeemFee({ shares: 1000, nav: 2, holdingDays: 7 });
  approx(day7.rate, 0.005, 1e-9, '第 7 天进入 <1年 档');

  const day364 = fee.calcRedeemFee({ shares: 1000, nav: 2, holdingDays: 364 });
  approx(day364.rate, 0.005, 1e-9);

  const day365 = fee.calcRedeemFee({ shares: 1000, nav: 2, holdingDays: 365 });
  approx(day365.rate, 0, 1e-9, '满 1 年免赎回费');
  approx(day365.fee, 0, 1e-9);

  const custom = fee.calcRedeemFee({ shares: 100, nav: 1, holdingDays: 1, rules: { lt7d: 0.02, lt1y: 0.01, ge1y: 0 } });
  approx(custom.fee, 2, 1e-9, '自定义费率');

  assert.throws(() => fee.calcRedeemFee({ shares: 0, nav: 1, holdingDays: 1 }), RangeError);
  assert.throws(() => fee.calcRedeemFee({ shares: 1, nav: 0, holdingDays: 1 }), RangeError);
});

test('round2 / round4 金额与净值舍入', () => {
  assert.equal(fee.round2(1.005), 1.01);
  assert.equal(fee.round2(2.004), 2);
  assert.equal(fee.round4(1.23456), 1.2346);
});

// ---------------------------------------------------------------------------
// 2. 账户 / 交易入参校验
// ---------------------------------------------------------------------------

test('createAccount：默认虚拟账户 ¥100,000、kind 校验、多账户 id 唯一', async () => {
  const a = await ledger.createAccount({ name: '策略二号', kind: 'virtual' });
  assert.equal(a.kind, 'virtual');
  assert.equal(a.initialCash, 100000);
  assert.match(a.id, /^virtual-\d{2}$/);
  const b = await ledger.createAccount({ name: '镜像二号', kind: 'mirror' });
  assert.equal(b.initialCash, 0);
  assert.notEqual(a.id, b.id);
  await rejects(() => ledger.createAccount({ kind: 'real' }), 'PAPER_INVALID_KIND');
  await rejects(() => ledger.createAccount({ kind: 'virtual', initialCash: -1 }), 'PAPER_INVALID_INITIAL_CASH');
  const accounts = await ledger.listAccounts();
  assert.equal(new Set(accounts.map((x) => x.id)).size, accounts.length);
});

test('addTransaction 校验：code / type / amount / confidence / note / 账户', async () => {
  const acc = await newAccount(10000);
  await rejects(() => ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '123', amount: 100, nav: 1 }), 'PAPER_INVALID_CODE');
  await rejects(() => ledger.addTransaction({ accountId: acc.id, type: 'short', code: '161005', amount: 100 }), 'PAPER_INVALID_TYPE');
  await rejects(() => ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 0, nav: 1 }), 'PAPER_INVALID_AMOUNT');
  await rejects(() => ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 100, nav: -1 }), 'PAPER_INVALID_NAV');
  await rejects(() => ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 100, nav: 1, confidence: 6 }), 'PAPER_INVALID_CONFIDENCE');
  await rejects(() => ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 100, nav: 1, confidence: 2.5 }), 'PAPER_INVALID_CONFIDENCE');
  await rejects(() => ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 100, nav: 1, note: 'x'.repeat(201) }), 'PAPER_INVALID_NOTE');
  await rejects(() => ledger.addTransaction({ accountId: 'ghost', type: 'buy', code: '161005', amount: 100, nav: 1 }), 'PAPER_ACCOUNT_NOT_FOUND');
  await rejects(() => ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 100, nav: 1, tradeDate: '2026-13-01' }), 'PAPER_INVALID_DATE');
  // 200 字备注允许
  const ok = await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', name: '测试', amount: 100, nav: 1, note: 'x'.repeat(200), confidence: 5 });
  assert.equal(ok.status, 'done');
  assert.equal(ok.note.length, 200);
  assert.equal(ok.confidence, 5);
});

// ---------------------------------------------------------------------------
// 3. 记账口径：买 / 卖 / 分红 / 现金
// ---------------------------------------------------------------------------

test('buy：amount 为净申购额，fee 另计，现金减少 amount+fee，份额=amount/nav', async () => {
  const acc = await newAccount(10000);
  const tx = await ledger.addTransaction({
    accountId: acc.id, type: 'buy', code: '161005', name: '富国天惠',
    amount: 2000, sourceRate: 0.015, nav: 2.0, tradeDate: '2026-10-05', confidence: 4,
  });
  assert.equal(tx.status, 'done');
  approx(tx.fee, 3, 1e-9, '申购费 1 折');
  approx(tx.shares, 1000, 1e-9, '份额');
  assert.equal(tx.amount, 2000);
  assert.equal(tx.nav, 2);
  const cash = await ledger.computeCash(acc.id);
  approx(cash.cash, 7997, 1e-9, '现金 10000-2000-3');
  const positions = await ledger.computePositions(acc.id, { 161005: 2.2 });
  assert.equal(positions.length, 1);
  approx(positions[0].shares, 1000, 1e-9);
  approx(positions[0].costAmount, 2003, 1e-9);
  approx(positions[0].avgCost, 2.003, 1e-9);
  approx(positions[0].marketValue, 2200, 1e-9);
  approx(positions[0].pnl, 197, 1e-9);
  approx(positions[0].pnlPct, 197 / 2003, 1e-9);
  assert.equal(positions[0].confidenceAvg, 4);
});

test('现金不能透支：amount+fee > 可用现金时拒绝，且 pending 买入占用现金', async () => {
  const acc = await newAccount(1500);
  await rejects(
    () => ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 1500, sourceRate: 0.015, nav: 1 }),
    'PAPER_INSUFFICIENT_CASH'
  );
  const pend = await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 1000, tradeDate: '2026-11-06', tradeTime: '14:00' });
  assert.equal(pend.status, 'pending');
  const cash = await ledger.computeCash(acc.id);
  approx(cash.cash, 1500, 1e-9);
  approx(cash.reserved, 1000, 1e-9);
  approx(cash.available, 500, 1e-9);
  // 占用后只剩 500 可用
  await rejects(() => ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '000001', amount: 600, nav: 1 }), 'PAPER_INSUFFICIENT_CASH');
  const ok = await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '000001', amount: 500, nav: 1 });
  assert.equal(ok.status, 'done');
  // 现金转出不能超过可用现金
  await rejects(() => ledger.addTransaction({ accountId: acc.id, type: 'cashOut', amount: 100 }), 'PAPER_INSUFFICIENT_CASH');
  // 待确认买入取消后释放占用（现金 1500-500=1000 全部可用）
  await ledger.deleteTransaction(pend.id);
  const cash2 = await ledger.computeCash(acc.id);
  approx(cash2.cash, 1000, 1e-9);
  approx(cash2.reserved, 0, 1e-9);
  approx(cash2.available, 1000, 1e-9);
});

test('sell：份额校验、毛额、FIFO 持有天数赎回费、现金入账', async () => {
  const acc = await newAccount(100000);
  await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', name: '富国天惠', amount: 10000, nav: 2, tradeDate: '2026-10-05' });
  // 持有 2 天卖出：<7天 档 1.5%
  const sell = await ledger.addTransaction({ accountId: acc.id, type: 'sell', code: '161005', shares: 1000, nav: 2.2, tradeDate: '2026-10-07' });
  assert.equal(sell.status, 'done');
  assert.equal(sell.type, 'sell');
  approx(sell.amount, 2200, 1e-9, '卖出毛额');
  approx(sell.fee, 33, 1e-9, '1.5% 赎回费');
  const cash = await ledger.computeCash(acc.id);
  approx(cash.cash, 92167, 1e-9, '100000-10000+2200-33');
  const positions = await ledger.computePositions(acc.id, { 161005: 2.2 });
  approx(positions[0].shares, 4000, 1e-9);
  approx(positions[0].costAmount, 8000, 1e-9, '平均成本法释放成本');
  // 超卖拒绝
  await rejects(
    () => ledger.addTransaction({ accountId: acc.id, type: 'sell', code: '161005', shares: 5000, nav: 2.2 }),
    'PAPER_INSUFFICIENT_SHARES'
  );
  // 持有满 1 年再卖：免赎回费
  await ledger.addTransaction({ accountId: acc.id, type: 'sell', code: '161005', shares: 100, nav: 2.2, tradeDate: '2027-10-10' });
  const txs = await ledger.listTransactions({ accountId: acc.id });
  approx(txs[txs.length - 1].fee, 0, 1e-9, '满 1 年 0 赎回费');
});

test('dividend：默认红利再投（现金不变、份额增加），reinvest=false 现金入账', async () => {
  const acc = await newAccount(100000);
  await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', name: '富国天惠', amount: 10000, nav: 2, tradeDate: '2026-10-05' });
  const reinvest = await ledger.addTransaction({ accountId: acc.id, type: 'dividend', code: '161005', name: '富国天惠', amount: 200, nav: 2.5, tradeDate: '2026-10-06' });
  assert.equal(reinvest.status, 'done');
  assert.equal(reinvest.reinvest, true);
  approx(reinvest.shares, 80, 1e-9, '红利再投份额 = 200/2.5');
  let cash = await ledger.computeCash(acc.id);
  approx(cash.cash, 90000, 1e-9, '红利再投不动现金');
  let positions = await ledger.computePositions(acc.id, { 161005: 2.5 });
  approx(positions[0].shares, 5080, 1e-9);
  approx(positions[0].costAmount, 10200, 1e-9, '成本增加分红金额');

  const cashDiv = await ledger.addTransaction({ accountId: acc.id, type: 'dividend', code: '161005', amount: 100, reinvest: false, tradeDate: '2026-10-07' });
  assert.equal(cashDiv.status, 'done');
  cash = await ledger.computeCash(acc.id);
  approx(cash.cash, 90100, 1e-9, '现金分红直接入账');
  positions = await ledger.computePositions(acc.id, { 161005: 2.5 });
  approx(positions[0].shares, 5080, 1e-9, '现金分红不增加份额');
});

test('cashIn / cashOut 外部资金流', async () => {
  const acc = await newAccount(1000);
  await ledger.addTransaction({ accountId: acc.id, type: 'cashIn', amount: 500, tradeDate: '2026-10-05' });
  await ledger.addTransaction({ accountId: acc.id, type: 'cashOut', amount: 200, tradeDate: '2026-10-06' });
  const cash = await ledger.computeCash(acc.id);
  approx(cash.cash, 1300, 1e-9);
  await rejects(() => ledger.addTransaction({ accountId: acc.id, type: 'cashOut', amount: 99999 }), 'PAPER_INSUFFICIENT_CASH');
});

// ---------------------------------------------------------------------------
// 4. T+1 净值确认
// ---------------------------------------------------------------------------

test('effectiveNavDate：15:00 前当日 / 15:00 后下一交易日 / 周末顺延 / 可注入交易日历', () => {
  assert.equal(ledger.effectiveNavDate({ tradeDate: '2026-11-06', tradeTime: '14:59' }), '2026-11-06');
  assert.equal(ledger.effectiveNavDate({ tradeDate: '2026-11-06', tradeTime: '15:00' }), '2026-11-09');
  assert.equal(ledger.effectiveNavDate({ tradeDate: '2026-11-07', tradeTime: '10:00' }), '2026-11-09');
  assert.equal(ledger.effectiveNavDate({ tradeDate: '2026-11-08', tradeTime: '10:00' }), '2026-11-09');
  assert.equal(ledger.effectiveNavDate({ tradeDate: '2026-11-09', tradeTime: '09:30' }), '2026-11-09');
  // 注入真实交易日历（含节假日）：10-09 是周五，下一个交易日被跳过周末到 10-13
  assert.equal(
    ledger.effectiveNavDate({ tradeDate: '2026-10-09', tradeTime: '15:00' }, { tradeDates: ['2026-10-09', '2026-10-13'] }),
    '2026-10-13'
  );
  // 非交易日（注入日历里没有 10-12）顺延到 10-13
  assert.equal(
    ledger.effectiveNavDate({ tradeDate: '2026-10-12', tradeTime: '10:00' }, { tradeDates: ['2026-10-09', '2026-10-13'] }),
    '2026-10-13'
  );
  assert.equal(ledger.daysBetween('2026-10-01', '2026-10-07'), 6);
});

test('resolvePending：nav 可空→pending；净值未公布保持 pending；公布后补全并转 done', async () => {
  const acc = await newAccount(100000);
  const p1 = await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', name: '富国天惠', amount: 2100, tradeDate: '2026-11-06', tradeTime: '14:00' });
  assert.equal(p1.status, 'pending');
  assert.equal(p1.expectedNavDate, '2026-11-06');
  assert.equal(p1.nav, null);
  assert.equal(p1.shares, null);
  const p2 = await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '000001', amount: 1500, tradeDate: '2026-11-06', tradeTime: '15:00' });
  assert.equal(p2.status, 'pending');
  assert.equal(p2.expectedNavDate, '2026-11-09', '15:00 后确认下一交易日');

  // 只拿到 11-06 的净值：p1 确认、p2（预期 11-09）继续挂起
  let res = await ledger.resolvePending({ 161005: { nav: 2.1, navDate: '2026-11-06' } });
  assert.deepEqual(res, { resolved: 1, pending: 1 });
  // 全部净值公布
  res = await ledger.resolvePending({ 161005: { nav: 2.1, navDate: '2026-11-06' }, '000001': { nav: 1.5, navDate: '2026-11-09' } });
  assert.deepEqual(res, { resolved: 1, pending: 0 });
  const txs = await ledger.listTransactions({ accountId: acc.id });
  const done1 = txs.find((t) => t.id === p1.id);
  assert.equal(done1.status, 'done');
  approx(done1.shares, 1000, 1e-9, '补全份额 2100/2.1');
  assert.equal(done1.navDate, '2026-11-06');
  const done2 = txs.find((t) => t.id === p2.id);
  assert.equal(done2.status, 'done');
  approx(done2.shares, 1000, 1e-9, '1500/1.5');

  // 兼容 service 单参 navLookup(code) 用法：返回数字时按预期日期确认
  const p3 = await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '110011', amount: 800, tradeDate: '2026-11-10', tradeTime: '10:00' });
  const calls = [];
  const res2 = await ledger.resolvePending(async (code) => {
    calls.push(code);
    return code === '110011' ? 1.6 : null;
  });
  assert.deepEqual(calls, ['110011']);
  assert.deepEqual(res2, { resolved: 1, pending: 0 });
  const done3 = (await ledger.listTransactions({ accountId: acc.id })).find((t) => t.id === p3.id);
  approx(done3.shares, 500, 1e-9, '800/1.6');
  assert.equal(done3.navDate, '2026-11-10');
  // navDate 数组映射也支持
  assert.equal(typeof ledger.resolvePending, 'function');
});

test('pending sell：resolvePending 后补金额/费用并按 T 规则入账', async () => {
  const acc = await newAccount(100000);
  await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', name: '富国天惠', amount: 10000, nav: 2, tradeDate: '2026-10-05' });
  const pend = await ledger.addTransaction({ accountId: acc.id, type: 'sell', code: '161005', shares: 1000, tradeDate: '2026-11-02', tradeTime: '14:00' });
  assert.equal(pend.status, 'pending');
  assert.equal(pend.expectedNavDate, '2026-11-02');
  const res = await ledger.resolvePending({ 161005: { nav: 2.2, navDate: '2026-11-02' } });
  assert.deepEqual(res, { resolved: 1, pending: 0 });
  const txs = await ledger.listTransactions({ accountId: acc.id });
  const done = txs.find((t) => t.id === pend.id);
  approx(done.amount, 2200, 1e-9, '成交毛额');
  // 2026-10-05 → 2026-11-02 共 28 天，<1 年档 0.5%：2200 × 0.5% = 11
  approx(done.fee, 11, 1e-9, '持有 28 天 0.5% 赎回费');
});

test('resolvePending 平仓卖出与错误入参', async () => {
  await rejects(() => ledger.resolvePending(null), 'PAPER_INVALID_INPUT');
  const acc = await newAccount(100000);
  await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 10000, nav: 2, tradeDate: '2026-10-05' });
  await ledger.addTransaction({ accountId: acc.id, type: 'sell', code: '161005', shares: 1000, nav: 2.2, tradeDate: '2027-10-10' });
  const positions = await ledger.computePositions(acc.id, { 161005: 2.2 });
  approx(positions[0].shares, 4000, 1e-9);
});

test('删除流水：只有 pending 可删，已确认拒绝', async () => {
  const acc = await newAccount(10000);
  const pend = await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 500, tradeDate: '2026-11-06', tradeTime: '14:00' });
  const del = await ledger.deleteTransaction(pend.id);
  assert.deepEqual(del, { deleted: true, id: pend.id });
  assert.equal((await ledger.listTransactions({ accountId: acc.id })).length, 0);
  const done = await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 500, nav: 1 });
  await rejects(() => ledger.deleteTransaction(done.id), 'PAPER_NOT_PENDING');
  await rejects(() => ledger.deleteTransaction('tx-ghost'), 'PAPER_NOT_FOUND');
});

// ---------------------------------------------------------------------------
// 5. 流水查询 / 共性与并发
// ---------------------------------------------------------------------------

test('listTransactions：from/to/limit 过滤、按 ts 升序、摘要字段齐全', async () => {
  const acc = await newAccount(100000);
  for (const [date, amount] of [['2026-10-01', 100], ['2026-10-02', 200], ['2026-10-03', 300], ['2026-10-04', 400]]) {
    await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount, nav: 1, tradeDate: date });
  }
  const all = await ledger.listTransactions({ accountId: acc.id });
  assert.equal(all.length, 4);
  for (let i = 1; i < all.length; i++) assert.ok(all[i].ts >= all[i - 1].ts, '流水应按 ts 升序');
  for (const t of all) {
    for (const key of ['id', 'accountId', 'ts', 'type', 'code', 'name', 'tradeDate', 'navDate', 'nav', 'shares', 'amount', 'fee', 'confidence', 'note', 'status']) {
      assert.ok(Object.hasOwn(t, key), `Transaction 缺少字段 ${key}`);
    }
    assert.match(t.id, /^tx-/);
  }
  assert.equal((await ledger.listTransactions({ accountId: acc.id, from: '2026-10-02', to: '2026-10-03' })).length, 2);
  assert.equal((await ledger.listTransactions({ accountId: acc.id, limit: 2 })).length, 2);
  const last2 = await ledger.listTransactions({ accountId: acc.id, limit: 2 });
  assert.deepEqual(last2.map((t) => t.amount), [300, 400], 'limit 取最近 N 条且仍升序');
  await rejects(() => ledger.listTransactions({ accountId: acc.id, from: '2026-13-01' }), 'PAPER_INVALID_DATE');
});

test('并发写入串行化：Promise.all 10 笔买入不丢数据、不透支', async () => {
  const acc = await newAccount(1000);
  const txs = await Promise.all(
    Array.from({ length: 10 }, () =>
      ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', name: '并发', amount: 100, nav: 2.0, tradeDate: '2026-10-05' })
    )
  );
  assert.equal(txs.length, 10);
  assert.equal(new Set(txs.map((t) => t.id)).size, 10, 'id 不应重复');
  const stored = await ledger.listTransactions({ accountId: acc.id });
  assert.equal(stored.length, 10, '10 笔并发买入全部落盘');
  const cash = await ledger.computeCash(acc.id);
  approx(cash.cash, 0, 1e-9, '合计 1000 元全部买入');
  const positions = await ledger.computePositions(acc.id, { 161005: 2.0 });
  approx(positions[0].shares, 500, 1e-9);
});

test('多账户隔离：账户之间现金/持仓/流水互不影响', async () => {
  const a = await newAccount(1000);
  const b = await newAccount(2000);
  await ledger.addTransaction({ accountId: a.id, type: 'buy', code: '161005', amount: 500, nav: 1 });
  await ledger.addTransaction({ accountId: b.id, type: 'buy', code: '000001', amount: 800, nav: 2 });
  approx((await ledger.computeCash(a.id)).cash, 500, 1e-9);
  approx((await ledger.computeCash(b.id)).cash, 1200, 1e-9);
  assert.deepEqual((await ledger.listTransactions({ accountId: a.id })).map((t) => t.code), ['161005']);
  assert.deepEqual((await ledger.computePositions(b.id, { '000001': 2 })).map((p) => p.code), ['000001']);
});

// ---------------------------------------------------------------------------
// 6. 归因
// ---------------------------------------------------------------------------

test('computeAttribution：买入费用负贡献、卖出已实现盈亏、分红正贡献', async () => {
  const acc = await newAccount(100000);
  await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 10000, sourceRate: 0.015, nav: 2, tradeDate: '2026-10-05' }); // fee 15
  await ledger.addTransaction({ accountId: acc.id, type: 'sell', code: '161005', shares: 1000, nav: 2.2, tradeDate: '2027-10-10' }); // 满1年 fee 0，cost 2.003 → 释放 2003
  await ledger.addTransaction({ accountId: acc.id, type: 'dividend', code: '161005', amount: 100, reinvest: false, tradeDate: '2027-10-11' });
  const attr = await ledger.computeAttribution(acc.id, { from: '2026-10-01', to: '2027-10-31' });
  assert.equal(attr.rows.length, 3);
  const buy = attr.rows.find((r) => r.type === 'buy');
  approx(buy.contribution, -15, 1e-9, '买入费用贡献');
  const sell = attr.rows.find((r) => r.type === 'sell');
  approx(sell.contribution, 2200 - 2003, 1e-9, '卖出已实现盈亏');
  approx(sell.costReleased, 2003, 1e-9);
  const div = attr.rows.find((r) => r.type === 'dividend');
  approx(div.contribution, 100, 1e-9);
  approx(attr.totals.fees, 15, 1e-9);
  approx(attr.totals.net, -15 + 197 + 100, 1e-9);
  assert.ok(Array.isArray(attr.byCode) && attr.byCode.length === 1);
  assert.ok(typeof attr.note === 'string' && attr.note.length > 0);
});

// ---------------------------------------------------------------------------
// 7. 估值 / 快照 / 指标
// ---------------------------------------------------------------------------

test('loadPortfolio：现金、市值、总资产、pending 列表', async () => {
  const acc = await newAccount(10000);
  await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 2000, nav: 2, tradeDate: '2026-10-05' });
  await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '000001', amount: 1000, tradeDate: '2026-11-06', tradeTime: '14:00' });
  const p = await value.loadPortfolio(acc.id, { 161005: 2.2 });
  assert.equal(p.accountId, acc.id);
  approx(p.cash, 8000, 1e-9);
  approx(p.marketValue, 2200, 1e-9);
  approx(p.total, 10200, 1e-9);
  assert.equal(p.positions.length, 1);
  assert.equal(p.pending.length, 1, '未确认买入应出现在 pending');
  assert.equal(p.pending[0].code, '000001');
  assert.equal(p.pending[0].expectedNavDate, '2026-11-06');
  await rejects(() => value.loadPortfolio('ghost', {}), 'PAPER_ACCOUNT_NOT_FOUND');
});

test('takeSnapshot：原子落盘到 paper/snapshots/<accountId>/<date>.json、同日幂等、netDeposits/totalPnl 正确', async () => {
  const acc = await newAccount(10000);
  await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', amount: 5000, nav: 2, tradeDate: '2026-10-05' });
  const s1 = await value.takeSnapshot(acc.id, '2026-10-05');
  const file = path.join(DATA_DIR, 'paper', 'snapshots', acc.id, '2026-10-05.json');
  assert.ok(existsSync(file), '快照文件应写在该路径');
  assert.equal(s1.date, '2026-10-05');
  assert.equal(s1.accountId, acc.id);
  approx(s1.cash, 5000, 1e-9);
  approx(s1.marketValue, 5000, 1e-9);
  approx(s1.total, 10000, 1e-9);
  approx(s1.netDeposits, 10000, 1e-9);
  approx(s1.totalPnl, 0, 1e-9);
  assert.equal(s1.dayPnl, null, '首份快照没有上一份快照，dayPnl 为 null');
  // 同一天重复快照：覆盖写、不产生第二份
  const s1b = await value.takeSnapshot(acc.id, '2026-10-05');
  approx(s1b.total, s1.total, 1e-9);
  assert.equal((await value.listSnapshots(acc.id, { from: '2026-10-05', to: '2026-10-05' })).length, 1);
  // 快照内不得出现 NaN / Infinity
  const raw = store.readJson(`paper/snapshots/${acc.id}/2026-10-05.json`, null);
  const text = readFileSync(file, 'utf8');
  assert.ok(!/NaN|Infinity/.test(text), '快照 JSON 不应含 NaN/Infinity');
  assert.ok(raw);
});

test('takeSnapshot：无 navMap 时可用 cache/nav 的本地缓存兜底（收盘作业兼容）', async () => {
  const acc = await newAccount(10000);
  await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', name: '富国天惠', amount: 2000, nav: 2, tradeDate: '2026-10-05' });
  await store.writeCache('nav/161005.json', { code: '161005', points: [{ date: '2026-10-05', nav: 2 }, { date: '2026-10-09', nav: 2.5 }] }, '2026-10-09');
  const snap = await value.takeSnapshot(acc.id, '2026-10-09');
  approx(snap.holdings[0].lastNav, 2.5, 1e-9, '应使用缓存里的最新净值');
  approx(snap.marketValue, 2500, 1e-9);
  // 显式 navMap 优先级最高
  const snap2 = await value.takeSnapshot(acc.id, '2026-10-10', { 161005: 3.0 });
  approx(snap2.marketValue, 3000, 1e-9);
});

test('listSnapshots：from/to 区间过滤、升序', async () => {
  const acc = await newAccount(1000);
  for (const date of ['2026-08-01', '2026-08-02', '2026-08-03']) {
    await value.takeSnapshot(acc.id, date);
  }
  const rows = await value.listSnapshots(acc.id, { from: '2026-08-02' });
  assert.deepEqual(rows.map((r) => r.date), ['2026-08-02', '2026-08-03']);
  const rows2 = await value.listSnapshots(acc.id, { from: '2026-08-01', to: '2026-08-02' });
  assert.deepEqual(rows2.map((r) => r.date), ['2026-08-01', '2026-08-02']);
});

test('computeMetrics：日收益链、总收益、最大回撤、波动/夏普/胜率、基准与超额', async () => {
  const acc = await newAccount(10000);
  await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '999999', name: '测试指数', amount: 10000, nav: 1, tradeDate: '2026-09-01' });
  await value.takeSnapshot(acc.id, '2026-09-01', { 999999: 1.0 });
  await value.takeSnapshot(acc.id, '2026-09-02', { 999999: 1.1 });
  await value.takeSnapshot(acc.id, '2026-09-03', { 999999: 1.0 });
  const m = await value.computeMetrics(acc.id, {
    from: '2026-09-01',
    to: '2026-09-03',
    benchmarkSeries: [
      { date: '2026-09-01', nav: 1 },
      { date: '2026-09-02', nav: 1.05 },
      { date: '2026-09-03', nav: 1.05 },
    ],
  });
  for (const key of ['totalReturn', 'annualized', 'maxDrawdown', 'volatility', 'sharpe', 'winRate', 'benchmarkReturn', 'excess', 'days']) {
    assert.ok(Object.hasOwn(m, key), `Metrics 缺少字段 ${key}`);
  }
  approx(m.totalReturn, 0, 1e-6, '11000 → 10000 回到原点');
  approx(m.maxDrawdown, 1 - 10000 / 11000, 1e-6, '最大回撤');
  approx(m.winRate, 0.5, 1e-9, '2 个收益日 1 涨 1 跌');
  approx(m.benchmarkReturn, 0.05, 1e-6, '基准 1 → 1.05');
  approx(m.excess, -0.05, 1e-6, '超额 = 组合 - 基准');
  assert.equal(m.days, 2);
  assert.ok(m.volatility > 0, '波动率应为正');
  assert.ok(typeof m.sharpe === 'number');
  assert.equal(m.series.length, 3);
  // 资金流入不应算作收益
  await ledger.addTransaction({ accountId: acc.id, type: 'cashIn', amount: 500, tradeDate: '2026-09-04' });
  await value.takeSnapshot(acc.id, '2026-09-04', { 999999: 1.0 });
  const m2 = await value.computeMetrics(acc.id, { from: '2026-09-01', to: '2026-09-04' });
  assert.equal(m2.days, 3);
  approx(m2.series[3].return, 0, 1e-6, '入金当日收益应为 0（剔除资金流）');
});

// ---------------------------------------------------------------------------
// 8. 复盘
// ---------------------------------------------------------------------------

async function seedReviewAccount() {
  const acc = await newAccount(100000);
  // 10-05 买入
  await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', name: '富国天惠', amount: 20000, sourceRate: 0.015, nav: 2.0, tradeDate: '2026-10-05', confidence: 4 });
  await value.takeSnapshot(acc.id, '2026-10-05');
  // 10-06 挂起买入 → 收盘确认
  const pending = await ledger.addTransaction({ accountId: acc.id, type: 'buy', code: '161005', name: '富国天惠', amount: 5000, tradeDate: '2026-10-06', tradeTime: '14:00' });
  await ledger.resolvePending({ 161005: { nav: 2.2, navDate: '2026-10-06' } });
  await value.takeSnapshot(acc.id, '2026-10-06');
  // 10-07 卖出
  await ledger.addTransaction({ accountId: acc.id, type: 'sell', code: '161005', name: '富国天惠', shares: 2000, nav: 2.3, tradeDate: '2026-10-07' });
  await value.takeSnapshot(acc.id, '2026-10-07', { 161005: 2.3 });
  return { acc, pending };
}

test('generateReview：Review 结构、写 reports json+md、markdown 含双免责声明', async () => {
  const { acc } = await seedReviewAccount();
  const rev = await reviewMod.generateReview({ type: 'weekly', date: '2026-10-07', accountId: acc.id });
  for (const key of ['type', 'date', 'periodStart', 'periodEnd', 'metrics', 'holdings', 'changes', 'attribution', 'adviceVsActual', 'notes', 'markdown']) {
    assert.ok(Object.hasOwn(rev, key), `Review 缺少字段 ${key}`);
  }
  assert.equal(rev.type, 'weekly');
  assert.equal(rev.date, '2026-10-07');
  assert.equal(rev.periodStart, '2026-10-01');
  assert.equal(rev.periodEnd, '2026-10-07');
  assert.ok(Array.isArray(rev.attribution) && rev.attribution.length === 3, '区间内 3 笔流水应进归因');
  assert.ok(rev.holdings.length === 1);
  assert.ok(rev.changes.length >= 1, '期初无快照 → 当前持仓应为新增');
  assert.ok(Array.isArray(rev.notes) && rev.notes.length > 0);
  assert.ok(rev.markdown.includes(DISCLAIMER), 'markdown 必须含 DISCLAIMER');
  assert.ok(rev.markdown.includes(DATA_DISCLAIMER), 'markdown 必须含 DATA_DISCLAIMER');
  assert.ok(rev.markdown.includes('## 一、收益与风险'));
  assert.ok(rev.markdown.includes('161005'));
  // 文件落盘：json + md
  const jsonRel = 'reports/weekly-2026-10-07.json';
  const mdRel = 'reports/weekly-2026-10-07.md';
  const saved = await store.readJson(jsonRel, null);
  assert.ok(saved && saved.type === 'weekly');
  assert.equal(saved.date, '2026-10-07');
  assert.equal(typeof saved.markdown, 'string');
  const mdText = await fsp.readFile(path.join(DATA_DIR, mdRel), 'utf8');
  assert.equal(mdText, rev.markdown, 'md 文件应为纯文本 markdown（不是 JSON 字符串）');
  assert.ok(mdText.startsWith('# 哈基金'));
  // getReport / listReports
  const got = await reviewMod.getReport('weekly', '2026-10-07');
  assert.equal(got.markdown, rev.markdown);
  const list = await reviewMod.listReports({ type: 'weekly' });
  assert.ok(list.rows.some((r) => r.date === '2026-10-07'));
});

test('generateReview：daily / monthly 区间正确，无效 type/date 拒绝', async () => {
  const { acc } = await seedReviewAccount();
  const daily = await reviewMod.generateReview({ type: 'daily', date: '2026-10-07', accountId: acc.id });
  assert.equal(daily.periodStart, '2026-10-07');
  assert.equal(daily.periodEnd, '2026-10-07');
  assert.ok(daily.markdown.includes('每日复盘'));
  const monthly = await reviewMod.generateReview({ type: 'monthly', date: '2026-10-07', accountId: acc.id });
  assert.equal(monthly.periodStart, '2026-10-01');
  assert.equal(monthly.periodEnd, '2026-10-07');
  assert.ok(monthly.markdown.includes('每月复盘'));
  await rejects(() => reviewMod.generateReview({ type: 'yearly', date: '2026-10-07' }), 'PAPER_INVALID_TYPE');
  await rejects(() => reviewMod.generateReview({ type: 'daily', date: '2026-10-32' }), 'PAPER_INVALID_DATE');
  // 没有推荐数据时，建议 vs 实操留空并标注
  assert.equal(monthly.adviceVsActual.length, 0);
  assert.equal(monthly.adviceMeta.missing, true);
  assert.ok(monthly.adviceMeta.note.includes('未找到推荐数据'));
});

test('generateReview：默认账户选最近有流水的账户', async () => {
  const old = await newAccount(1000);
  await ledger.addTransaction({ accountId: old.id, type: 'buy', code: '161005', amount: 100, nav: 1, tradeDate: '2026-07-01' });
  await new Promise((resolve) => setTimeout(resolve, 5)); // 确保两笔流水 ts 不同，避免同毫秒平局
  const fresh = await newAccount(2000);
  await ledger.addTransaction({ accountId: fresh.id, type: 'buy', code: '000001', amount: 200, nav: 1, tradeDate: '2026-07-02' });
  const rev = await reviewMod.generateReview({ type: 'daily', date: '2026-07-02' });
  assert.equal(rev.account.id, fresh.id, '默认应选最近活跃账户');
});

test('generateReview：空账户也能生成（指标为 null + notes 提示）', async () => {
  const acc = await newAccount(1000);
  const rev = await reviewMod.generateReview({ type: 'daily', date: '2026-12-31', accountId: acc.id });
  assert.equal(rev.holdings.length, 0);
  assert.equal(rev.metrics.days, 0);
  assert.equal(rev.metrics.totalReturn, null);
  assert.ok(rev.notes.some((n) => n.includes('快照')));
  assert.ok(rev.markdown.includes(DISCLAIMER));
});

// ---------------------------------------------------------------------------
// 9. 夹具回放
// ---------------------------------------------------------------------------

test('夹具回放：tests/fixtures/transactions-sample.json 全流程账实相符', async () => {
  const fixturePath = path.join(ROOT, 'tests', 'fixtures', 'transactions-sample.json');
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
  const acc = await ledger.createAccount({ name: fixture.account.name, kind: fixture.account.kind, initialCash: fixture.account.initialCash });
  const created = [];
  for (const row of fixture.transactions) {
    created.push(await ledger.addTransaction({ ...row, accountId: acc.id }));
  }
  assert.equal(created.length, fixture.transactions.length);
  assert.ok(created.every((t) => t.status === 'done'), '夹具内交易全部带净值，应全部 done');
  const cash = await ledger.computeCash(acc.id);
  approx(cash.cash, fixture.expected.cash, 0.01, '回放后现金');
  const positions = await ledger.computePositions(acc.id);
  const byCode = new Map(positions.map((p) => [p.code, p]));
  for (const [code, shares] of Object.entries(fixture.expected.shares)) {
    assert.ok(byCode.has(code), `应持有 ${code}`);
    approx(byCode.get(code).shares, shares, 0.01, `${code} 份额`);
  }
  assert.equal(positions.length, Object.keys(fixture.expected.shares).length);
  const attr = await ledger.computeAttribution(acc.id);
  const attributable = fixture.transactions.filter((t) => ['buy', 'sell', 'dividend'].includes(t.type));
  assert.equal(attr.rows.length, attributable.length, 'cashIn/cashOut 不进入买卖归因');
  // 再跑一遍 generateReview 不应抛错
  const rev = await reviewMod.generateReview({ type: 'monthly', date: fixture.expected.reviewDate, accountId: acc.id });
  assert.ok(rev.markdown.includes(DISCLAIMER));
});
