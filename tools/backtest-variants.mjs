#!/usr/bin/env node
/**
 * 选品规则对照实验：同一份 as-of 快照，换不同的“筛选 + 排序”组合，看 2015–2025 谁有超额。
 *
 * 用法：node tools/backtest-variants.mjs --scan /tmp/hajijin-scan.jsonl [--json out.json]
 *
 * 口径与 backtest-full.mjs 一致：每年 6/30 截断，持到当年 12/31，等权、税前费前。
 */
import fs from 'node:fs';

import { normalizeCrossSection, scoreFund, rankAndPick } from '../lib/score.mjs';
import { loadConfig } from '../lib/config.mjs';

const SCAN = process.argv.includes('--scan')
  ? process.argv[process.argv.indexOf('--scan') + 1]
  : '/tmp/hajijin-scan.jsonl';
const JSON_OUT = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null;

const cfg = loadConfig();
const YEARS = [2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025];
const GATE = 0.525;
const QUOTA = { equity: 20, index: 8, bond: 5 };
const GATE_KEYS = ['momentum', 'trend', 'riskAdjusted', 'drawdown'];

// 降动量权重的对照组
const ALT_WEIGHTS = { momentum: 20, trend: 20, riskAdjusted: 20, drawdown: 15, quality: 15, macro: 10 };

