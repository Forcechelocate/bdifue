#!/usr/bin/env node
// 用「现在的代码」（v0.2.2 的 lib/score.mjs + lib/portfolio.mjs）在扫描快照上回测，
// 而不是再写一套平行实现——这样回测和线上选品用的是同一段逻辑。
//
// 用法：
//   node tools/backtest-live.mjs                  # 默认读 /tmp/hajijin-scan.jsonl
//   node tools/backtest-live.mjs --scan path.jsonl --json
//
// 输出三列：现状（全池打分+反追高+去重，不带组合层）、组合层（同上 + 目标仓位），
// 以及两个基准：过闸池等权、沪深300。

import fs from 'node:fs';
import path from 'node:path';

const PLUGIN = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const { scoreFund, normalizeCrossSection, rankAndPick } = await import(path.join(PLUGIN, 'lib/score.mjs'));
const { buildPortfolio } = await import(path.join(PLUGIN, 'lib/portfolio.mjs'));
const { DEFAULT_CONFIG, loadConfig } = await import(path.join(PLUGIN, 'lib/config.mjs'));
const { RISK_TIERS } = await import(path.join(PLUGIN, 'lib/constants.mjs'));
const CFG = await loadConfig();
const GATE_TIER = RISK_TIERS?.[CFG?.risk?.tier] || null;
const GATE = Number(GATE_TIER?.gateMaxDD) || 0.525;
console.error('# 使用线上配置：tier=' + (CFG?.risk?.tier || '?') + ' gate=' + GATE + ' weights=' + JSON.stringify(CFG?.weights || {}));

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const SCAN = String(arg('scan', '/tmp/hajijin-scan.jsonl'));
const JSON_OUT = Boolean(arg('json', false));
const SHOW = Number(arg('show', 0)) || 0;
const CUT = String(arg('cut', '06-30'));
const YEARS = [2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025];

const FIELDS = [
  'r20', 'r40', 'r60', 'r120', 'r250',
  'ma20', 'ma60', 'ma20Slope', 'ma60Slope', 'aboveMa20', 'aboveMa60',
  'dif', 'dea', 'hist', 'macdState', 'rsi14',
  'ddCurrent60', 'ddMax60', 'ddDaysSinceHigh',
  'vol', 'downsideVol', 'sharpe', 'calmar', 'maxDrawdownY3',
  'bars', 'fwdH2', 'fwd126',
];

function score(v) {
  return { total: v, parts: {} };
}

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
  };
}

