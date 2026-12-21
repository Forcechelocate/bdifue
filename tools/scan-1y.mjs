#!/usr/bin/env node
/**
 * 全市场基金扫描：为无偏回测准备 as-of 快照。
 *
 * 对 fundcode_search.js 里所有 股票/混合/指数/债券 基金，抓一次 pingzhongdata，
 * 在每年 6/30 计算：3 年成立年限内、as-of 指标、as-of 区间收益、未来半年收益。
 * 结果逐行 append 到 JSONL，可断点续跑（按 code 去重）。
 *
 * 用法：node tools/scan-universe.mjs [--out /tmp/hajijin-scan-1y.jsonl] [--concurrency 6]
 */
import fs from 'node:fs';
import path from 'node:path';

import { parsePingzhongJs } from '../lib/sources/nav.mjs';
import { computeIndicators } from '../lib/indicators.mjs';

const OUT = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1]
  : '/tmp/hajijin-scan.jsonl';
const CONC = Number(
  process.argv.includes('--concurrency') ? process.argv[process.argv.indexOf('--concurrency') + 1] : 6,
);
const LIMIT = process.argv.includes('--limit')
  ? Number(process.argv[process.argv.indexOf('--limit') + 1])
  : Infinity;
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const CUTOFFS = [];
for (let y = 2015; y <= 2025; y += 1) CUTOFFS.push(`${y}-06-30`);

const TYPES = new Set([
  '股票型',
  '混合型-偏股',
  '混合型-灵活',
  '混合型-平衡',
  '混合型-偏债',
  '混合型-绝对收益',
  '指数型-股票',
  '指数型-固收',
  '指数型-海外股票',
  '指数型-其他',
  '债券型-长债',
  '债券型-中短债',
  '债券型-混合一级',
  '债券型-混合二级',
  '债券型-利率债',
  '债券型-信用债',
]);

function categoryOf(type) {
  if (type.startsWith('债券型')) return 'bond';
  if (type.startsWith('指数型')) return 'index';
  return 'equity';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, tries = 2) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: 'https://fund.eastmoney.com/' },
        signal: AbortSignal.timeout(25000),
      });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      if (i === tries - 1) throw err;
      await sleep(1500 + Math.random() * 1500);
    }
  }
  return null;
}

function loadFunds() {
  const txt = fs.readFileSync('/tmp/fc.js', 'utf8').replace(/^\uFEFF/, '');
  const rows = [...txt.matchAll(/\["(\d{6})","[^"]*","([^"]*)","([^"]*)","[^"]*"\]/g)];
  return rows
    .map((m) => ({ code: m[1], name: m[2], type: m[3] }))
    .filter((f) => TYPES.has(f.type))
    .filter((f) => !/后端/.test(f.name))
    .map((f) => ({ ...f, category: categoryOf(f.type) }));
}

