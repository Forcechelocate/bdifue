#!/usr/bin/env node
// 一年持有期对照：按“近 1 个月涨幅”取前 10、买完不动，持 252 个交易日。
// 数据来自 tools/scan-1y.mjs 产出的快照（28 项，最后一项是 fwd252）。
//
// 用法：
//   node tools/backtest-1y.mjs --scan /tmp/hajijin-scan-1y.jsonl
//   node tools/backtest-1y.mjs --scan ... --json > /tmp/bt1y.json

import fs from 'node:fs';
import path from 'node:path';

const PLUGIN = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const { scoreFund, normalizeCrossSection, rankAndPick, familyKey } = await import(path.join(PLUGIN, 'lib/score.mjs'));
const { loadConfig } = await import(path.join(PLUGIN, 'lib/config.mjs'));
const { RISK_TIERS } = await import(path.join(PLUGIN, 'lib/constants.mjs'));
const CFG = await loadConfig();
const GATE = Number(RISK_TIERS?.[CFG?.risk?.tier]?.gateMaxDD) || 0.525;
const FEE = 0.002; // 单次往返

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const SCAN = String(arg('scan', '/tmp/hajijin-scan-1y.jsonl'));
const JSON_OUT = Boolean(arg('json', false));
const YEAR_FROM = Number(arg('from', 2015));
const YEAR_TO = Number(arg('to', 2025));
const YEARS = [];
for (let y = YEAR_FROM; y <= YEAR_TO; y += 1) YEARS.push(y);

function toEntry(code, name, category, a) {
  const g = (i) => (Number.isFinite(a[i]) ? a[i] : null);
  const returns = { r20: g(0), r40: g(1), r60: g(2), r120: g(3), r250: g(4) };
  return {
    code, name, category,
    returns: { m1: returns.r20, m3: returns.r60, m6: returns.r120, y1: returns.r250 },
    indicators: {
      asOf: null, bars: g(24), adjLast: null,
      returns,
      ma: { ma20: g(5), ma60: g(6), ma20Slope: g(7), ma60Slope: g(8), aboveMa20: g(9) === 1, aboveMa60: g(10) === 1 },
      macd: { dif: g(11), dea: g(12), hist: g(13), state: g(14) },
      rsi14: g(15),
      drawdown: { current60: g(16), max60: g(17), daysSinceHigh: g(18) },
      risk: { vol: g(19), downsideVol: g(20), sharpe: g(21), calmar: g(22), maxDrawdownY3: g(23) },
    },
    _fwdH2: g(25),
    _fwd126: g(26),
    _fwd252: g(27),
  };
}

const byYear = new Map(YEARS.map((y) => [y, []]));
for (const line of fs.readFileSync(SCAN, 'utf8').split('\n')) {
  if (!line) continue;
  let rec;
  try {
    rec = JSON.parse(line);
  } catch {
    continue;
  }
  if (!rec?.cuts) continue;
  for (const [date, arr] of Object.entries(rec.cuts)) {
    if (!Array.isArray(arr) || arr.length !== 28) continue;
    const year = Number(date.slice(0, 4));
    if (!byYear.has(year) || date.slice(5) !== '06-30') continue;
    byYear.get(year).push(toEntry(rec.code, rec.name || rec.code, rec.category || 'equity', arr));
  }
}

// 沪深 300 日线（复用到 /tmp/hs300.json 缓存）
function loadBench() {
  const cache = '/tmp/hs300.json';
  if (!fs.existsSync(cache)) return null;
  return new Map(JSON.parse(fs.readFileSync(cache, 'utf8')));
}
const bench = loadBench();
function bench1y(cut) {
  if (!bench) return null;
  const dates = [...bench.keys()].sort();
  let bi = -1;
  for (let i = 0; i < dates.length; i += 1) {
    if (dates[i] <= cut) bi = i;
    else break;
  }
  if (bi < 0) return null;
  const buy = bi + 1;
  const sell = buy + 252;
  if (sell >= dates.length) return null;
  return bench.get(dates[sell]) / bench.get(dates[buy]) - 1;
}

const gateOk = (e) => {
  const risk = e.indicators.risk;
  const dd = e.indicators.drawdown;
  if (risk.maxDrawdownY3 == null || dd.max60 == null) return false;
  if (risk.maxDrawdownY3 > GATE) return false;
  if (dd.max60 > GATE) return false;
  return (e.indicators.bars ?? 0) >= 120;
};

const mean = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
const sd = (v) => {
  if (v.length < 2) return null;
  const m = mean(v);
  return Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / (v.length - 1));
};

