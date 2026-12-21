#!/usr/bin/env node
/**
 * dsh-hajijin 样本内回测：用 asOf 当日及以前的数据选基，再按未来净值算收益。
 *
 * 用法：
 *   node dsh-hajijin/tools/backtest.mjs --asof 2025-01-31 --hold 30
 *   node dsh-hajijin/tools/backtest.mjs --asof 2025-01-31 --hold 30 --json out.json
 *
 * 做法（与线上选基保持同一套逻辑）：
 *   1. 取 pool/latest.json 的 longList 作候选池（注意：这是今天的池子，存在幸存者偏差）
 *   2. 每只基金取历史净值（含分红再投 adjNav），截断到 asOf
 *   3. 用截断后的序列重算 indicators / 区间收益
 *   4. normalizeCrossSection(4 因子) -> scoreFund -> rankAndPick，macro 置中性（对所有基金同分，不影响排序）
 *   5. 以 asOf 之后第一个交易日买入，等权持有 hold 个交易日；同时给 2~7 月逐月收益
 *
 * 纯 Node >= 18，零第三方依赖。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { fetchNav } from '../lib/sources/nav.mjs';
import { computeIndicators } from '../lib/indicators.mjs';
import { normalizeCrossSection, scoreFund, rankAndPick } from '../lib/score.mjs';
import { loadConfig } from '../lib/config.mjs';

const DATA_DIR = process.env.HAJIJIN_DATA_DIR || path.join(os.homedir(), '.dsh', 'hajijin');
const POOL_FILE = path.join(DATA_DIR, 'pool', 'latest.json');
const BENCH_CODE = '460300';
const GATE_KEYS = ['momentum', 'trend', 'riskAdjusted', 'drawdown'];

// ---------------------------------------------------------------- args

function arg(name, def = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  return def;
}

const ASOF = arg('asof', '2025-01-31');
const HOLD = Number(arg('hold', '30'));
const UNTIL = arg('until', null);
const JSON_OUT = arg('json', null);
const ONLY = (arg('codes', '') || '').split(',').filter(Boolean);
const config = loadConfig();

// ---------------------------------------------------------------- helpers

const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(2)}%`);
const num = (x, d = 1) => (x == null ? '—' : Number(x).toFixed(d));

function tradingDaysBack(points, n) {
  // 用 adjNav 序列算 n 个交易日前到今天（截断后最后一天）的收益
  if (points.length <= n) return null;
  const a = points[points.length - 1 - n].adjNav;
  const b = points[points.length - 1].adjNav;
  if (!a || !b) return null;
  return b / a - 1;
}

function returnsAsOf(points) {
  return {
    w1: tradingDaysBack(points, 5),
    m1: tradingDaysBack(points, 21),
    m3: tradingDaysBack(points, 63),
    m6: tradingDaysBack(points, 126),
    y1: tradingDaysBack(points, 250),
    y2: tradingDaysBack(points, 500),
    y3: tradingDaysBack(points, 750),
  };
}

function adjAt(map, date) {
  const p = map.get(date);
  return p ? p.adjNav : null;
}

function ratio(map, from, to) {
  const a = adjAt(map, from);
  const b = adjAt(map, to);
  if (!a || !b) return null;
  return b / a - 1;
}

function lastDateOnOrBefore(cal, date) {
  let best = null;
  for (const d of cal) {
    if (d <= date) best = d;
    else break;
  }
  return best;
}

function monthEndDates(cal, fromDate, toDate) {
  // 每个月最后一个交易日
  const out = [];
  let cur = null;
  for (const d of cal) {
    if (d <= fromDate || d > toDate) continue;
    const m = d.slice(0, 7);
    if (cur === m) out[out.length - 1] = d;
    else {
      cur = m;
      out.push(d);
    }
  }
  return out;
}

// ---------------------------------------------------------------- main

async function main() {
  const pool = JSON.parse(fs.readFileSync(POOL_FILE, 'utf8'));
  let universe = Array.isArray(pool.longList) && pool.longList.length ? pool.longList : pool.shortList;
  if (ONLY.length) universe = universe.filter((e) => ONLY.includes(e.code));

  const bench = await fetchNav(BENCH_CODE);
  const benchMap = new Map(bench.points.map((p) => [p.date, p]));
  const cal = bench.points.map((p) => p.date);

  const d0 = cal.find((d) => d > ASOF);
  if (!d0) throw new Error(`asOf ${ASOF} 之后没有交易日`);
  const idx0 = cal.indexOf(d0);
  const dHold = cal[Math.min(idx0 + HOLD, cal.length - 1)];
  const dEnd = UNTIL ? (cal.find((d) => d > UNTIL) ? cal[cal.indexOf(cal.filter((x) => x <= UNTIL).pop())] : cal.at(-1)) : dHold;

  const rows = [];
  let skipped = 0;
  for (const [i, e] of universe.entries()) {
    let nav;
    try {
      nav = await fetchNav(e.code);
    } catch (err) {
      skipped += 1;
      process.stderr.write(`[SKIP] ${e.code} ${e.name}: ${err.message}\n`);
      continue;
    }
    const pts = nav.points.filter((p) => p.date <= ASOF);
    const last = pts.at(-1);
    if (!last || pts.length < 130) {
      skipped += 1;
      continue;
    }
    // 距 asOf 太久没净值（停牌/清盘）就跳过
    const gapDays = (Date.parse(ASOF) - Date.parse(last.date)) / 86400000;
    if (gapDays > 10) {
      skipped += 1;
      continue;
    }
    const indicators = computeIndicators(pts);
    rows.push({
      ...e,
      navDate: last.date,
      nav: last.nav,
      accNav: last.accNav,
      asOfReturn: last.equityReturn,
      indicators,
      returns: returnsAsOf(pts),
      map: new Map(pts.map((p) => [p.date, p])),
      fullMap: new Map(nav.points.map((p) => [p.date, p])),
    });
    if ((i + 1) % 25 === 0) process.stderr.write(`  ...${i + 1}/${universe.length}\n`);
  }

  // 评分：与线上同一条流水线
  const scoreCfg = {
    ...config,
    macro: { state: 'neutral', indicators: {} },
    pool: { ...config.pool, recommendCount: config.pool?.recommendCount ?? 10 },
  };
  const normalized = normalizeCrossSection(rows, GATE_KEYS, { horizon: config.horizon });
  const scored = normalized.map((r) => ({ ...r, score: scoreFund(r, scoreCfg) }));
  const picks = rankAndPick(scored, scoreCfg);

  // 收益：等权买入，持有 HOLD 个交易日
  const buyFeeOf = (e) => (e.fees?.sourceRate ?? 0) * (config.paper?.buyFeeDiscount ?? 0.1);
  const sellFeeOf = (e) => (e.fees?.redeemLt1y ?? config.paper?.redeemFee?.lt1y ?? 0.00005);

  const detail = picks.map((p) => {
    const r = ratio(p.fullMap, d0, dHold);
    const gross = ratio(p.fullMap, d0, dEnd);
    const fee = buyFeeOf(p) + sellFeeOf(p);
    return {
      code: p.code,
      name: p.name,
      category: p.category,
      score: p.score.total,
      parts: p.score.parts,
      retHold: r,
      retEnd: gross,
      netEnd: gross == null ? null : gross - fee,
    };
  });

  const avg = (arr) => {
    const v = arr.filter((x) => x != null);
    return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
  };
  const portHold = avg(detail.map((d) => (d.retHold == null ? null : d.retHold - buyFeeOf(d) - sellFeeOf(d))));
  const portEnd = avg(detail.map((d) => d.netEnd));

  // 等权全池（189）作对照
  const allEnd = avg(rows.map((r) => {
    const g = ratio(r.fullMap, d0, dEnd);
    return g == null ? null : g - buyFeeOf(r) - sellFeeOf(r);
  }));

  const benchEnd = ratio(benchMap, d0, dEnd);
  const benchHold = ratio(benchMap, d0, dHold);

  // 打分与未来收益的关系（全池）：秩相关 + 五分位
  const fwdRows = scored
    .map((r) => ({ code: r.code, name: r.name, score: r.score.total, fwd: ratio(r.fullMap, d0, dEnd) }))
    .filter((x) => x.fwd != null);
  const ranks = (arr) => {
    const idx = arr.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
    const out = new Array(arr.length);
    for (let i = 0; i < idx.length; ) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j += 1;
      const r = (i + j) / 2 + 1;
      for (let k = i; k <= j; k += 1) out[idx[k][1]] = r;
      i = j + 1;
    }
    return out;
  };
  let rho = null;
  if (fwdRows.length > 10) {
    const rx = ranks(fwdRows.map((x) => x.score));
    const ry = ranks(fwdRows.map((x) => x.fwd));
    const mx = rx.reduce((s, v) => s + v, 0) / rx.length;
    const my = ry.reduce((s, v) => s + v, 0) / ry.length;
    let cov = 0, vx = 0, vy = 0;
    for (let i = 0; i < rx.length; i += 1) {
      cov += (rx[i] - mx) * (ry[i] - my);
      vx += (rx[i] - mx) ** 2;
      vy += (ry[i] - my) ** 2;
    }
    rho = vx && vy ? cov / Math.sqrt(vx * vy) : null;
  }
  const byScore = fwdRows.slice().sort((a, b) => b.score - a.score);
  const nQ = Math.max(1, Math.floor(byScore.length / 5));
  const quintiles = [0, 1, 2, 3, 4].map((q) => {
    const seg = byScore.slice(q * nQ, q === 4 ? byScore.length : (q + 1) * nQ);
    return { q: q + 1, n: seg.length, avg: seg.length ? seg.reduce((s, x) => s + x.fwd, 0) / seg.length : null };
  });

  const months = monthEndDates(cal, d0, UNTIL || dEnd).map((d) => {
    const prev = cal[cal.indexOf(d) - 1] || d0;
    return {
      date: d,
      month: d.slice(0, 7),
      port: avg(picks.map((p) => ratio(p.fullMap, prev, d))),
      bench: ratio(benchMap, prev, d),
      cumPort: avg(picks.map((p) => ratio(p.fullMap, d0, d))),
      cumBench: ratio(benchMap, d0, d),
    };
  });

  // ---------------------------------------------------------------- print
  const out = [];
  out.push(`# 回测 asOf=${ASOF}  买入日=${d0}  持有=${HOLD} 个交易日(→${dHold})  统计到=${dEnd}`);
  out.push(`候选池 ${universe.length} 只，有效 ${rows.length} 只，跳过 ${skipped} 只；基准 ${BENCH_CODE} 沪深300`);
  out.push('');
  out.push('## 选中组合（按线上权重：动量35 趋势20 风险18 回撤10 质量9 宏观8）');
  out.push('| # | 代码 | 名称 | 类别 | 总分 | 动量 | 趋势 | 风险 | 回撤 | 持有期收益 | 到期末收益 |');
  out.push('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [i, d] of detail.entries()) {
    out.push(
      `| ${i + 1} | ${d.code} | ${d.name} | ${d.category} | ${num(d.score)} | ${num(d.parts.momentum)} | ${num(d.parts.trend)} | ${num(d.parts.riskAdjusted)} | ${num(d.parts.drawdown)} | ${pct(d.retHold)} | ${pct(d.netEnd)} |`,
    );
  }
  out.push('');
  out.push('## 收益对比');
  out.push(`- 组合（${picks.length} 只等权，扣申赎费）持有 ${HOLD} 交易日：**${pct(portHold)}**`);
  out.push(`- 同一组持有到 ${dEnd}：**${pct(portEnd)}**`);
  out.push(`- 全池 ${rows.length} 只等权（扣费）到 ${dEnd}：${pct(allEnd)}`);
  out.push(`- 基准沪深300 同期：${pct(benchEnd)}（${HOLD} 日口径 ${pct(benchHold)}）`);
  out.push('');
  out.push('## 打分有没有预测力（全池）');
  out.push(`- 打分 vs ${dEnd} 收益的秩相关 ρ = ${rho == null ? '—' : rho.toFixed(3)}（|ρ|<0.2 基本等于没有）`);
  out.push('| 分数五分位 | 只数 | 平均收益 |');
  out.push('|---|---|---|');
  for (const q of quintiles) out.push(`| Q${q.q}${q.q === 1 ? '（最高分）' : q.q === 5 ? '（最低分）' : ''} | ${q.n} | ${pct(q.avg)} |`);
  out.push('');
  out.push('## 逐月（2–7 月，组合 vs 基准）');
  out.push('| 月份 | 组合当月 | 基准当月 | 组合累计 | 基准累计 |');
  out.push('|---|---|---|---|---|');
  for (const m of months) {
    out.push(`| ${m.month} | ${pct(m.port)} | ${pct(m.bench)} | ${pct(m.cumPort)} | ${pct(m.cumBench)} |`);
  }
  const text = out.join('\n');
  console.log(text);

  if (JSON_OUT) {
    const dump = {
      asOf: ASOF, buyDate: d0, holdEnd: dHold, endDate: dEnd, hold: HOLD,
      stats: { universe: universe.length, valid: rows.length, skipped },
      picks: detail,
      portfolio: { hold: portHold, end: portEnd, allPoolEnd: allEnd, benchEnd, benchHold },
      months,
      predictive: { rho, quintiles, funds: fwdRows },
    };
    fs.writeFileSync(JSON_OUT, JSON.stringify(dump, null, 2));
    console.error(`JSON -> ${JSON_OUT}`);
  }
}

main().catch((err) => {
  console.error('ERR', err && err.stack ? err.stack : err);
  process.exit(1);
});