/** 取 as-of 快照 + 未来收益 */
function snapshot(points, code, name, category, cutoffs) {
  const n = points.length;
  if (n < 260) return null;
  const start = points[0].date;
  const out = {};
  let any = false;
  for (const c of CUTOFFS) {
    // 成立 3 年
    const startPlus3 = new Date(`${start}T00:00:00Z`);
    startPlus3.setUTCFullYear(startPlus3.getUTCFullYear() + 3);
    if (c < startPlus3.toISOString().slice(0, 10)) {
      out[c] = null;
      continue;
    }
    let hi = -1;
    for (let i = 0; i < n; i += 1) {
      if (points[i].date <= c) hi = i;
      else break;
    }
    if (hi < 250) {
      out[c] = null;
      continue;
    }
    const pts = points.slice(0, hi + 1);
    let ind;
    try {
      ind = computeIndicators(pts);
    } catch {
      out[c] = null;
      continue;
    }
    // 未来收益：下一个交易日买入 → 当年 12/31
    const year = c.slice(0, 4);
    const endOfYear = `${year}-12-31`;
    let bi = hi + 1;
    while (bi < n && points[bi].date <= c) bi += 1;
    let ei = -1;
    for (let i = bi; i < n; i += 1) {
      if (points[i].date <= endOfYear) ei = i;
      else break;
    }
    const buyAdj = bi < n ? points[bi].adjNav : null;
    const fwdH2 = ei > bi && buyAdj ? points[ei].adjNav / buyAdj - 1 : null;
    const i126 = bi + 126 < n ? points[bi + 126] : null;
    const fwd126 = i126 && buyAdj ? i126.adjNav / buyAdj - 1 : null;
    const i252 = bi + 252 < n ? points[bi + 252] : null;
    const fwd252 = i252 && buyAdj ? i252.adjNav / buyAdj - 1 : null;
    const buyDate = bi < n ? points[bi].date : null;
    if (!buyDate || buyDate.slice(0, 4) !== year) {
      out[c] = null;
      continue;
    }
    any = true;
    const r = ind.returns || {};
    const ma = ind.ma || {};
    const macd = ind.macd || {};
    const dd = ind.drawdown || {};
    const risk = ind.risk || {};
    out[c] = [
      r.r20, r.r40, r.r60, r.r120, r.r250,
      ma.ma20, ma.ma60, ma.ma20Slope, ma.ma60Slope, ma.aboveMa20 ? 1 : 0, ma.aboveMa60 ? 1 : 0,
      macd.dif, macd.dea, macd.hist, macd.state || '',
      ind.rsi14,
      dd.current60, dd.max60, dd.daysSinceHigh,
      risk.vol, risk.downsideVol, risk.sharpe, risk.calmar, risk.maxDrawdownY3,
      ind.bars,
      fwdH2, fwd126, fwd252,
    ].map((v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v));
  }
  if (!any) return null;
  return { code, name, category, start, cuts: out };
}

async function main() {
  const funds = loadFunds();
  const done = new Set();
  if (fs.existsSync(OUT)) {
    for (const line of fs.readFileSync(OUT, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        done.add(JSON.parse(line).code);
      } catch {}
    }
  }
  const todo = funds.filter((f) => !done.has(f.code)).slice(0, LIMIT);
  console.error(`universe=${funds.length} done=${done.size} todo=${todo.length} concurrency=${CONC}`);

  const stream = fs.createWriteStream(OUT, { flags: 'a' });
  let i = 0;
  let ok = 0;
  let empty = 0;
  let fail = 0;
  const t0 = Date.now();

  async function worker() {
    while (i < todo.length) {
      const f = todo[i];
      i += 1;
      try {
        const text = await fetchText(`https://fund.eastmoney.com/pingzhongdata/${f.code}.js`);
        if (!text || text.length < 1000) {
          empty += 1;
          continue;
        }
        const parsed = parsePingzhongJs(text, f.code);
        const rec = snapshot(parsed.points, f.code, parsed.name || f.name, f.category, CUTOFFS);
        if (!rec) {
          empty += 1;
          continue;
        }
        stream.write(`${JSON.stringify(rec)}\n`);
        ok += 1;
      } catch {
        fail += 1;
      }
      await sleep(40 + Math.random() * 60);
      if ((ok + empty + fail) % 200 < CONC) {
        const el = (Date.now() - t0) / 1000;
        const rate = (ok + empty + fail) / el;
        const eta = (todo.length - (ok + empty + fail)) / Math.max(rate, 0.1) / 60;
        console.error(
          `[${ok + empty + fail}/${todo.length}] ok=${ok} empty=${empty} fail=${fail} ${rate.toFixed(1)}/s ETA ${eta.toFixed(0)}min`,
        );
      }
    }
  }

  await Promise.all(Array.from({ length: CONC }, () => worker()));
  await new Promise((r) => stream.end(r));
  console.error(`DONE ok=${ok} empty=${empty} fail=${fail} in ${((Date.now() - t0) / 60000).toFixed(1)}min -> ${OUT}`);
}

main().catch((e) => {
  console.error('ERR', e);
  process.exit(1);
});