const rows = [];
for (const year of YEARS) {
  const all = byYear.get(year);
  if (!all || all.length < 30) continue;
  const gated = all.filter(gateOk);
  if (gated.length < 20) continue;

  const ranked = [...gated].sort((a, b) => (b.indicators.returns.r20 ?? -9) - (a.indicators.returns.r20 ?? -9));
  const topRaw = ranked.slice(0, 10);
  // 同族去重（A/C 只留一只），补到 10 只不同基金
  const seen = new Set();
  const topDedupe = [];
  for (const e of ranked) {
    const k = familyKey(e.name);
    if (seen.has(k)) continue;
    seen.add(k);
    topDedupe.push(e);
    if (topDedupe.length >= 10) break;
  }

  const normalized = normalizeCrossSection(gated, ['momentum', 'trend', 'riskAdjusted', 'drawdown'], { horizon: 'mid' });
  const scored = normalized
    .map((e) => ({ ...e, score: scoreFund(e, { ...CFG, macro: { state: 'neutral', indicators: {} } }) }))
    .sort((a, b) => b.score.total - a.score.total);
  const r60s = scored.map((e) => e.indicators?.returns?.r60).filter(Number.isFinite);
  const q = (() => {
    const v = [...r60s].sort((a, b) => a - b);
    if (v.length < 20) return null;
    const pos = (v.length - 1) * 0.9;
    const lo = Math.floor(pos);
    const hi = Math.min(v.length - 1, lo + 1);
    return v[lo] + (v[hi] - v[lo]) * (pos - lo);
  })();
  const candidates = scored.filter((e) => {
    const r = e.indicators?.returns?.r60;
    return q == null || !Number.isFinite(r) || r <= q;
  });
  const topScore = rankAndPick(candidates, CFG, { reserveCategories: false, dedupeFamilies: true, themeCap: 2 });

  const ret = (e) => (Number.isFinite(e._fwd252) ? e._fwd252 : null);
  const eq = (list) => mean(list.map(ret).filter((v) => v != null));
  const pool = eq(gated);

  rows.push({
    year,
    n: gated.length,
    r20raw: eq(topRaw),
    r20dedupe: eq(topDedupe),
    scoreTop: eq(topScore),
    pool,
    hs: bench1y(`${year}-06-30`),
    picksRaw: topRaw.map((e) => ({ code: e.code, name: e.name, r20: e.indicators.returns.r20, fwd: e._fwd252 })),
  });
}

const net = (v) => (v == null ? null : v - FEE);
if (JSON_OUT) {
  console.log(JSON.stringify(rows, null, 1));
} else {
  const pad = (s, n) => String(s).padEnd(n);
  console.log(pad('年份', 6) + pad('样本', 8) + pad('r20前10', 12) + pad('去重后', 12) + pad('打分前10', 12) + pad('池等权', 10) + pad('沪深300', 10) + '超额(去重-池)');
  const acc = { a: [], b: [], c: [], p: [], h: [] };
  for (const r of rows) {
    const a = net(r.r20raw);
    const b = net(r.r20dedupe);
    const c = net(r.scoreTop);
    const ex = b != null && r.pool != null ? b - r.pool : null;
    acc.a.push(a); acc.b.push(b); acc.c.push(c); acc.p.push(r.pool); acc.h.push(r.hs);
    const f = (v) => (v == null ? '-' : `${(v * 100).toFixed(2)}%`);
    console.log(pad(r.year, 6) + pad(r.n, 8) + pad(f(a), 12) + pad(f(b), 12) + pad(f(c), 12) + pad(f(r.pool), 10) + pad(f(r.hs), 10) + f(ex));
  }
  const clean = (v) => v.filter((x) => x != null);
  const A = clean(acc.a), B = clean(acc.b), C = clean(acc.c), P = clean(acc.p), H = clean(acc.h);
  const exB = clean(acc.b.map((v, i) => (v != null && acc.p[i] != null ? v - acc.p[i] : null)));
  const exC = clean(acc.c.map((v, i) => (v != null && acc.p[i] != null ? v - acc.p[i] : null)));
  const line = (label, v, base) => {
    const m = mean(v);
    const s = sd(v);
    const t = s ? m / (s / Math.sqrt(v.length)) : null;
    console.log(
      pad(label, 16) + pad(`${(m * 100).toFixed(2)}%`, 10) + pad(`${(s * 100).toFixed(2)}%`, 10) +
      pad(`${v.filter((x) => x < (base ?? 0)).length}`, 6) + pad(t == null ? '-' : t.toFixed(2), 8),
    );
  };
  console.log('\n—— 汇总（净，扣 0.2% 往返）——');
  console.log(pad('口径', 16) + pad('均值', 10) + pad('标准差', 10) + pad('为负年数', 6) + 't');
  line('r20 前10（原始）', A);
  line('r20 前10（去重）', B);
  line('打分前10', C);
  line('过闸池等权', P);
  line('沪深300', H);
  console.log(`\nr20 去重 超额（vs 池等权）：均值 ${(mean(exB) * 100).toFixed(2)}%，胜 ${exB.filter((x) => x > 0).length}/${exB.length}`);
  console.log(`打分前10 超额（vs 池等权）：均值 ${(mean(exC) * 100).toFixed(2)}%，胜 ${exC.filter((x) => x > 0).length}/${exC.length}`);
}
