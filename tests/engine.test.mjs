/**
 * dsh-hajijin 引擎层测试（纯 Node，零依赖，不联网）。
 *
 * 覆盖：indicators / score / strategy / plan / pool 五个模块的数值口径、
 * 契约字段与边界行为。基金池测试全部使用 fixture + 内存 fake deps。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  computeIndicators,
  movingAverage,
  macd,
  rsi,
  maxDrawdown,
  annualizedVol,
  sharpe,
  returnsOver,
} from '../lib/indicators.mjs';
import * as indicatorsModule from '../lib/indicators.mjs';
import { normalizeCrossSection, scoreFund, rankAndPick } from '../lib/score.mjs';
import * as scoreModule from '../lib/score.mjs';
import { buildAdvice, actionFromScore } from '../lib/strategy.mjs';
import * as strategyModule from '../lib/strategy.mjs';
import { buildDcaPlan, explainPlan, previewNextDate, nextDatesFor } from '../lib/plan.mjs';
import * as planModule from '../lib/plan.mjs';
import { buildPool, classifyCategory, yearsSince, buildPoolEntry } from '../lib/pool.mjs';
import * as poolModule from '../lib/pool.mjs';
import { DEFAULT_CONFIG, normalizeConfig, getWeights } from '../lib/config.mjs';
import { SCORE_PARTS, DISCLAIMER, CATEGORIES } from '../lib/constants.mjs';

// ---------------------------------------------------------------- helpers

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

const close = (actual, expected, eps, msg) =>
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= eps,
    msg ?? `expected ${actual} ≈ ${expected}`,
  );

const round = (v, digits = 0) => {
  const f = 10 ** digits;
  return Math.round((v + Number.EPSILON) * f) / f;
};

/** 从 end 往前数 count 个工作日，升序返回 YYYY-MM-DD。 */
function weekdayDates(count, endDate = '2026-10-30') {
  const dates = [];
  let cur = new Date(`${endDate}T00:00:00Z`);
  while (dates.length < count) {
    const day = cur.getUTCDay();
    if (day !== 0 && day !== 6) dates.push(cur.toISOString().slice(0, 10));
    cur = new Date(cur.getTime() - 86400000);
  }
  return dates.reverse();
}

/** 确定性伪随机净值序列（避免测试依赖真实数据/网络）。 */
function makePoints(count = 300, { start = 1.2, drift = 0.0012, vol = 0.004, seed = 7 } = {}) {
  const dates = weekdayDates(count);
  let s = seed % 2147483648;
  const rnd = () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
  let nav = start;
  return dates.map((date, i) => {
    if (i > 0) nav = nav * (1 + drift + (rnd() - 0.5) * 2 * vol);
    nav = round(Math.max(0.01, nav), 4);
    return { date, nav, accNav: nav, adjNav: nav };
  });
}

function makeIndicators(pointOptions) {
  return computeIndicators(makePoints(300, pointOptions));
}

function makeEntry(overrides = {}) {
  return {
    code: '161005',
    name: '富国天惠',
    pinyin: 'fgth',
    type: '混合型-偏股',
    category: 'equity',
    scaleYi: 120,
    riskLevel: 4,
    establishDate: '2005-11-16',
    navDate: '2026-10-30',
    minBuyYuan: 100,
    fees: { buyRate: 0.0015, sourceRate: 0.0015, redeemLt7d: 0.015, redeemLt1y: 0.005, redeemGe1y: 0 },
    returns: { w1: 0.01, m1: 0.02, m3: 0.05, m6: 0.1, y1: 0.2, y2: 0.3, y3: 0.4 },
    indicators: makeIndicators({ start: 1.2, drift: 0.0015, seed: 2 }),
    ...overrides,
  };
}

const PART_KEYS = [...SCORE_PARTS];

// ---------------------------------------------------------------- indicators

