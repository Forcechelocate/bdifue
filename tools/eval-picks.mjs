#!/usr/bin/env node
// 选品跟踪：把 pool/history/*.json 里的推荐，按真实净值算持有期收益，
// 和同期的基准/全池等权比，顺便算一下分数与收益的秩相关（IC）。
//
// 用法：
//   node tools/eval-picks.mjs                 # 所有存档，持有到最新净值
//   node tools/eval-picks.mjs --days 60       # 只看持满 60 个交易日之后的
//   node tools/eval-picks.mjs --json
//
// 说明：存档是 2026-11-03 之后才开始写的，样本会从 0 慢慢积累；
// 只有「存档日 + 持有期 < 今天」的那几条才算得出收益。

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const PLUGIN = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DATA = process.env.HAJIJIN_DATA || path.join(process.env.HOME, '.dsh', 'hajijin');

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const DAYS = Math.max(0, Number(arg('days', 0)) || 0);
const JSON_OUT = Boolean(arg('json', false));

const navMod = await import(path.join(PLUGIN, 'lib/sources/nav.mjs'));
const fetchNav = navMod.fetchNav || navMod.default?.fetchNav;
if (typeof fetchNav !== 'function') {
  console.error('无法加载 lib/sources/nav.mjs 的 fetchNav');
  process.exit(1);
}

function navAt(points, dateStr) {
  let last = null;
  for (const p of points) {
    if (p.date <= dateStr) last = p;
    else break;
  }
  return last;
}
function pct(x) {
  return x == null ? '—' : `${(x * 100).toFixed(2)}%`;
}
function spearman(pairs) {
  const v = pairs.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
  if (v.length < 4) return null;
  const rank = (arr) => {
    const idx = arr.map((x, i) => [x, i]).sort((p, q) => p[0] - q[0]);
    const out = new Array(arr.length);
    idx.forEach(([, i], r) => {
      out[i] = r;
    });
    return out;
  };
  const ra = rank(v.map(([a]) => a));
  const rb = rank(v.map(([, b]) => b));
  const n = v.length;
  const ma = (n - 1) / 2;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i += 1) {
    num += (ra[i] - ma) * (rb[i] - ma);
    da += (ra[i] - ma) ** 2;
    db += (rb[i] - ma) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : null;
}

const HISTORY = path.join(DATA, 'pool', 'history');
if (!fs.existsSync(HISTORY)) {
  console.log(`还没有选品存档：${HISTORY}\n（每次重建基金池会自动写一份，样本从 2026-11-03 起积累）`);
  process.exit(0);
}
const today = new Date().toISOString().slice(0, 10);
const files = fs
  .readdirSync(HISTORY)
  .filter((f) => f.endsWith('.json'))
  .sort();

const rows = [];
for (const file of files) {
  const snap = JSON.parse(fs.readFileSync(path.join(HISTORY, file), 'utf8'));
  const start = snap.date;
  if (start >= today) continue;
  const picks = (snap.picks || []).filter((p) => p && p.code);
  if (!picks.length) continue;
  const returns = [];
  const pairs = [];
  for (const pick of picks) {
    let nav;
    try {
      nav = await fetchNav(pick.code, { force: false });
    } catch {
      continue;
    }
    const p0 = navAt(nav.points, start);
    const p1 = navAt(nav.points, today);
    if (!p0 || !p1 || !p0.adjNav || p0.adjNav <= 0) continue;
    const days = nav.points.filter((p) => p.date > start && p.date <= today).length;
    if (DAYS && days < DAYS) continue;
    const ret = p1.adjNav / p0.adjNav - 1;
    const weight = Number.isFinite(pick.weight) && pick.weight > 0 ? pick.weight : 1 / picks.length;
    returns.push({ ...pick, ret, weight, days, fromDate: p0.date, toDate: p1.date });
    pairs.push([pick.score, ret]);
  }
  if (!returns.length) continue;
  const wSum = returns.reduce((s, r) => s + r.weight, 0) || 1;
  const port = returns.reduce((s, r) => s + r.ret * r.weight, 0) / wSum;
  const eq = returns.reduce((s, r) => s + r.ret, 0) / returns.length;
  rows.push({
    date: start,
    mode: snap.mode,
    n: returns.length,
    days: Math.max(...returns.map((r) => r.days)),
    port,
    eq,
    ic: spearman(pairs),
    details: returns,
  });
}

if (!rows.length) {
  console.log(`暂无可用样本：${files.length} 份存档都还没到可评估的日期（今天是 ${today}）。`);
  process.exit(0);
}

if (JSON_OUT) {
  console.log(JSON.stringify(rows, null, 2));
} else {
  console.log(['日期', '模式', '只数', '交易日', '组合', '等权', 'IC'].join('\t'));
  for (const r of rows) {
    console.log([r.date, r.mode, r.n, r.days, pct(r.port), pct(r.eq), r.ic == null ? '—' : r.ic.toFixed(2)].join('\t'));
  }
  const avgIc = rows.map((r) => r.ic).filter((x) => x != null);
  if (avgIc.length) console.log(`\n平均 IC：${(avgIc.reduce((a, b) => a + b, 0) / avgIc.length).toFixed(3)}（${avgIc.length} 个样本）`);
}
