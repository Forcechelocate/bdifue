#!/usr/bin/env node
/**
 * 无偏回测：用 tools/scan-universe.mjs 扫出来的全市场快照，按线上流水线每年 6/30 选基，
 * 持有到当年 12/31，评估「选品是否合理」。
 *
 * 用法：node tools/backtest-full.mjs [--scan /tmp/hajijin-scan.jsonl] [--json out.json]
 */
import fs from 'node:fs';

import { normalizeCrossSection, scoreFund, rankAndPick } from '../lib/score.mjs';
import { loadConfig } from '../lib/config.mjs';
import { fetchNav } from '../lib/sources/nav.mjs';

const SCAN = process.argv.includes('--scan') ? process.argv[process.argv.indexOf('--scan') + 1] : '/tmp/hajijin-scan.jsonl';
const JSON_OUT = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null;
const cfg = loadConfig();

const YEARS = [2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025];
const QUOTA = { equity: 20, index: 8, bond: 5 };
const GATE = 0.525;

const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(2)}%`);

/** 快照数组 → scoreFund 能吃的 entry */
function toEntry(rec, snap) {
  const [
    r20, r40, r60, r120, r250,
    ma20, ma60, ma20Slope, ma60Slope, aboveMa20, aboveMa60,
    dif, dea, hist, macdState,
    rsi14,
    ddCur, ddMax60, ddDays,
    vol, dvol, sharpe, calmar, mdd3,
    bars, fwdH2,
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
  };
}

function gateOk(e) {
  const dd = e.indicators.drawdown.max60;
  const mdd = e.indicators.risk.maxDrawdownY3;
  const nearExceeds = dd != null && dd > GATE;
  if (!nearExceeds) return true;
  return !(mdd != null && mdd > GATE * 2.5);
}

function mean(arr) {
  const v = arr.filter((x) => x != null && Number.isFinite(x));
  return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
}
function quantile(arr, q) {
  const v = arr.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const pos = (v.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}
/** 百分位（0~100，越高越好） */
function pctile(arr, x) {
  const v = arr.filter((y) => y != null && Number.isFinite(y));
  if (!v.length || x == null) return null;
  const less = v.filter((y) => y < x).length;
  return (100 * less) / Math.max(1, v.length - 1);
}

function dedupeAc(entries) {
  // 同一只基金的 A/C 份额：名称去掉结尾 A/C/E 后相同，保留分数最高的一只
  const seen = new Map();
  for (const e of entries) {
    const key = `${String(e.name).replace(/[ACE]$/, '')}`;
    const prev = seen.get(key);
    if (!prev || (e.score?.total ?? 0) > (prev.score?.total ?? 0)) seen.set(key, e);
  }
  return [...seen.values()];
}

async function main() {
  const recs = fs
    .readFileSync(SCAN, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  console.error(`载入 ${recs.length} 只基金`);

  const bench = await fetchNav('460300');
  const benchMap = new Map(bench.points.map((p) => [p.date, p.adjNav]));

  const rows = [];
  const detailByYear = {};
  const pooled = [];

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
    if (universe.length < 50) {
      console.error(`${year} 样本不足 ${universe.length}`);
      continue;
    }
    // longList：近 1 年收益前 200
    const longList = universe.slice().sort((a, b) => (b.returns.y1 ?? -Infinity) - (a.returns.y1 ?? -Infinity)).slice(0, 200);
    // shortList：类别配额 + 类内近 1 年收益
    const byCat = new Map();
    for (const e of longList) {
      if (!byCat.has(e.category)) byCat.set(e.category, []);
      byCat.get(e.category).push(e);
    }
    const picked = [];
    const pickedCodes = new Set();
    for (const cat of Object.keys(QUOTA)) {
      const bucket = (byCat.get(cat) || []).slice().sort((a, b) => (b.returns.y1 ?? -Infinity) - (a.returns.y1 ?? -Infinity));
      for (const e of bucket.slice(0, QUOTA[cat])) {
        picked.push(e);
        pickedCodes.add(e.code);
      }
    }
    for (const e of longList.slice().sort((a, b) => (b.returns.y1 ?? -Infinity) - (a.returns.y1 ?? -Infinity))) {
      if (picked.length >= 40) break;
      if (pickedCodes.has(e.code)) continue;
      picked.push(e);
      pickedCodes.add(e.code);
    }
    const shortList = picked.slice(0, 40);

    const scoreCfg = { ...cfg, macro: { state: 'neutral', indicators: {} } };
    const normalized = normalizeCrossSection(shortList, ['momentum', 'trend', 'riskAdjusted', 'drawdown'], {
      horizon: cfg.horizon,
    });
    const scored = normalized.map((e) => ({ ...e, score: scoreFund(e, scoreCfg) }));
    const picks = rankAndPick(scored, scoreCfg);

    // 池化诊断：longList 200 只全部打分，按年内分数排名分五档
    const longScored = normalizeCrossSection(longList, ['momentum', 'trend', 'riskAdjusted', 'drawdown'], {
      horizon: cfg.horizon,
    }).map((e) => ({ ...e, total: scoreFund(e, scoreCfg).total }));
    const ordered = longScored.slice().sort((a, b) => b.total - a.total);
    const scoreTop10 = ordered.slice(0, 10);
    const yearMean = mean(ordered.map((e) => e.__fwd));
    ordered.forEach((e, idx) => {
      pooled.push({
        year,
        score: e.total,
        fwd: e.__fwd,
        ex: e.__fwd - yearMean,
        q: Math.min(4, Math.floor((idx * 5) / ordered.length)),
      });
    });

    // 去重版：A/C 合并后再取 10 只（从 shortList 里按分数重新补足）
    const scoreShort10 = scored.slice().sort((a, b) => b.score.total - a.score.total).slice(0, 10);
    const dedupPool = dedupeAc(scored);
    const dedupPicks = rankAndPick(dedupPool, scoreCfg);

    const naive10 = longList.slice(0, 10);
    const uniFwd = universe.map((e) => e.__fwd);
    const pickFwds = picks.map((p) => p.__fwd);
    const dedupFwds = dedupPicks.map((p) => p.__fwd);

    // 基准：cut 后第一个交易日 → 当年 12/31
    const cal = bench.points.map((p) => p.date);
    const d0 = cal.find((d) => d > cut);
    const endD = `${year}-12-31`;
    const dEnd = [...cal].reverse().find((d) => d <= endD && d > cut);
    const benchRet = d0 && dEnd ? benchMap.get(dEnd) / benchMap.get(d0) - 1 : null;

    const row = {
      year,
      universe: universe.length,
      longList: longList.length,
      shortList: shortList.length,
      strategy: mean(pickFwds),
      strategyDedup: mean(dedupFwds),
      naive: mean(naive10.map((e) => e.__fwd)),
      scoreTop10: mean(scoreTop10.map((e) => e.__fwd)),
      scoreShort10: mean(scoreShort10.map((e) => e.__fwd)),
      scoreTop10Codes: scoreTop10.map((e) => `${e.code} ${e.name}`),
      short40: mean(shortList.map((e) => e.__fwd)),
      universeEq: mean(uniFwd),
      uniMedian: quantile(uniFwd, 0.5),
      uniQ1: quantile(uniFwd, 0.25),
      uniQ3: quantile(uniFwd, 0.75),
      bench: benchRet,
      pickPctiles: pickFwds.map((x) => pctile(uniFwd, x)),
      topQuartileHit: pickFwds.filter((x) => pctile(uniFwd, x) >= 75).length / Math.max(1, pickFwds.length),
      picks: picks.map((p) => ({
        code: p.code,
        name: p.name,
        category: p.category,
        score: p.score.total,
        fwd: p.__fwd,
        pctile: pctile(uniFwd, p.__fwd),
      })),
      dedupPicks: dedupPicks.map((p) => ({ code: p.code, name: p.name, score: p.score.total, fwd: p.__fwd })),
    };
    rows.push(row);
    detailByYear[year] = row;
  }

  // ---------------------------------------------------------------- 打印
  console.log('## 每年 6/30 选基 → 持有到 12/31（无偏全市场池）\n');
  console.log('| 年份 | 有效池 | 策略 | 去A/C重 | 纯动量top10 | 短名单打分top10 | 长名单打分top10 | 全市场等权 | 沪深300 | 超额vs市场 | 选品平均分位 | 前25%命中 |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of rows) {
    const avgPct = mean(r.pickPctiles);
    console.log(
      `| ${r.year} | ${r.universe} | ${pct(r.strategy)} | ${pct(r.strategyDedup)} | ${pct(r.naive)} | ${pct(r.scoreShort10)} | ${pct(r.scoreTop10)} | ${pct(r.universeEq)} | ${pct(r.bench)} | ${pct(r.strategy - r.universeEq)} | ${avgPct == null ? '—' : avgPct.toFixed(0)} | ${(r.topQuartileHit * 100).toFixed(0)}% |`,
    );
  }
  const exScore = rows.map((r) => r.scoreTop10 - r.universeEq);
  const exNaive = rows.map((r) => r.naive - r.universeEq);
  console.log(`- 纯打分top10 超额（vs 全市场等权）：均值 ${pct(mean(exScore))}，中位 ${pct(quantile(exScore, 0.5))}，胜率 ${exScore.filter((x) => x > 0).length}/${exScore.length}`);
  console.log(`- 纯动量top10 超额（vs 全市场等权）：均值 ${pct(mean(exNaive))}，胜率 ${exNaive.filter((x) => x > 0).length}/${exNaive.length}`);
  const exShort = rows.map((r) => r.scoreShort10 - r.universeEq);
  console.log(`- 短名单(40)打分top10 超额：均值 ${pct(mean(exShort))}，胜率 ${exShort.filter((x) => x > 0).length}/${exShort.length}`);
  const ex = rows.map((r) => r.strategy - r.universeEq);
  const exB = rows.map((r) => r.strategy - r.bench);
  const avgPctAll = mean(rows.flatMap((r) => r.pickPctiles));
  const hitAll = mean(rows.map((r) => r.topQuartileHit));
  console.log('');
  console.log(`- 超额（vs 全市场等权）：均值 ${pct(mean(ex))}，中位 ${pct(quantile(ex, 0.5))}，胜率 ${ex.filter((x) => x > 0).length}/${ex.length}`);
  console.log(`- 超额（vs 沪深300）：均值 ${pct(mean(exB))}，胜率 ${exB.filter((x) => x > 0).length}/${exB.length}`);
  console.log(`- 选品落在全市场前 25% 的比例：${(hitAll * 100).toFixed(0)}%（随机选 10 只的期望是 25%）`);
  console.log(`- 选品平均分位：${avgPctAll == null ? '—' : avgPctAll.toFixed(0)}（随机 = 50）`);

  // 池化五档 + 年内秩相关
  const qs = [0, 1, 2, 3, 4].map((q) => pooled.filter((p) => p.q === q));
  console.log('');
  console.log('## 池化诊断：longList(200/年) 打分 vs 下半年收益\n');
  console.log('| 档位 | 样本 | 平均分 | 平均收益 | vs 当年池均值 |');
  console.log('|---|---|---|---|---|');
  for (let q = 0; q < 5; q += 1) {
    const g = qs[q];
    console.log(`| Q${q + 1}${q === 0 ? '（分数最高）' : q === 4 ? '（分数最低）' : ''} | ${g.length} | ${mean(g.map((x) => x.score)).toFixed(1)} | ${pct(mean(g.map((x) => x.fwd)))} | ${pct(mean(g.map((x) => x.ex)))} |`);
  }
  const byYear = new Map();
  for (const p of pooled) {
    if (!byYear.has(p.year)) byYear.set(p.year, []);
    byYear.get(p.year).push(p);
  }
  const rhos = [];
  for (const [year, arr] of [...byYear.entries()].sort()) {
    const sorted = arr.slice().sort((a, b) => b.score - a.score);
    const n = sorted.length;
    let d2 = 0;
    sorted.forEach((x, i) => {
      const retRank = arr.slice().sort((a, b) => b.fwd - a.fwd).indexOf(x);
      d2 += (i - retRank) ** 2;
    });
    const rho = 1 - (6 * d2) / (n * (n * n - 1));
    rhos.push(rho);
    console.log(`  - ${year} ρ(分数, 下半年收益) = ${rho.toFixed(2)}（n=${n}）`);
  }
  console.log(`  - 11 年平均 ρ = ${mean(rhos).toFixed(2)}，正号年份 ${rhos.filter((r) => r > 0).length}/11`);

  console.log('\n## 各年选中的 10 只\n');
  for (const r of rows) {
    console.log(`**${r.year}**（策略 ${pct(r.strategy)} vs 市场 ${pct(r.universeEq)}）`);
    for (const p of r.picks) {
      console.log(`  - ${p.code} ${p.name} [${p.category}] 分 ${p.score.toFixed(1)} → ${pct(p.fwd)}（分位 ${p.pctile == null ? '—' : p.pctile.toFixed(0)}）`);
    }
    console.log('');
  }

  if (JSON_OUT) {
    fs.writeFileSync(JSON_OUT, JSON.stringify({ rows, detailByYear }, null, 2));
    console.error(`JSON -> ${JSON_OUT}`);
  }
}

main().catch((e) => {
  console.error('ERR', e);
  process.exit(1);
});