test('indicators: movingAverage 窗口与空值', () => {
  assert.deepEqual(movingAverage([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
  assert.deepEqual(movingAverage([1, 2], 3), [null, null]);
  const ma2 = movingAverage([1, 2, 3, 4], 2);
  assert.deepEqual(ma2, [null, 1.5, 2.5, 3.5]);
});

test('indicators: returnsOver 区间收益与数据不足', () => {
  assert.equal(returnsOver([100, 110, 121], 1), 0.1);
  assert.equal(returnsOver([100, 110, 121], 2), 0.21);
  assert.equal(returnsOver([100, 110], 2), null);
});

test('indicators: maxDrawdown 手算值（正向幅度、绝对下标）', () => {
  assert.deepEqual(maxDrawdown([1, 1.2, 0.9, 1.1]), {
    max: 0.25,
    peakIdx: 1,
    troughIdx: 2,
    current: round((1.2 - 1.1) / 1.2, 6),
  });
  assert.deepEqual(maxDrawdown([1]), { max: null, peakIdx: null, troughIdx: null, current: null });
  // from=2 时从下标 2 起算，返回的仍是原数组下标
  const dd = maxDrawdown([1, 2, 1.5, 1.8, 1], 2);
  close(dd.max, round((1.8 - 1) / 1.8, 6), 1e-9);
  assert.equal(dd.peakIdx, 3);
  assert.equal(dd.troughIdx, 4);
});

test('indicators: rsi 边界（单边涨/跌/走平）与不足返回 null', () => {
  const up = Array.from({ length: 20 }, (_, i) => 1 + i * 0.01);
  const down = Array.from({ length: 20 }, (_, i) => 1 - i * 0.01);
  const flat = Array.from({ length: 20 }, () => 1);
  assert.equal(rsi(up), 100);
  assert.equal(rsi(down), 0);
  assert.equal(rsi(flat), 50);
  assert.equal(rsi([1, 2, 3]), null);
});

test('indicators: annualizedVol / sharpe', () => {
  close(annualizedVol([0.01, -0.01]), 0.158745, 1e-5);
  assert.equal(annualizedVol([0.01]), null);
  const s = sharpe([0.01, -0.01]);
  assert.equal(typeof s, 'number');
  assert.ok(s < 0);
  assert.equal(sharpe([0.01, 0.01]), null); // 零波动 → 夏普无意义
  assert.equal(sharpe([0.01]), null);
});

test('indicators: macd 数据不足返回空、上升序列为 bull', () => {
  const short = macd(Array.from({ length: 20 }, (_, i) => 1 + i * 0.01));
  assert.equal(short?.dif ?? null, null);
  const rising = Array.from({ length: 80 }, (_, i) => 1.01 ** i);
  const m = macd(rising);
  assert.equal(m.state, 'bull');
  assert.equal(typeof m.dif, 'number');
  close(m.hist, round(m.dif - m.dea, 6), 1e-6);
});

test('indicators: computeIndicators 上升序列关键数值', () => {
  const dates = weekdayDates(100);
  const points = Array.from({ length: 100 }, (_, i) => {
    const nav = 1.01 ** i;
    return { date: dates[i], nav, adjNav: nav, accNav: nav };
  });
  const ind = computeIndicators(points);
  assert.equal(ind.bars, 100);
  assert.equal(ind.asOf, points.at(-1).date);
  close(ind.returns.r20, 1.01 ** 20 - 1, 1e-5);
  close(ind.returns.r60, 1.01 ** 60 - 1, 1e-5);
  assert.equal(ind.returns.r120, null); // 需要 121 个点
  assert.ok(ind.ma.ma20 > 0);
  assert.ok(ind.ma.ma60 > 0);
  assert.ok(ind.ma.ma20Slope > 0, '上升序列 MA20 斜率应为正');
  assert.equal(ind.ma.aboveMa20, true);
  assert.equal(ind.ma.aboveMa60, true);
  assert.equal(ind.macd.state, 'bull');
  assert.equal(ind.rsi14, 100);
  assert.ok(Math.abs(ind.drawdown.max60) < 1e-4);
  assert.ok(Math.abs(ind.drawdown.current60) < 1e-4);
  assert.ok(Math.abs(ind.risk.vol) < 1e-3, '恒定收益率下波动应接近 0');
  assert.equal(ind.risk.sharpe, null); // 恒定收益率 → 零波动
  assert.ok(Array.isArray(ind.series.dates));
  assert.equal(ind.series.dates.at(-1), points.at(-1).date);
  assert.ok(ind.series.dates.length <= 250);
});

test('indicators: 空/极短输入不抛异常、字段为 null', () => {
  for (const input of [undefined, null, [], ['bad'], [{ date: '2026-01-01' }]]) {
    const ind = computeIndicators(input);
    assert.equal(ind.bars, 0);
    assert.equal(ind.asOf, null);
    assert.equal(ind.returns.r20, null);
    assert.equal(ind.ma.ma20, null);
    assert.equal(ind.macd.dif, null);
    assert.equal(ind.rsi14, null);
    assert.equal(ind.drawdown.max60, null);
    assert.equal(ind.risk.calmar, null);
    assert.deepEqual(ind.series.dates, []);
  }
  // 40 个点：ma20 有值、ma60/drawdown60 仍为 null
  const short = computeIndicators(makePoints(40));
  assert.equal(short.bars, 40);
  assert.equal(typeof short.ma.ma20, 'number');
  assert.equal(short.ma.ma60, null);
  assert.equal(short.drawdown.max60, null);
  assert.equal(short.risk.maxDrawdownY3, null);
});

test('indicators: 乱序、重复日期与非法点清洗', () => {
  const ind = computeIndicators([
    { date: '2026-01-03', nav: 3 },
    { date: 'bad-date', nav: 9 },
    { date: '2026-01-01', nav: 1 },
    { date: '2026-01-02', nav: 2 },
    { date: '2026-01-02', nav: 2.5 },
    { date: '2026-01-04', nav: -1 },
  ]);
  assert.equal(ind.bars, 3); // 3 个合法交易日，重复日期保留最后一个
  assert.equal(ind.lastNav, 3);
  assert.deepEqual(ind.series.nav, [1, 2.5, 3]);
});

test('indicators: 缺 adjNav 时回退 nav，有 equityReturn 时复利还原', () => {
  const navOnly = makePoints(100);
  const ind = computeIndicators(navOnly.map((p) => ({ date: p.date, nav: p.nav, accNav: p.accNav })));
  assert.equal(ind.adjLast, ind.lastNav);
  close(ind.returns.r20, navOnly.at(-1).nav / navOnly.at(-21).nav - 1, 1e-5);

  const erPoints = [
    { date: '2026-01-01', nav: 1.0, equityReturn: null },
    { date: '2026-01-02', nav: 0.9, equityReturn: -0.05 },
    { date: '2026-01-03', nav: 0.91, equityReturn: 0.01 },
    { date: '2026-01-04', nav: 0.92, equityReturn: 0.01 },
  ];
  const erInd = computeIndicators(erPoints);
  close(erInd.adjLast, 0.969095, 1e-9);
  assert.notEqual(erInd.adjLast, erInd.lastNav);
});

test('indicators: nav-161005 fixture 全字段可算', () => {
  const nav = fixture('nav-161005.json');
  const ind = computeIndicators(nav.points);
  assert.equal(ind.bars, 300);
  assert.equal(ind.asOf, nav.points.at(-1).date);
  assert.equal(typeof ind.returns.r250, 'number');
  assert.equal(typeof ind.ma.ma60, 'number');
  assert.equal(typeof ind.risk.calmar, 'number');
  assert.equal(typeof ind.risk.maxDrawdownY3, 'number');
  assert.ok(ind.drawdown.max60 >= 0);
  assert.equal(ind.series.dates.length, 250);
  assert.equal(ind.series.nav.length, 250);
  assert.equal(ind.series.adjNav.length, 250);
  assert.equal(ind.series.drawdownSeries.length, 250);
});

// ---------------------------------------------------------------- score

test('score: 六个分项键严格等于 SCORE_PARTS', () => {
  const scored = scoreFund(makeEntry(), DEFAULT_CONFIG);
  assert.deepEqual(Object.keys(scored.parts), PART_KEYS);
  assert.equal(typeof scored.total, 'number');
  assert.ok(scored.total >= 0 && scored.total <= 100);
  assert.ok(Array.isArray(scored.reasons) && scored.reasons.length > 0);
  for (const part of PART_KEYS) {
    const v = scored.parts[part];
    assert.equal(typeof v, 'number', part);
    assert.ok(v >= 0 && v <= 100, `${part}=${v}`);
  }
});

test('score: 权重为 100% momentum 时 total 等于 momentum 分项', () => {
  const weights = Object.fromEntries(PART_KEYS.map((k) => [k, k === 'momentum' ? 100 : 0]));
  const scored = scoreFund(makeEntry(), { ...DEFAULT_CONFIG, weights });
  assert.equal(scored.total, scored.parts.momentum);
  const onlyMomentum = computeIndicators(makePoints(300, { start: 1, drift: 0.0001, seed: 5 }));
  const weak = scoreFund(makeEntry({ indicators: onlyMomentum }), DEFAULT_CONFIG);
  const strong = scoreFund(makeEntry(), DEFAULT_CONFIG);
  assert.ok(strong.total > weak.total, '强动量基金总分应更高');
});

test('score: 百分数权重与小数权重（getWeights）等价；风险档位权重生效', () => {
  const entry = makeEntry();
  const percent = scoreFund(entry, DEFAULT_CONFIG);
  const fraction = scoreFund(entry, { ...DEFAULT_CONFIG, weights: getWeights('mid') });
  assert.equal(percent.total, fraction.total);

  const { weights, ...rest } = DEFAULT_CONFIG;
  const tierCfg = { ...rest, risk: { tier: 'veryLow' } };
  const tiered = scoreFund(entry, tierCfg);
  const w = getWeights('veryLow');
  const expected = round(PART_KEYS.reduce((sum, k) => sum + w[k] * tiered.parts[k], 0), 1);
  assert.equal(tiered.total, expected);
});

test('score: normalizeCrossSection 百分位（边界 / 缺失 / 并列）', () => {
  const entries = [0.1, 0.2, 0.2, null].map((r20, i) => ({
    code: `e${i}`,
    indicators: { returns: { r20 } },
  }));
  const out = normalizeCrossSection(entries, ['momentum'], { horizon: 'mid' });
  assert.equal(out.length, 4);
  assert.equal(out[0].percentiles.momentum, 0);
  assert.equal(out[1].percentiles.momentum, 75);
  assert.equal(out[2].percentiles.momentum, 75);
  assert.equal(out[3].percentiles.momentum, 50);
  assert.equal(entries[0].percentiles, undefined, '不应原地修改入参');
});

test('score: normalizeCrossSection 支持点号路径与单元素', () => {
  const out = normalizeCrossSection(
    [{ code: 'a', returns: { y1: 0.1 } }, { code: 'b', returns: { y1: 0.3 } }],
    ['returns.y1'],
  );
  assert.equal(out[0].percentiles['returns.y1'], 0);
  assert.equal(out[1].percentiles['returns.y1'], 100);
  const single = normalizeCrossSection([{ code: 'x', indicators: {} }], ['drawdown'], {});
  assert.equal(single[0].percentiles.drawdown, 50);
});

test('score: rankAndPick 按分数降序、rank 递增、类别保底', () => {
  const cfg = { ...DEFAULT_CONFIG, pool: { ...DEFAULT_CONFIG.pool, recommendCount: 3 } };
  const scored = [
    { code: '000003', name: '稳健债券', category: 'bond', score: { total: 40, parts: { quality: 50, riskAdjusted: 50 } } },
    { code: '000001', name: '华夏成长', category: 'index', score: { total: 30, parts: { quality: 50, riskAdjusted: 50 } } },
    { code: '161005', name: '富国天惠', category: 'equity', score: { total: 90, parts: { quality: 50, riskAdjusted: 50 } } },
    { code: '110011', name: '易方达中小盘', category: 'equity', score: { total: 85, parts: { quality: 50, riskAdjusted: 50 } } },
  ];
  const picked = rankAndPick(scored, cfg);
  assert.equal(picked.length, 3);
  assert.deepEqual(picked.map((p) => p.code), ['161005', '000003', '000001']);
  assert.deepEqual(picked.map((p) => p.rank), [1, 2, 3]);
  assert.deepEqual(new Set(picked.map((p) => p.category)), new Set(['equity', 'index', 'bond']));
  for (let i = 1; i < picked.length; i += 1) {
    assert.ok(picked[i - 1].score.total >= picked[i].score.total);
  }
});

test('score: rankAndPick 同分按 code 升序、limit 夹取', () => {
  const tie = [
    { code: 'b', name: 'B', category: 'equity', score: { total: 70, parts: { quality: 50, riskAdjusted: 50 } } },
    { code: 'a', name: 'A', category: 'equity', score: { total: 70, parts: { quality: 50, riskAdjusted: 50 } } },
  ];
  const cfg2 = { ...DEFAULT_CONFIG, pool: { ...DEFAULT_CONFIG.pool, recommendCount: 2 } };
  assert.deepEqual(rankAndPick(tie, cfg2).map((p) => p.code), ['a', 'b']);

  const cfg1 = { ...DEFAULT_CONFIG, pool: { ...DEFAULT_CONFIG.pool, recommendCount: 0 } };
  assert.equal(rankAndPick(tie, cfg1).length, 1, 'recommendCount 会被夹到 >=1');
});

test('score: rankAndPick 对无 score 的条目即时评分', () => {
  const entries = [makeEntry(), makeEntry({ code: '000001', category: 'index', indicators: makeIndicators({ drift: 0.0002, seed: 8 }) })];
  const picked = rankAndPick(entries, DEFAULT_CONFIG);
  assert.equal(picked.length, 2);
  for (const p of picked) {
    assert.ok(p.score);
    assert.equal(typeof p.score.total, 'number');
    assert.ok(p.score.total >= 0 && p.score.total <= 100);
  }
});

// ---------------------------------------------------------------- strategy

test('strategy: actionFromScore 阈值边界（有/无持仓）', () => {
  const cfg = DEFAULT_CONFIG;
  assert.equal(actionFromScore(80, { holding: false }, cfg), 'buy');
  assert.equal(actionFromScore(79.9, { holding: false }, cfg), 'observe');
  assert.equal(actionFromScore(65, { holding: false }, cfg), 'observe');
  assert.equal(actionFromScore(65, { holding: true }, cfg), 'hold');
  assert.equal(actionFromScore(50, { holding: false }, cfg), 'observe');
  assert.equal(actionFromScore(49.9, { holding: false }, cfg), 'avoid');
  assert.equal(actionFromScore(49.9, { holding: true }, cfg), 'reduce');
  assert.equal(actionFromScore(82, { holding: false, category: 'equity' }, cfg), 'buy');
  // 跌破 MA60 再降一级（buy → observe）
  assert.equal(
    actionFromScore(82, { holding: false, indicators: { ma: { aboveMa60: false } } }, cfg),
    'observe',
  );
});

test('strategy: 跌破 MA60 / 宏观收紧时动作降级', () => {
  const below = makeEntry();
  below.indicators = { ...below.indicators, ma: { ...below.indicators.ma, aboveMa60: false } };
  const advice = buildAdvice({ ...below, score: { total: 82, parts: { momentum: 80 }, reasons: ['动量强'] } }, DEFAULT_CONFIG);
  assert.equal(advice.action, 'observe');

  const tightening = { ...DEFAULT_CONFIG, macro: { state: 'tightening' } };
  const equity = buildAdvice({ ...makeEntry(), score: { total: 82, parts: {} } }, tightening);
  assert.equal(equity.action, 'observe');
  const bond = buildAdvice(
    { ...makeEntry({ code: '000003', category: 'bond' }), score: { total: 82, parts: {} } },
    tightening,
  );
  assert.equal(bond.action, 'buy', '收紧周期债券不受权益降级影响');
});

test('strategy: buildAdvice 输出契约字段（buy）', () => {
  const advice = buildAdvice(makeEntry({ score: { total: 82, parts: { momentum: 80, trend: 70 }, reasons: ['动量强', '趋势好'] } }), DEFAULT_CONFIG);
  assert.equal(advice.code, '161005');
  assert.equal(advice.name, '富国天惠');
  assert.equal(typeof advice.score, 'number');
  assert.equal(advice.action, 'buy');
  assert.ok(advice.confidence >= 20 && advice.confidence <= 95);
  assert.ok(Array.isArray(advice.reasons) && advice.reasons.length > 0);
  assert.ok(Array.isArray(advice.risks));
  assert.ok([1, 2, 3].includes(advice.plan.batches));
  assert.ok(advice.plan.amountPerBatchYuan > 0);
  assert.equal(advice.plan.amountPerBatchYuan % 10, 0);
  assert.equal(advice.plan.minBuyYuan, 100);
  assert.equal(advice.plan.positionCapPct, 60); // mid 档 positionCap
  assert.ok(['drawdown', 'ma'].includes(advice.stopLoss.type));
  assert.equal(advice.stopLoss.value, 0.09);
  assert.equal(typeof advice.stopLoss.note, 'string');
  assert.ok(Array.isArray(advice.steps) && advice.steps.length >= 3 && advice.steps.length <= 6);
  const stepsText = advice.steps.join('\n');
  assert.match(stepsText, /15:00/);
  assert.match(stepsText, /T\+1/);
  assert.equal(advice.disclaimer, DISCLAIMER);
  assert.match(advice.summary, /161005/);
  assert.doesNotMatch(JSON.stringify(advice), /保证|稳赚|保本|必赚/);
});

test('strategy: 持仓时 hold / reduce 与仓位口径', () => {
  const hold = buildAdvice(
    { ...makeEntry(), score: { total: 70, parts: {} } },
    DEFAULT_CONFIG,
    { holdings: [{ code: '161005', name: '富国天惠', weightPct: 20 }] },
  );
  assert.equal(hold.action, 'hold');
  assert.equal(hold.plan.batches, 1);

  const reduce = buildAdvice(
    { ...makeEntry(), score: { total: 45, parts: {} } },
    DEFAULT_CONFIG,
    { holdings: [{ code: '161005', name: '富国天惠', weightPct: 20 }] },
  );
  assert.equal(reduce.action, 'reduce');
  assert.ok(reduce.positionPct > 0 && reduce.positionPct < 0.2);
});

test('strategy: ETF 步骤不同；缺指标不抛异常', () => {
  const etf = buildAdvice(
    { ...makeEntry({ code: '510300', category: 'etf' }), score: { total: 82, parts: {} } },
    DEFAULT_CONFIG,
  );
  assert.equal(etf.action, 'buy');
  assert.match(etf.steps.join('\n'), /证券账户|场内/);
  assert.equal(etf.category, 'etf');

  const bare = buildAdvice({ code: '999999', name: '无数据', category: 'equity', score: { total: 60 } }, DEFAULT_CONFIG);
  assert.equal(bare.action, 'observe');
  assert.ok(Array.isArray(bare.risks));
  assert.equal(bare.disclaimer, DISCLAIMER);
});

// ---------------------------------------------------------------- plan

function makeAdvice(code, score, action = 'buy', extra = {}) {
  return {
    code,
    name: `基金${code}`,
    category: 'equity',
    score,
    action,
    reasons: ['综合评分高'],
    risks: ['市场波动'],
    plan: { minBuyYuan: 100 },
    ...extra,
  };
}

const NOV3 = '2026-11-03'; // 周二

function planConfig(overrides = {}) {
  return normalizeConfig({ ...DEFAULT_CONFIG, plan: { ...DEFAULT_CONFIG.plan, ...overrides } });
}

test('plan: 两参调用同步返回普通对象且契约字段齐全', () => {
  const advices = [makeAdvice('000001', 88), makeAdvice('161005', 80), makeAdvice('110011', 72, 'hold')];
  const plan = buildDcaPlan(advices, DEFAULT_CONFIG, { today: NOV3 });
  assert.equal(typeof plan.then, 'undefined', '两参调用必须是同步普通对象');
  assert.equal(typeof plan.generatedAt, 'string');
  assert.equal(plan.frequency, 'weekly');
  assert.equal(plan.amountYuan, 1000);
  assert.ok(Array.isArray(plan.allocations) && plan.allocations.length === 3);
  assert.ok(Array.isArray(plan.nextDates) && plan.nextDates.length === 8);
  assert.equal(plan.nextDates[0], '2026-11-09'); // 契约示例：周二 → 下周一
  assert.equal(plan.nextDate, plan.nextDates[0]);
  assert.ok(Array.isArray(plan.steps) && plan.steps.length >= 4);
  assert.equal(typeof plan.note, 'string');
  assert.equal(plan.disclaimer, DISCLAIMER);
  for (const a of plan.allocations) {
    assert.equal(typeof a.code, 'string');
    assert.equal(typeof a.name, 'string');
    assert.equal(typeof a.category, 'string');
    assert.equal(a.amountYuan % 10, 0);
    assert.ok(a.amountYuan >= a.minBuyYuan && a.minBuyYuan >= 100);
    assert.equal(typeof a.weightPct, 'number');
    assert.equal(typeof a.reason, 'string');
  }
  const total = plan.allocations.reduce((s, a) => s + a.amountYuan, 0);
  assert.equal(total, plan.amountYuan);
  const weightSum = round(plan.allocations.reduce((s, a) => s + a.weightPct, 0), 1);
  close(weightSum, 100, 0.11);
});

test('plan: weekly/biweekly/monthly 期次推导', () => {
  const weekly = nextDatesFor(DEFAULT_CONFIG, NOV3, 3);
  assert.deepEqual(weekly, ['2026-11-09', '2026-11-16', '2026-11-23']);
  assert.deepEqual(nextDatesFor(DEFAULT_CONFIG, '2026-11-02', 1), ['2026-11-09'], '周一 → 下周一');

  const biweeklyCfg = planConfig({ frequency: 'biweekly', weekday: 5 });
  assert.deepEqual(nextDatesFor(biweeklyCfg, NOV3, 3), ['2026-11-06', '2026-11-20', '2026-12-04']);

  const monthlyCfg = planConfig({ frequency: 'monthly', monthDay: 15 });
  assert.deepEqual(nextDatesFor(monthlyCfg, NOV3, 3), ['2026-11-15', '2026-12-15', '2027-01-15']);
  const crossed = planConfig({ frequency: 'monthly', monthDay: 1 });
  assert.deepEqual(nextDatesFor(crossed, '2026-12-20', 2), ['2027-01-01', '2027-02-01'], '跨年进位');
});

test('plan: avoid/reduce 不纳入；金额过小时减少标的不超总额', () => {
  const onlyBad = buildDcaPlan([makeAdvice('000001', 90, 'avoid'), makeAdvice('161005', 80, 'reduce')], DEFAULT_CONFIG, { today: NOV3 });
  assert.equal(onlyBad.allocations.length, 0);
  assert.match(onlyBad.note, /暂无/);

  const cfg = planConfig({ amountYuan: 200 });
  const small = buildDcaPlan([makeAdvice('000001', 90), makeAdvice('161005', 80), makeAdvice('110011', 70)], cfg, { today: NOV3 });
  assert.equal(small.amountYuan, 200);
  assert.equal(small.allocations.reduce((s, a) => s + a.amountYuan, 0), 200);
  assert.ok(small.allocations.length < 3);
  assert.ok(small.allocations.every((a) => a.amountYuan >= 100));

  const holdCountCfg = planConfig({ holdCount: 2 });
  const held = buildDcaPlan([makeAdvice('000001', 90), makeAdvice('161005', 80), makeAdvice('110011', 70)], holdCountCfg, { today: NOV3 });
  assert.equal(held.allocations.length, 2);
});

test('plan: 真实交易日历路径返回 Promise 并校准节假日', async () => {
  const advices = [makeAdvice('000001', 88), makeAdvice('161005', 80), makeAdvice('110011', 72)];
  const holidayCalendar = {
    today: () => NOV3,
    isTradingDay: async (d) => d !== '2026-11-09',
    nextTradingDay: async (d) => (d === '2026-11-09' ? '2026-11-10' : d),
  };
  const pending = buildDcaPlan(advices, DEFAULT_CONFIG, { today: NOV3, calendar: holidayCalendar });
  assert.equal(typeof pending.then, 'function');
  const plan = await pending;
  assert.equal(plan.nextDates[0], '2026-11-10');
  assert.equal(new Set(plan.nextDates).size, plan.nextDates.length, '期次不应重复');

  const allTrading = { today: () => NOV3, isTradingDay: async () => true, nextTradingDay: async (d) => d };
  assert.equal(await previewNextDate(DEFAULT_CONFIG, allTrading), '2026-11-09');
  assert.equal(await previewNextDate(DEFAULT_CONFIG, holidayCalendar), '2026-11-10');
});

test('plan: explainPlan 生成 markdown', () => {
  const plan = buildDcaPlan([makeAdvice('000001', 88)], DEFAULT_CONFIG, { today: NOV3 });
  const md = explainPlan(plan);
  assert.equal(typeof md, 'string');
  assert.match(md, /定投计划/);
  assert.match(md, /000001/);
  assert.match(md, /¥|￥/);
  assert.match(md, /操作步骤/);
  assert.ok(md.includes(DISCLAIMER));
});

test('plan: 无符合标的的 explainPlan 仍可读', () => {
  const plan = buildDcaPlan([makeAdvice('000001', 30, 'avoid')], DEFAULT_CONFIG, { today: NOV3 });
  const md = explainPlan(plan);
  assert.match(md, /暂无/);
  assert.ok(md.includes(DISCLAIMER));
});

// ---------------------------------------------------------------- pool

const rankFixture = fixture('rank-sample.json');
const navFixture = fixture('nav-161005.json');
const macroFixture = fixture('macro-sample.json');

function baseInfo(code, over = {}) {
  return {
    code,
    name: `基金${code}`,
    type: '混合型-偏股',
    riskLevel: 4,
    scaleYi: 50,
    establishDate: '2012-01-04',
    buyable: true,
    minBuyYuan: 100,
    fees: { buyRate: 0.0015, sourceRate: 0.0015 },
    ...over,
  };
}

const fundInfoMap = {
  161005: baseInfo('161005', { name: '富国天惠', scaleYi: 120, establishDate: '2005-11-16' }),
  110011: baseInfo('110011', { name: '易方达中小盘', scaleYi: 80, establishDate: '2008-06-19' }),
  '000001': baseInfo('000001', { name: '华夏成长', type: '指数型-股票', scaleYi: 60, establishDate: '2001-08-01' }),
  '000003': baseInfo('000003', { name: '稳健债券', type: '债券型', scaleYi: 30, riskLevel: 2, establishDate: '2011-05-10' }),
  '000005': baseInfo('000005', { name: '新基金', establishDate: '2025-06-01' }),
  '000006': baseInfo('000006', { name: '迷你基金', scaleYi: 1.0 }),
  '000008': baseInfo('000008', { name: '短净值' }),
  '000009': baseInfo('000009', { name: '大回撤', establishDate: '2015-03-02' }),
};

const navMap = {
  161005: navFixture.points,
  110011: makePoints(300, { start: 1.8, drift: 0.001, seed: 3 }),
  '000001': makePoints(300, { start: 1.1, drift: 0.0008, seed: 5 }),
  '000003': makePoints(300, { start: 1.05, drift: 0.0002, vol: 0.001, seed: 9 }),
  '000005': makePoints(300, { start: 1.0, drift: 0.001, seed: 21 }),
  '000006': makePoints(300, { start: 1.0, drift: 0.001, seed: 23 }),
  '000008': makePoints(20, { start: 1.0, drift: 0.001, seed: 27 }),
  // 近期回撤 + 3 年回撤双超（m00287 软约束口径下仍应拒绝）
  '000009': makePoints(300, { start: 2.0, drift: -0.005, vol: 0.02, seed: 11 }),
};

const etfRows = [
  { code: '159915', name: '创业板ETF', secid: '1.159915', price: 2.1, pct: 0.01, amount: 8e8 },
  { code: '510300', name: '沪深300ETF', secid: '1.510300', price: 4.1, pct: 0.005, amount: 9e8 },
];
const toEtfHistory = (points) => ({
  points: points.map((p) => ({ date: p.date, close: p.adjNav, pct: 0, amount: 1e6 })),
});
const etfHistory = {
  '1.159915': toEtfHistory(makePoints(300, { start: 2.0, drift: 0.0018, vol: 0.012, seed: 13 })),
  '1.510300': toEtfHistory(makePoints(300, { start: 3.8, drift: 0.0008, vol: 0.008, seed: 17 })),
};

function poolDeps(over = {}) {
  return {
    rankSnapshot: rankFixture,
    fundInfoMap,
    navMap,
    macro: macroFixture,
    tradeDate: '2026-10-30',
    fetchEtfList: async () => ({ rows: etfRows }),
    fetchEtfHistory: async (secid) => etfHistory[secid],
    ...over,
  };
}

test('pool: buildPool 漏斗统计与快照字段（场外 + ETF）', async () => {
  const snapshot = await buildPool(structuredClone(DEFAULT_CONFIG), poolDeps());
  assert.equal(snapshot.tradeDate, '2026-10-30');
  assert.equal(typeof snapshot.builtAt, 'string');
  assert.deepEqual(snapshot.stats, {
    universe: 12,
    afterHardFilter: 9,
    longList: 6,
    shortList: 6,
    topList: 6,
  });
  assert.equal(snapshot.params.longListSize, 200);
  assert.equal(snapshot.params.recommendCount, 10);
  assert.equal(snapshot.macro.state, 'easing');
  assert.equal(snapshot.rejected.length, 5);
  assert.ok(snapshot.rejected.length <= 100);
  for (const item of snapshot.rejected) {
    assert.equal(typeof item.code, 'string');
    assert.equal(typeof item.name, 'string');
    assert.match(item.reason, /成立不足|规模|净值历史不足|回撤|缺少基金信息/);
  }
  assert.ok(snapshot.longList.length === 6);
  assert.ok(snapshot.shortList.length === 6);
  assert.ok(snapshot.topList.length === 6 && snapshot.topList.length <= DEFAULT_CONFIG.pool.recommendCount);

  const categories = new Set(snapshot.topList.map((r) => r.category));
  for (const cat of ['equity', 'index', 'bond', 'etf']) {
    assert.ok(categories.has(cat), `topList 应包含类别 ${cat}`);
  }

  const contractKeys = [
    'code', 'name', 'pinyin', 'type', 'category', 'secid', 'scaleYi', 'riskLevel', 'manager',
    'establishDate', 'buyable', 'minBuyYuan', 'fees', 'navDate', 'nav', 'accNav', 'returns',
    'indicators', 'score', 'tags',
  ];
  for (const entry of snapshot.shortList) {
    for (const key of contractKeys) assert.ok(key in entry, `${entry.code} 缺字段 ${key}`);
    assert.deepEqual(Object.keys(entry.fees), ['buyRate', 'sourceRate', 'redeemLt7d', 'redeemLt1y', 'redeemGe1y']);
    assert.deepEqual(Object.keys(entry.returns), ['w1', 'm1', 'm3', 'm6', 'y1', 'y2', 'y3']);
    assert.ok(entry.score && typeof entry.score.total === 'number');
    assert.ok(entry.score.total >= 0 && entry.score.total <= 100);
    assert.ok(Array.isArray(entry.tags));
    if (entry.category === 'etf') {
      assert.match(entry.secid, /^[01]\.\d{6}$/);
    } else {
      assert.equal(entry.secid, null);
    }
  }
  // topList 按总分降序，rank 连续递增
  assert.deepEqual(snapshot.topList.map((r) => r.rank), [1, 2, 3, 4, 5, 6]);
  for (let i = 1; i < snapshot.topList.length; i += 1) {
    assert.ok(snapshot.topList[i - 1].score.total >= snapshot.topList[i].score.total);
  }
  // 排名行里的 y1 收益透传到 PoolEntry
  const fund = snapshot.longList.find((e) => e.code === '161005');
  assert.equal(fund.returns.y1, 0.25);
  assert.equal(fund.manager, null);
  assert.equal(fund.buyable, true);
});

test('pool: 缺排名数据抛 NO_RANKING；空宇宙抛 EMPTY_UNIVERSE', async () => {
  await assert.rejects(
    () => buildPool(structuredClone(DEFAULT_CONFIG), {}),
    (err) => err instanceof Error && err.code === 'NO_RANKING',
  );
  await assert.rejects(
    () => buildPool(structuredClone(DEFAULT_CONFIG), { rankSnapshot: { rows: [] } }),
    (err) => err instanceof Error && err.code === 'EMPTY_UNIVERSE',
  );
});

test('pool: 支持 fetch* 函数（SourceResult 解包）路径', async () => {
  const subset = rankFixture.rows.filter((r) => ['161005', '000001', '000003'].includes(r.code));
  const snapshot = await buildPool(structuredClone(DEFAULT_CONFIG), {
    fetchRanking: async () => ({ ok: true, data: { asOf: '2026-10-30', rows: subset } }),
    fetchFundInfo: async (code) => ({ ok: true, data: fundInfoMap[code] }),
    fetchNav: async (code) => ({ ok: true, data: { code, points: navMap[code] } }),
    macro: macroFixture,
  });
  assert.equal(snapshot.stats.universe, 3);
  assert.equal(snapshot.longList.length, 3);
  assert.equal(snapshot.topList.length, 3);
  assert.equal(snapshot.tradeDate, '2026-10-30');
});

test('pool: 单只数据获取失败只进 rejected，不中断整轮', async () => {
  const subset = rankFixture.rows.filter((r) => ['161005', '110011', '000001', '000003'].includes(r.code));
  const snapshot = await buildPool(structuredClone(DEFAULT_CONFIG), {
    fetchRanking: async () => ({ ok: true, data: { rows: subset } }),
    fetchFundInfo: async (code) => {
      if (code === '110011') throw new Error('network boom');
      return fundInfoMap[code];
    },
    fetchNav: async (code) => ({ data: { code, points: navMap[code] } }),
    macro: macroFixture,
  });
  assert.equal(snapshot.longList.length, 3);
  const failed = snapshot.rejected.find((r) => r.code === '110011');
  assert.ok(failed);
  assert.match(failed.reason, /数据获取失败/);
});

test('pool: ETF 类别关闭时不抓 ETF 列表', async () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.pool.categories.etf = false;
  let etfCalled = false;
  const snapshot = await buildPool(cfg, {
    ...poolDeps(),
    fetchEtfList: async () => {
      etfCalled = true;
      return { rows: etfRows };
    },
  });
  assert.equal(etfCalled, false);
  assert.equal(snapshot.longList.some((e) => e.category === 'etf'), false);
});

test('pool: classifyCategory 类型映射与排除项', () => {
  assert.equal(classifyCategory('混合型-偏股'), 'equity');
  assert.equal(classifyCategory('股票型'), 'equity');
  assert.equal(classifyCategory('指数型-股票'), 'index');
  assert.equal(classifyCategory('指数增强'), 'index');
  assert.equal(classifyCategory('ETF联接'), 'index');
  assert.equal(classifyCategory('ETF'), 'etf');
  assert.equal(classifyCategory('债券型'), 'bond');
  assert.equal(classifyCategory('货币型'), 'bond');
  assert.equal(classifyCategory('QDII-混合偏股'), null);
  assert.equal(classifyCategory('黄金ETF'), null);
  assert.equal(classifyCategory('商品'), null);
  assert.equal(classifyCategory('REITs'), null);
  assert.equal(classifyCategory('混合型', { category: 'index' }), 'index', '显式 category 优先');
  assert.equal(classifyCategory('', { secid: '1.510300' }), 'etf', '有 secid 视为 ETF');
  assert.equal(classifyCategory('未知类型'), null);
});

test('pool: yearsSince 与 buildPoolEntry 字段组装', () => {
  close(yearsSince('2010-01-01', '2026-11-03'), 16.84, 0.05);
  assert.equal(yearsSince('bad', '2026-11-03'), null);
  assert.equal(yearsSince('2030-01-01', '2026-11-03'), null);

  const points = makePoints(120);
  const row = {
    code: '123456',
    name: '测试基金',
    pinyin: 'csjj',
    type: '混合型',
    fee: 0.0012,
    sourceRate: 0.001,
    returns: { w1: 0.01, m1: 0.02, m3: 0.05, m6: 0.08, y1: 0.12, y2: 0.2, y3: 0.3 },
  };
  const info = baseInfo('123456', { name: '测试基金', fees: { buyRate: 0.0018, sourceRate: 0.0015 } });
  const entry = buildPoolEntry({
    row, info, points, indicators: computeIndicators(points), config: structuredClone(DEFAULT_CONFIG), category: 'equity',
  });
  assert.equal(entry.code, '123456');
  assert.equal(entry.category, 'equity');
  assert.equal(entry.secid, null);
  assert.equal(entry.manager, null);
  assert.equal(entry.fees.buyRate, 0.0018);
  assert.equal(entry.fees.sourceRate, 0.0015);
  assert.equal(entry.returns.w1, 0.01);
  assert.equal(entry.returns.y3, 0.3);
  assert.equal(entry.navDate, points.at(-1).date);
  assert.equal(entry.minBuyYuan, 100);
  assert.equal(entry.score, null);

  const etf = buildPoolEntry({
    row: { ...row, code: '510300', name: '沪深300ETF', secid: '1.510300' },
    info: baseInfo('510300', { name: '沪深300ETF', fees: {} }),
    points,
    indicators: computeIndicators(points),
    config: structuredClone(DEFAULT_CONFIG),
    category: 'etf',
  });
  assert.equal(etf.category, 'etf');
  assert.equal(etf.secid, '1.510300');
  assert.equal(etf.fees.buyRate, DEFAULT_CONFIG.paper.etfFee.rate);
  assert.ok(etf.tags.includes('场内 ETF'));
});

test('pool: 成立/规模/净值/回撤四类拒绝原因可读', async () => {
  const snapshot = await buildPool(structuredClone(DEFAULT_CONFIG), poolDeps());
  const byCode = Object.fromEntries(snapshot.rejected.map((r) => [r.code, r.reason]));
  assert.match(byCode['000005'], /成立不足 3 年/);
  assert.match(byCode['000006'], /规模 1\.0 亿低于下限 2 亿/);
  assert.match(byCode['000008'], /净值历史不足 60 个交易日/);
  assert.match(byCode['000009'], /超过风险门槛 22\.5%/);
});

test('pool: 回撤门槛看近期回撤，3 年回撤仅作软约束（m00287）', async () => {
  const dates = weekdayDates(400);
  // 000030：前面暴跌（3 年回撤 77% > gateMaxDD×2.5），最近一年缓慢修复（近期回撤≈0）→ 应通过
  let v = 2.0;
  const crashThenRecover = dates.map((date, i) => {
    v = i < 150 ? v * 0.99 : v * 1.004;
    const nav = round(Math.max(0.01, v), 4);
    return { date, nav, accNav: nav, adjNav: nav };
  });
  // 000031：持续阴跌，近期回撤与 3 年回撤双超 → 应拒绝
  let w = 2.0;
  const steadyDecline = dates.map((date) => {
    w *= 0.996;
    const nav = round(Math.max(0.01, w), 4);
    return { date, nav, accNav: nav, adjNav: nav };
  });
  const rows = [
    {
      code: '000030', name: '旧伤新愈', type: '混合型-偏股', date: '2026-10-30',
      nav: 1, accNav: 1, buyable: true,
      returns: { d1: 0, w1: 0.01, m1: 0.02, m3: 0.05, m6: 0.08, y1: 0.12, y2: 0.1, y3: 0.05 },
      fee: 0.0015, sourceRate: 0.0015,
    },
    {
      code: '000031', name: '持续下跌', type: '混合型-偏股', date: '2026-10-30',
      nav: 1, accNav: 1, buyable: true,
      returns: { d1: 0, w1: 0.02, m1: 0.04, m3: 0.06, m6: 0.1, y1: 0.2, y2: -0.1, y3: -0.3 },
      fee: 0.0015, sourceRate: 0.0015,
    },
  ];
  const snapshot = await buildPool(structuredClone(DEFAULT_CONFIG), {
    rankSnapshot: { asOf: '2026-10-30', rows },
    fundInfoMap: {
      '000030': baseInfo('000030', { name: '旧伤新愈' }),
      '000031': baseInfo('000031', { name: '持续下跌' }),
    },
    navMap: { '000030': crashThenRecover, '000031': steadyDecline },
    macro: macroFixture,
    tradeDate: '2026-10-30',
    fetchEtfList: async () => ({ rows: [] }),
  });
  const codes = snapshot.longList.map((e) => e.code);
  assert.ok(codes.includes('000030'), '3 年回撤大但近期修复的基金应通过');
  assert.ok(!codes.includes('000031'), '近期回撤与 3 年回撤双超的基金应被拒');
  const rejected = snapshot.rejected.find((r) => r.code === '000031');
  assert.ok(rejected);
  assert.match(rejected.reason, /回撤|超过风险门槛/);
  assert.equal(snapshot.stats.universe, 2);
  assert.equal(snapshot.stats.afterHardFilter, 2);
  assert.equal(snapshot.stats.longList, 1);
});

test('pool: 类别配额避免高收益权益把指数/债券挤出 detail', async () => {
  const rows = [];
  const fundInfoMap2 = {};
  const navMap2 = {};
  for (let i = 0; i < 8; i += 1) {
    const code = String(100 + i).padStart(6, '0');
    rows.push({
      code, name: `高收益${i}`, type: '混合型-偏股', date: '2026-10-30',
      nav: 1, accNav: 1, buyable: true,
      returns: { d1: 0, w1: 0.02, m1: 0.05, m3: 0.2, m6: 0.4, y1: 0.9 - i * 0.01, y2: 0.6, y3: 0.5 },
      fee: 0.0015, sourceRate: 0.0015,
    });
    fundInfoMap2[code] = baseInfo(code, { name: `高收益${i}` });
    navMap2[code] = makePoints(300, { start: 1.2, drift: 0.0015, seed: 100 + i });
  }
  rows.push({
    code: '000200', name: '指数基金', type: '指数型-股票', date: '2026-10-30',
    nav: 1, accNav: 1, buyable: true,
    returns: { d1: 0, w1: 0, m1: 0.01, m3: 0.02, m6: 0.03, y1: 0.05, y2: 0.04, y3: 0.03 },
    fee: 0.0015, sourceRate: 0.0015,
  });
  fundInfoMap2['000200'] = baseInfo('000200', { name: '指数基金', type: '指数型-股票' });
  navMap2['000200'] = makePoints(300, { start: 1.0, drift: 0.0006, seed: 201 });
  rows.push({
    code: '000201', name: '债券基金', type: '债券型', date: '2026-10-30',
    nav: 1, accNav: 1, buyable: true,
    returns: { d1: 0, w1: 0, m1: 0.002, m3: 0.005, m6: 0.01, y1: 0.02, y2: 0.02, y3: 0.02 },
    fee: 0.0015, sourceRate: 0.0015,
  });
  fundInfoMap2['000201'] = baseInfo('000201', { name: '债券基金', type: '债券型', riskLevel: 2 });
  navMap2['000201'] = makePoints(300, { start: 1.0, drift: 0.0002, vol: 0.001, seed: 202 });

  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.pool.detailPoolSize = 3; // 配额总量 220 > 预算 3，按比例收缩后每类至少 1 只
  const snapshot = await buildPool(cfg, {
    rankSnapshot: { asOf: '2026-10-30', rows },
    fundInfoMap: fundInfoMap2,
    navMap: navMap2,
    macro: macroFixture,
    tradeDate: '2026-10-30',
    fetchEtfList: async () => ({ rows: [] }),
  });
  assert.equal(snapshot.stats.afterHardFilter, 10);
  assert.equal(snapshot.longList.length, 3);
  assert.deepEqual(
    snapshot.longList.map((e) => e.category).sort(),
    ['bond', 'equity', 'index'],
  );
});

test('pool: shortList 类别配额保证 ETF 进入候选与 topList（m00390）', async () => {
  const rows = [];
  const infoMap3 = {};
  const navMap3 = {};
  const addOtc = (code, name, type, y1, seed) => {
    rows.push({
      code, name, type, date: '2026-10-30', nav: 1, accNav: 1, buyable: true,
      returns: { d1: 0, w1: 0.01, m1: 0.02, m3: 0.05, m6: 0.1, y1, y2: y1 * 0.8, y3: y1 * 0.6 },
      fee: 0.0015, sourceRate: 0.0015,
    });
    infoMap3[code] = baseInfo(code, { name, type });
    navMap3[code] = makePoints(300, { start: 1.2, drift: 0.0015, seed });
  };
  // 权益类数量与收益都占绝对优势，指数/债券/ETF 各 5 只
  for (let i = 0; i < 60; i += 1) addOtc(String(300 + i).padStart(6, '0'), `权益${i}`, '混合型-偏股', 0.6 - i * 0.005, 300 + i);
  for (let i = 0; i < 5; i += 1) addOtc(String(400 + i).padStart(6, '0'), `指数${i}`, '指数型-股票', 0.05, 400 + i);
  for (let i = 0; i < 5; i += 1) addOtc(String(500 + i).padStart(6, '0'), `债券${i}`, '债券型', 0.02, 500 + i);
  const etfRows3 = [];
  const etfHistory3 = {};
  for (let i = 0; i < 5; i += 1) {
    const code = String(900 + i).padStart(6, '0');
    const secid = `1.${code}`;
    etfRows3.push({ code, name: `ETF${i}`, secid, price: 2, pct: 0.01, amount: 8e8 - i * 1e7 });
    etfHistory3[secid] = toEtfHistory(makePoints(300, { start: 2.0, drift: 0.0008, vol: 0.012, seed: 900 + i }));
  }

  const snapshot = await buildPool(structuredClone(DEFAULT_CONFIG), {
    rankSnapshot: { asOf: '2026-10-30', rows },
    fundInfoMap: infoMap3,
    navMap: navMap3,
    macro: macroFixture,
    tradeDate: '2026-10-30',
    fetchEtfList: async () => ({ rows: etfRows3 }),
    fetchEtfHistory: async (secid) => etfHistory3[secid],
  });

  assert.equal(snapshot.stats.afterHardFilter, 70);
  assert.equal(snapshot.stats.longList, 75);
  assert.equal(snapshot.shortList.length, 40);
  const counts = {};
  for (const entry of snapshot.shortList) counts[entry.category] = (counts[entry.category] || 0) + 1;
  for (const cat of ['equity', 'index', 'bond', 'etf']) {
    assert.ok((counts[cat] || 0) >= 1, `shortList 应包含 ${cat}，实际 ${JSON.stringify(counts)}`);
  }
  assert.equal(counts.etf, 5, '5 只 ETF 都应在 shortList（配额 7 但只有 5 只）');
  assert.ok(counts.equity < 40, '权益类不应占满 shortList');
  assert.ok(snapshot.topList.some((r) => r.category === 'etf'), 'topList 应至少保留 1 只 ETF');
  assert.ok(snapshot.topList.length <= DEFAULT_CONFIG.pool.recommendCount);
});

// ---------------------------------------------------------------- exports

test('模块导出契约一致', () => {
  for (const name of ['computeIndicators', 'movingAverage', 'macd', 'rsi', 'maxDrawdown', 'annualizedVol', 'sharpe', 'returnsOver']) {
    assert.equal(typeof indicatorsModule[name], 'function', `indicators.${name}`);
  }
  for (const name of ['normalizeCrossSection', 'scoreFund', 'rankAndPick']) {
    assert.equal(typeof scoreModule[name], 'function', `score.${name}`);
  }
  for (const name of ['buildAdvice', 'actionFromScore']) {
    assert.equal(typeof strategyModule[name], 'function', `strategy.${name}`);
  }
  for (const name of ['buildDcaPlan', 'explainPlan', 'previewNextDate']) {
    assert.equal(typeof planModule[name], 'function', `plan.${name}`);
  }
  for (const name of ['buildPool', 'classifyCategory', 'yearsSince', 'buildPoolEntry']) {
    assert.equal(typeof poolModule[name], 'function', `pool.${name}`);
  }
  for (const mod of [indicatorsModule, scoreModule, strategyModule, planModule, poolModule]) {
    assert.ok(mod.default, '每个模块应有 default 导出');
  }
  assert.deepEqual(SCORE_PARTS, PART_KEYS);
  assert.deepEqual(CATEGORIES, ['equity', 'index', 'bond', 'etf']);
});