const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(2)}%`);

function mean(arr) {
  const v = arr.filter((x) => x != null && Number.isFinite(x));
  return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
}
function sd(arr) {
  const v = arr.filter((x) => x != null && Number.isFinite(x));
  if (v.length < 2) return null;
  const m = mean(v);
  return Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / (v.length - 1));
}
function quantile(arr, q) {
  const v = arr.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const pos = (v.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

function toEntry(rec, snap) {
  const [
    r20, r40, r60, r120, r250,
    ma20, ma60, ma20Slope, ma60Slope, aboveMa20, aboveMa60,
    dif, dea, hist, macdState,
    rsi14,
    ddCur, ddMax60, ddDays,
    vol, dvol, sharpe, calmar, mdd3,
    bars, fwdH2, fwd126,
  ] = snap;
  return {
    code: rec.code,
    name: rec.name,
    category: rec.category,
    establishDate: rec.start,
    navDate: null,
    scaleYi: null,
    buyable: true,
    fees: {},
    returns: { w1: null, m1: r20, m3: r60, m6: r120, y1: r250, y2: null, y3: null },
    indicators: {
      returns: { r20, r40, r60, r120, r250 },
      ma: { ma20, ma60, ma20Slope, ma60Slope, aboveMa20: !!aboveMa20, aboveMa60: !!aboveMa60 },
      macd: { dif, dea, hist, state: macdState },
      rsi14,
      drawdown: { max60: ddMax60, current60: ddCur, daysSinceHigh: ddDays },
      risk: { vol, downsideVol: dvol, sharpe, calmar, maxDrawdownY3: mdd3 },
      bars,
    },
    __fwd: fwdH2,
    __fwd126: fwd126,
  };
}

function gateOk(e) {
  const dd = e.indicators.drawdown.max60;
  const mdd = e.indicators.risk.maxDrawdownY3;
  if (dd == null || dd <= GATE) return true;
  return !(mdd != null && mdd > GATE * 2.5);
}

/** 同名份额族：去掉结尾的 A/B/C/D/E/I/O 以及 “A/B” 这类组合 */
function familyKey(name) {
  return String(name)
    .replace(/\s+/g, '')
    .replace(/[A-Z](\/[A-Z])?$/, '');
}

function scoreAll(list, weights) {
  const c = { ...cfg, macro: { state: 'neutral', indicators: {} } };
  if (weights) c.weights = weights;
  return normalizeCrossSection(list, GATE_KEYS, { horizon: cfg.horizon }).map((e) => ({
    ...e,
    score: scoreFund(e, c),
  }));
}

function topByScore(list, n = 10) {
  return list.slice().sort((a, b) => b.score.total - a.score.total).slice(0, n);
}

function familyCap(list, cap = 2, n = 10) {
  const seen = new Map();
  const out = [];
  for (const e of list.slice().sort((a, b) => b.score.total - a.score.total)) {
    if (out.length >= n) break;
    const k = familyKey(e.name);
    const c = seen.get(k) || 0;
    if (c >= cap) continue;
    seen.set(k, c + 1);
    out.push(e);
  }
  return out;
}

/** 各实验分支：入参是当年算好的几份打分表，返回 10 只 */
const VARIANTS = [
  {
    id: 'V0',
    label: '现状：40短名单+配额+rankAndPick',
    run: ({ shortScored }) => rankAndPick(shortScored, { ...cfg, macro: { state: 'neutral', indicators: {} } }),
  },
  {
    id: 'V1',
    label: '长名单200 直接打分 top10',
    run: ({ longScored }) => topByScore(longScored),
  },
  {
    id: 'V2',
    label: '全池 直接打分 top10',
    run: ({ uniScored }) => topByScore(uniScored),
  },
  {
    id: 'V3',
    label: '长名单200 + A/C去重 top10',
    run: ({ longScored }) => topByScore(dedupe(longScored)),
  },
  {
    id: 'V4',
    label: '长名单200 + 去重 + 同族≤2',
    run: ({ longScored }) => familyCap(dedupe(longScored), 2, 10),
  },
  {
    id: 'V5',
    label: '长名单200 + 降动量权重(20/20/20/15/15/10)',
    run: ({ longScoredAlt }) => topByScore(longScoredAlt),
  },
  {
    id: 'V6',
    label: '长名单200 + 剔除近3月前10%（反追高）',
    run: ({ longScored }) => {
      const r60s = longScored.map((e) => e.indicators.returns.r60).filter((x) => Number.isFinite(x));
      const cut = quantile(r60s, 0.9);
      return topByScore(longScored.filter((e) => !(e.indicators.returns.r60 > cut)));
    },
  },
  {
    id: 'V7',
    label: '长名单200 + 只做权益/指数',
    run: ({ longScored }) => topByScore(longScored.filter((e) => e.category !== 'bond')),
  },
  {
    id: 'V8',
    label: '全池 + 去重 + 去债券 top10',
    run: ({ uniScored }) =>
      topByScore(dedupe(uniScored.filter((e) => e.category !== 'bond'))),
  },
  {
    id: 'V10',
    label: '全池 + 反追高 + 去重 top10',
    run: ({ uniScored }) => {
      const r60s = uniScored.map((e) => e.indicators.returns.r60).filter((x) => Number.isFinite(x));
      const cut = quantile(r60s, 0.9);
      return topByScore(dedupe(uniScored.filter((e) => !(e.indicators.returns.r60 > cut))));
    },
  },
  {
    id: 'V11',
    label: '全池 + 反追高（不先去重）top10',
    run: ({ uniScored }) => {
      const r60s = uniScored.map((e) => e.indicators.returns.r60).filter((x) => Number.isFinite(x));
      const cut = quantile(r60s, 0.9);
      return topByScore(uniScored.filter((e) => !(e.indicators.returns.r60 > cut)));
    },
  },
  {
    id: 'V12',
    label: '全池 + 反追高 + 去重 + 同主题≤2（名称4字片段）',
    run: ({ uniScored }) => {
      const r60s = uniScored.map((e) => e.indicators.returns.r60).filter((x) => Number.isFinite(x));
      const cut = quantile(r60s, 0.9);
      const pool = dedupe(uniScored.filter((e) => !(e.indicators.returns.r60 > cut)));
      return themeCap(pool, 2, 10);
    },
  },
  {
    id: 'V9',
    label: '对照组：近1年收益中位数以上 + 低波动10',
    run: ({ universe }) => {
      const y1 = universe.map((e) => e.returns.y1).filter((x) => Number.isFinite(x));
      const med = quantile(y1, 0.5);
      return universe
        .filter((e) => e.returns.y1 != null && e.returns.y1 >= med)
        .sort((a, b) => (a.indicators.risk.vol ?? 1) - (b.indicators.risk.vol ?? 1))
        .slice(0, 10);
    },
  },
];

/** 名称里出现过的 4 字片段算同一主题；同一主题最多 cap 只 */
function grams4(name) {
  const t = String(name).replace(/[\s()（）\-]/g, '');
  const out = new Set();
  for (let i = 0; i + 4 <= t.length; i += 1) out.add(t.slice(i, i + 4));
  return out;
}
function themeCap(list, cap = 2, n = 10) {
  const counts = new Map();
  const out = [];
  for (const e of list.slice().sort((a, b) => b.score.total - a.score.total)) {
    if (out.length >= n) break;
    const g = [...grams4(e.name)];
    if (g.some((k) => (counts.get(k) || 0) >= cap)) continue;
    for (const k of g) counts.set(k, (counts.get(k) || 0) + 1);
    out.push(e);
  }
  return out;
}

function dedupe(entries) {
  const seen = new Map();
  for (const e of entries) {
    const k = familyKey(e.name);
    const prev = seen.get(k);
    if (!prev || (e.score?.total ?? 0) > (prev.score?.total ?? 0)) seen.set(k, e);
  }
  return [...seen.values()];
}

async function main() {
  const recs = fs
    .readFileSync(SCAN, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  console.error(`载入 ${recs.length} 只基金，${YEARS.length} 个截面`);

  const rows = [];
  const picksByYear = {};

  for (const year of YEARS) {
    const cut = `${year}-06-30`;
    const universe = [];
    for (const rec of recs) {
      const snap = rec.cuts?.[cut];
      if (!snap) continue;
      const e = toEntry(rec, snap);
      if (!gateOk(e)) continue;
      universe.push(e);
    }
    if (universe.length < 50) continue;

    const longList = universe
      .slice()
      .sort((a, b) => (b.returns.y1 ?? -Infinity) - (a.returns.y1 ?? -Infinity))
      .slice(0, 200);

    // 短名单：类别配额 + 类内近 1 年收益补满 40（与线上一致）
    const byCat = new Map();
    for (const e of longList) {
      if (!byCat.has(e.category)) byCat.set(e.category, []);
      byCat.get(e.category).push(e);
    }
    const shortList = [];
    const picked = new Set();
    for (const cat of Object.keys(QUOTA)) {
      const bucket = (byCat.get(cat) || [])
        .slice()
        .sort((a, b) => (b.returns.y1 ?? -Infinity) - (a.returns.y1 ?? -Infinity));
      for (const e of bucket.slice(0, QUOTA[cat])) {
        shortList.push(e);
        picked.add(e.code);
      }
    }
    const rest = longList
      .slice()
      .sort((a, b) => (b.returns.y1 ?? -Infinity) - (a.returns.y1 ?? -Infinity));
    for (const e of rest) {
      if (shortList.length >= 40) break;
      if (picked.has(e.code)) continue;
      shortList.push(e);
      picked.add(e.code);
    }

    const uniScored = scoreAll(universe);
    const longScored = scoreAll(longList);
    const longScoredAlt = scoreAll(longList, ALT_WEIGHTS);
    const shortScored = scoreAll(shortList);

    const ctx = { universe, longList, uniScored, longScored, longScoredAlt, shortScored };
    const uniEquiv = mean(universe.map((e) => e.__fwd));
    const row = { year, universe: universe.length, uniEquiv };
    picksByYear[year] = {};

    for (const v of VARIANTS) {
      const picks = v.run(ctx).filter((e) => e.__fwd != null);
      const ret = mean(picks.map((e) => e.__fwd));
      const ret126 = mean(picks.map((e) => e.__fwd126));
      const uni126 = mean(universe.map((e) => e.__fwd126));
      row[v.id] = { ret, ex: ret - uniEquiv, ret126, ex126: ret126 - uni126, codes: picks.map((e) => e.code) };
      if (!row.uni126) row.uni126 = uni126;
      picksByYear[year][v.id] = picks.map((e) => `${e.code} ${e.name}`);
    }
    rows.push(row);
  }

  // ---------------------------------------------------------------- 表：逐年收益
  const pad = (s, n) => String(s).padEnd(n);
  console.log('');
  console.log('## 逐年：策略收益 / 全市场等权');
  console.log('');
  console.log(`| 年份 | 池 | 等权 | ${VARIANTS.map((v) => v.id).join(' | ')} |`);
  console.log(`|---|---|---|${VARIANTS.map(() => '---').join('|')}|`);
  for (const r of rows) {
    console.log(
      `| ${r.year} | ${r.universe} | ${pct(r.uniEquiv)} | ${VARIANTS.map((v) => pct(r[v.id]?.ret)).join(' | ')} |`,
    );
  }

  // ---------------------------------------------------------------- 汇总
  console.log('');
  console.log('## 汇总（相对全市场等权，2015–2025，n=11）');
  console.log('');
  console.log('| 方案 | 说明 | 超额(到12/31) | 胜率 | t | 超额(126交易日) | 胜率 | t | 最差年 | 2015-19 | 2020-25 |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|');
  const summary = [];
  for (const v of VARIANTS) {
    const ex = rows.map((r) => r[v.id]?.ex).filter((x) => x != null && Number.isFinite(x));
    const m = mean(ex);
    const s = sd(ex);
    const t = s ? m / (s / Math.sqrt(ex.length)) : null;
    const early = mean(ex.slice(0, 5));
    const late = mean(ex.slice(5));
    const worst = Math.min(...ex);
    const ex126 = rows.map((r) => r[v.id]?.ex126).filter((x) => x != null && Number.isFinite(x));
    const m126 = mean(ex126);
    const s126 = sd(ex126);
    const t126 = s126 ? m126 / (s126 / Math.sqrt(ex126.length)) : null;
    summary.push({
      id: v.id, label: v.label, mean: m, median: quantile(ex, 0.5), win: ex.filter((x) => x > 0).length,
      n: ex.length, t, worst, early, late, mean126: m126, win126: ex126.filter((x) => x > 0).length, t126,
    });
    console.log(
      `| ${v.id} | ${v.label} | ${pct(m)} | ${ex.filter((x) => x > 0).length}/${ex.length} | ${t == null ? '—' : t.toFixed(2)} | ${pct(m126)} | ${ex126.filter((x) => x > 0).length}/${ex126.length} | ${t126 == null ? '—' : t126.toFixed(2)} | ${pct(worst)} | ${pct(early)} | ${pct(late)} |`,
    );
  }

  const best = summary.slice().sort((a, b) => b.mean - a.mean)[0];
  console.log('');
  console.log(`- 平均超额最高：${best.id}（${best.label}），${pct(best.mean)}，t=${best.t.toFixed(2)}`);

  // ---------------------------------------------------------------- 推荐方案的逐年持仓（近三年）
  const show = process.argv.includes('--show') ? process.argv[process.argv.indexOf('--show') + 1] : 'V4';
  console.log('');
  console.log(`## ${show} 最近三年选了谁`);
  for (const y of [2023, 2024, 2025]) {
    if (!picksByYear[y]) continue;
    console.log(`- ${y}：${picksByYear[y][show].join('；')}`);
  }

  if (JSON_OUT) {
    fs.writeFileSync(JSON_OUT, JSON.stringify({ rows, summary, picksByYear }, null, 2));
    console.error(`JSON -> ${JSON_OUT}`);
  }
}

main().catch((e) => {
  console.error('ERR', e);
  process.exit(1);
});