function quantile(values, q) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const pos = (v.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.min(v.length - 1, lo + 1);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

// 读快照：每条记录是「一只基金 × 多个 6/30 切点」（cuts 以日期为键，27 项数组）
const byYear = new Map(YEARS.map((y) => [y, []]));
const lines = fs.readFileSync(SCAN, 'utf8').split('\n').filter(Boolean);
let total = 0;
for (const line of lines) {
  let rec;
  try {
    rec = JSON.parse(line);
  } catch {
    continue;
  }
  if (!rec?.cuts) continue;
  total += 1;
  for (const [date, arr] of Object.entries(rec.cuts)) {
    if (!Array.isArray(arr) || arr.length !== 27) continue;
    const year = Number(date.slice(0, 4));
    if (!byYear.has(year) || date.slice(5) !== CUT) continue;
    byYear.get(year).push(toEntry(rec.code, rec.name || rec.code, rec.category || 'equity', arr));
  }
}

// 沪深300 日线（缓存到 /tmp/hs300.json）
async function loadBench() {
  const cache = '/tmp/hs300.json';
  if (fs.existsSync(cache)) {
    const m = new Map(JSON.parse(fs.readFileSync(cache, 'utf8')));
    if (m.size > 100) return m;
  }
  const url = 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=1.000300&fields1=f1,f2,f3,f4,f5&fields2=f51,f53&klt=101&fqt=1&beg=20130101&end=20261231';
  const res = await fetch(url);
  const json = await res.json();
  const m = new Map();
  for (const k of json?.data?.klines || []) {
    const [d, c] = k.split(',');
    if (Number.isFinite(Number(c))) m.set(d, Number(c));
  }
  fs.writeFileSync(cache, JSON.stringify([...m]));
  return m;
}
const bench = await loadBench();
const benchAt = (date) => {
  let last = null;
  for (const [d, v] of bench) {
    if (d <= date) last = v;
    else break;
  }
  return last;
};
const benchDates = [...bench.keys()];

function benchOnOrBefore(date) {
  let lo = 0;
  let hi = benchDates.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (benchDates[mid] <= date) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}
function navAt(points, date) {
  let last = null;
  for (const p of points) {
    if (p.date <= date) last = p;
    else break;
  }
  return last;
}

const rows = [];
const DBG = process.env.BT_DEBUG === '1';
if (DBG) console.error('years', [...byYear].map(([y,a])=>y+':'+a.length).join(' '));
for (const year of YEARS) {
  const all = byYear.get(year);
  if (DBG) console.error('year', year, 'all', all.length);
  if (all.length < 30) continue;
  const gated = all.filter((e) => {
    const risk = e.indicators.risk;
    const dd = e.indicators.drawdown;
    if (risk.maxDrawdownY3 == null || dd.max60 == null) return false;
    if (risk.maxDrawdownY3 > GATE) return false;
    if (dd.max60 > GATE) return false;
    const bars = e.indicators.bars ?? 0;
    return bars >= 120; // 扫描里已按「成立满 3 年」截过，这里再兜一层
  });
  if (DBG) console.error('  gated', gated.length);
  if (gated.length < 20) continue;

  const normalized = normalizeCrossSection(gated, ['momentum', 'trend', 'riskAdjusted', 'drawdown'], { horizon: 'mid' });
  const scored = normalized.map((e) => ({ ...e, score: scoreFund(e, { ...CFG, macro: { state: 'neutral', indicators: {} } }) }));
  const sorted = [...scored].sort((a, b) => b.score.total - a.score.total);

  // 反追高：剔除近 3 月涨幅前 10%
  const r60s = sorted.map((e) => e.indicators?.returns?.r60).filter(Number.isFinite);
  const cut = r60s.length >= 20 ? quantile(r60s, 0.9) : null;
  const candidates = sorted.filter((e) => {
    const r = e.indicators?.returns?.r60;
    return cut == null || !Number.isFinite(r) || r <= cut;
  });

  const top = rankAndPick(candidates, CFG, { reserveCategories: false, dedupeFamilies: true, themeCap: 2 });
  if (SHOW === year) {
    console.error(`[${year}] 池 ${gated.length} / 反追高后 ${candidates.length} / 选 ${top.length}`);
    for (const e of top) console.error(`  ${e.code} ${e.name} ${e.category} ${e.score.total.toFixed(1)} fwdH2 ${(e._fwdH2 * 100).toFixed(2)}%`);
  }
  if (DBG) console.error('  top', top.length, 'pool', candidates.length);
  if (!top.length) continue;

  const fwdOf = (e, kind) => (kind === 'fwd126' ? e._fwd126 : e._fwdH2);
  const eq = (list, kind) => {
    const v = list.map((e) => fwdOf(e, kind)).filter(Number.isFinite);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };

  // 组合层
  const cfgAlloc = {
    ...CFG,
    selection: {
      ...(CFG.selection || DEFAULT_CONFIG.selection),
      allocation: { ...((CFG.selection || DEFAULT_CONFIG.selection).allocation || DEFAULT_CONFIG.selection.allocation), enabled: true },
    },
  };
  const portfolio = buildPortfolio({ scored: candidates, config: cfgAlloc, macro: null });
  const allEntries = [...candidates];
  const byCode = new Map(allEntries.map((e) => [e.code, e]));

  for (const kind of ['fwdH2', 'fwd126']) {
    const poolEq = eq(gated, kind);
    const eqPicks = eq(top, kind);
    let portRet = null;
    if (portfolio?.enabled) {
      let acc = 0;
      let wsum = 0;
      for (const [code, w] of Object.entries(portfolio.byCode)) {
        const e = byCode.get(code);
        const r = e ? fwdOf(e, kind) : null;
        if (Number.isFinite(r)) {
          acc += r * w;
          wsum += w;
        }
      }
      portRet = wsum > 0 ? acc : null;
    }

    // 沪深300：6/30 买入、年末/126 交易日
    const startDate = `${year}-${CUT}`;
    const endDate = kind === 'fwd126'
      ? (() => {
          const i = benchOnOrBefore(startDate);
          return i >= 0 && i + 126 < benchDates.length ? benchDates[i + 126] : `${year}-12-31`;
        })()
      : `${year}-12-31`;
    const b0 = benchAt(startDate);
    const b1 = benchAt(endDate);
    const hs = b0 && b1 ? b1 / b0 - 1 : null;

    rows.push({
      year, kind,
      n: gated.length,
      topN: top.length,
      eqPicks, portRet, poolEq, hs,
      cash: portfolio?.cashWeight ?? null,
      brake: portfolio?.brake?.active ?? null,
      equityTarget: portfolio?.targets?.equity ?? null,
    });
  }
}

if (JSON_OUT) {
  console.log(JSON.stringify(rows, null, 2));
  process.exit(0);
}

const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(2)}%`);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const sd = (a) => {
  if (a.length < 2) return null;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
};

for (const kind of ['fwdH2', 'fwd126']) {
  const rs = rows.filter((r) => r.kind === kind);
  if (!rs.length) continue;
  console.log(`\n== ${CUT} 买入 → ${kind === 'fwdH2' ? '当年 12/31' : '126 个交易日'} ==`);
  console.log(['年份', '池', '选品', '现状', '组合层', '池等权', '沪深300', '现金', '风险闸'].join('\t'));
  for (const r of rs) {
    console.log([
      r.year, r.n, r.topN, pct(r.eqPicks), pct(r.portRet), pct(r.poolEq), pct(r.hs),
      r.cash == null ? '—' : pct(r.cash), r.brake == null ? '—' : r.brake ? 'on' : 'off',
    ].join('\t'));
  }
  const cur = rs.map((r) => r.eqPicks).filter((x) => x != null);
  const por = rs.map((r) => r.portRet).filter((x) => x != null);
  const weq = rs.map((r) => r.poolEq).filter((x) => x != null);
  const whs = rs.map((r) => r.hs).filter((x) => x != null);
  const ex = (a, b) => a.map((x, i) => x - b[i]).filter(Number.isFinite);
  const line = (label, a, base) => {
    const e = base ? ex(a, base) : null;
    console.log(`${label}: 均值 ${pct(mean(a))} / 标准差 ${pct(sd(a))} / 最差 ${pct(Math.min(...a))}` +
      (e ? ` / 超额均值 ${pct(mean(e))} / 胜 ${e.filter((x) => x > 0).length}/${e.length}` : ''));
  };
  line('现状      ', cur, weq);
  if (por.length) line('组合层    ', por, weq);
  line('过闸池等权', weq, whs);
  line('沪深300   ', whs, null);
  console.log(`样本：${rs.length} 个窗口，扫描记录 ${total} 条`);
}
