/**
 * 数据源层离线测试（node --test tests/sources.test.mjs）
 *
 * 全部离线：网络请求统一 stub global.fetch，响应来自 tests/fixtures/sources/ 下裁自
 * 2026-11-03 真实接口的片段；缓存写到临时 HAJIJIN_DATA_DIR，不污染 ~/.dsh。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readCache, writeCache, writeJson, removeFile } from '../lib/store.mjs';
import { parseJsonp } from '../lib/http.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures', 'sources');
const read = (name) => fs.readFileSync(path.join(FIX, name), 'utf8');
const readJson = (name) => JSON.parse(read(name));

/** 百分比换算会产生二进制浮点尾差，统一用近似比较 */
const near = (actual, expected, eps = 1e-9) => {
  assert.ok(
    actual != null && Math.abs(actual - expected) <= eps,
    `期望 ${actual} ≈ ${expected}`
  );
};

// 临时数据目录必须在调用 sources 前生效（store.dataDir() 是调用时读 env）
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hajijin-sources-'));
process.env.HAJIJIN_DATA_DIR = DATA_DIR;

// 动态 import：确保 sources/config 首次调用时 HAJIJIN_DATA_DIR 已指向临时目录
const sources = await import('../lib/sources/index.mjs');

// --------------------------- fetch stub ---------------------------
const realFetch = global.fetch;

/** routes: { 'URL 片段': 'fixtures 文件名' }；顺序匹配，返回 200 文本 */
function stubFetch(routes) {
  const calls = [];
  global.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    for (const [needle, file] of Object.entries(routes)) {
      if (u.includes(needle)) return new Response(read(file), { status: 200 });
    }
    throw new Error(`offline: ${u}`);
  };
  return calls;
}
function restoreFetch() {
  global.fetch = realFetch;
}

// ===========================================================================
// 解析层（纯函数）
// ===========================================================================

test('parsePingzhongJs：净值/累计净值/复权/阶段涨幅', () => {
  const parsed = sources.parsePingzhongJs(read('pingzhongdata-110011.js'), '110011');
  assert.equal(parsed.code, '110011');
  assert.equal(parsed.name, '易方达优质精选混合(QDII)');
  assert.equal(parsed.points.length, 15);
  assert.equal(parsed.points[0].date, '2026-10-13');
  assert.equal(parsed.points.at(-1).date, '2026-11-02');
  assert.equal(parsed.points.at(-1).nav, 4.049);
  assert.equal(parsed.points.at(-1).accNav, 5.839);
  // 百分比 -> 小数
  near(parsed.points.at(-1).equityReturn, 0.009);
  near(parsed.rate, 0.0015);
  near(parsed.sourceRate, 0.015);
  assert.equal(parsed.minBuyYuan, 10);
  near(parsed.stageReturns.y1, -0.2758); // 近1年 -27.58%
  near(parsed.stageReturns.m1, 0.0109); // 近1月
  // adjNav 起点 1，逐日按 equityReturn 复利累乘
  assert.equal(parsed.points[0].adjNav, 1);
  const prev = parsed.points.at(-2);
  const last = parsed.points.at(-1);
  assert.ok(Math.abs(last.adjNav - prev.adjNav * (1 + last.equityReturn)) < 1e-6);
  // 日期升序
  for (let i = 1; i < parsed.points.length; i++) {
    assert.ok(parsed.points[i - 1].date < parsed.points[i].date);
  }
});

test('parseLsjz + mergeNavPoints：f10 当日净值追加与 adjNav 重算', () => {
  const primary = sources.parsePingzhongJs(read('pingzhongdata-110011.js'), '110011').points;
  const f10 = sources.parseLsjz(readJson('f10-lsjz-110011.json'));
  assert.equal(f10.length, 5);
  assert.equal(f10.at(-1).date, '2026-11-03');
  assert.equal(f10.at(-1).nav, 4.0874);
  assert.equal(f10.at(-1).accNav, 5.8774);
  near(f10.at(-1).equityReturn, 0.0095);

  const merged = sources.mergeNavPoints(primary, f10);
  assert.equal(merged.added, 1); // pingzhong 缺口只有 11-03 一天
  assert.equal(merged.points.at(-1).date, '2026-11-03');
  assert.equal(merged.points.at(-1).accNav, 5.8774);
  const prev = merged.points.at(-2);
  const last = merged.points.at(-1);
  assert.ok(Math.abs(last.adjNav - prev.adjNav * (1 + last.equityReturn)) < 1e-6);
});

test('parseRankData / mapRankRow：25 列映射 + 被拒响应', () => {
  const rank = sources.parseRankData(read('rankhandler-all.js'));
  assert.equal(rank.datas.length, 5);
  assert.equal(rank.allRecords, 20703);
  assert.equal(rank.allPages, 4141);
  assert.equal(rank.counts.gp, 1103);
  assert.equal(rank.counts.zq, 5069);

  const row = sources.mapRankRow(rank.datas[0], 'gp');
  assert.equal(row.code, '002910');
  assert.equal(row.name, '易方达供给改革混合');
  assert.equal(row.date, '2026-11-03');
  assert.equal(row.nav, 7.2316);
  near(row.returns.d1, -0.0036);
  near(row.returns.w1, -0.0062);
  near(row.returns.m1, -0.0901);
  near(row.returns.m3, -0.0812);
  near(row.returns.m6, 0.4395);
  near(row.returns.y1, 1.1144);
  near(row.sinceInception, 6.2316);
  near(row.ytd, 0.9625);
  assert.equal(row.establishDate, '2017-01-25');
  assert.equal(row.buyable, true);
  near(row.fee, 0.0015);
  near(row.sourceRate, 0.015);
  assert.equal(row.category, 'equity');
  assert.equal(row.type, '股票型');

  const cShare = sources.mapRankRow(rank.datas[2], 'gp');
  assert.equal(cShare.code, '021180');
  near(cShare.fee, 0); // C 类 0.00%
  assert.equal(cShare.buyable, true);
  assert.equal(cShare.returns.y3, null); // 成立不足 3 年，空列 -> null

  assert.throws(() => sources.parseRankData(read('rankhandler-denied.js')), /无访问权限/);
  assert.equal(sources.mapRankRow('bad,row'), null); // 列数不足 -> null
});

test('mapBasicInfo / parsePeriodIncrease：基本信息与阶段涨幅', () => {
  const info = sources.mapBasicInfo(readJson('fundmobapi-basic-110011.json'), '110011');
  assert.equal(info.code, '110011');
  assert.equal(info.name, '易方达优质精选混合(QDII)');
  assert.equal(info.type, 'QDII-混合偏股');
  assert.equal(info.category, null); // QDII 不进 v0.1 池
  assert.equal(info.riskLevel, 4);
  assert.equal(info.scaleYi, 66.84); // ENDNAV 元 -> 亿
  assert.equal(info.manager, null); // v0.1 无字段
  assert.equal(info.buyable, true);
  assert.equal(info.minBuyYuan, 10);
  near(info.fees.buyRate, 0.0015);
  near(info.fees.sourceRate, 0.015);
  assert.equal(info.fees.managementRate, null);
  assert.equal(info.nav, 4.0874);
  assert.equal(info.navDate, '2026-11-03');
  assert.throws(() => sources.mapBasicInfo({ Datas: null }, '999999'), /不存在/);

  const period = sources.parsePeriodIncrease(readJson('fundmobapi-period-110011.json'), '110011');
  assert.equal(period.items.length, 10);
  near(period.returns.y1, -0.2721); // -27.21%
  near(period.returns.w1, 0.0388);
  near(period.returns.m1, 0.0205);
  near(period.returns.m3, -0.0404);
  near(period.returns.ytd, -0.2301);
  assert.equal(period.items.find((it) => it.title === '1N').label, '近1年');
});

test('parseClistPage / parseKline：ETF 清单与日线', () => {
  const page1 = sources.parseClistPage(readJson('clist-page1.json'));
  assert.equal(page1.total, 1375);
  assert.equal(page1.rows.length, 5);
  assert.deepEqual(
    { code: page1.rows[0].code, secid: page1.rows[0].secid, market: page1.rows[0].market },
    { code: '516760', secid: '1.516760', market: 'SH' }
  );
  assert.equal(page1.rows[0].price, 0.577);
  near(page1.rows[0].pct, 0.0322);
  assert.equal(page1.rows[0].amount, 6008300);

  const page2 = sources.parseClistPage(readJson('clist-page2.json'));
  const mergedRows = sources.dedupeRows([...page1.rows, ...page2.rows]);
  assert.equal(mergedRows.length, 10); // 两页无重复

  const kl = sources.parseKline(readJson('kline-000300.json'));
  assert.equal(kl.points.length, 10);
  assert.equal(kl.points.at(-1).date, '2026-11-03');
  assert.ok(kl.points.at(-1).close > 0);
  assert.ok(Math.abs(kl.points.at(-1).pct) < 0.2); // 小数，不是百分数
  assert.equal(typeof kl.points.at(-1).amount, 'number');
});

test('宏观报表映射：CPI/PPI/PMI/GDP/M2/准备金/10Y', () => {
  const cpi = sources.mapCpi(readJson('datacenter-cpi.json').result.data);
  assert.equal(cpi.date, '2026-09-01');
  near(cpi.yoy, 0.009);
  near(cpi.mom, 0.002);
  assert.equal(cpi.accumulateIndex, 100.9);

  const ppi = sources.mapPpi(readJson('datacenter-ppi.json').result.data);
  near(ppi.yoy, 0.05);
  assert.equal(ppi.accumulateIndex, 102.3);
  near(ppi.accumulateYoy, 0.023);

  const pmi = sources.mapPmi(readJson('datacenter-pmi.json').result.data);
  assert.equal(pmi.value, 49.3);
  assert.equal(pmi.nonManufacturing, 49.7);
  assert.equal(pmi.date, '2026-10-01');

  const gdp = sources.mapGdp(readJson('datacenter-gdp.json').result.data);
  near(gdp.yoy, 0.046);
  assert.equal(gdp.gdpYi, 1071071.2);
  assert.equal(gdp.period, '2026年第1-3季度');

  const m2 = sources.mapM2(readJson('datacenter-currency-supply.json').result.data);
  near(m2.yoy, 0.072);
  assert.equal(m2.m2Yi, 3596289.7);
  near(m2.m1Yoy, 0.032);
  near(m2.m0Yoy, 0.106);

  const rrr = sources.mapRrr(readJson('datacenter-deposit-reserve.json').result.data);
  near(rrr.bigBank, 0.095);
  near(rrr.smallBank, 0.065);
  near(rrr.changeBigPct, -0.005);

  const bond = sources.mapTreasury(readJson('treasury-yield.json').result.data);
  assert.equal(bond.date, '2026-11-03');
  near(bond.value, 0.01621);
  near(bond.y5, 0.013307);
  near(bond.y30, 0.020508);
  near(bond.spread10y2y, 0.003936);
  assert.equal(typeof bond.prevValue, 'number');
});

test('deriveMacroState：宽松/收紧/中性三档 + 社融缺失信号', () => {
  const easing = sources.deriveMacroState({
    bond10y: { value: 0.016, prevValue: 0.017 },
    m2: { yoy: 0.072, prevYoy: 0.07 },
    cpi: { yoy: 0.005 },
    pmi: { value: 49.3 },
    ppi: { yoy: 0.05 },
    gdp: { yoy: 0.046 },
    socialFinancing: null,
  });
  assert.equal(easing.state, 'easing');
  assert.ok(easing.signals.some((s) => s.includes('社融')));
  assert.ok(easing.signals.some((s) => s.includes('10Y')));

  const tightening = sources.deriveMacroState({
    bond10y: { value: 0.018, prevValue: 0.017 },
    m2: { yoy: 0.06, prevYoy: 0.07 },
    cpi: { yoy: 0.04 },
    socialFinancing: null,
  });
  assert.equal(tightening.state, 'tightening');

  const neutral = sources.deriveMacroState({
    bond10y: { value: 0.016, prevValue: 0.016 },
    m2: { yoy: 0.07, prevYoy: 0.07 },
    cpi: { yoy: 0.015 },
    socialFinancing: null,
  });
  assert.equal(neutral.state, 'neutral');
});

test('蛋卷估值解析 + 代码归一化', () => {
  const items = sources.parseDanjuanItems(readJson('danjuan-index-eva.json'));
  assert.equal(items.length, 4);
  const hs300 = items.find((it) => it.code === 'SH000300');
  assert.equal(hs300.name, '沪深300');
  assert.equal(hs300.pe, 13.504);
  assert.equal(hs300.pePercentile, 0.6736);
  assert.equal(hs300.roe, 0.0993);
  assert.equal(hs300.source, 'danjuan');
  assert.equal(hs300.asOf, '2026-11-03');
  const estate = items.find((it) => it.code === 'SZ399393');
  assert.equal(estate.pe, 0);
  assert.equal(estate.pePercentile, null); // pe=0 时分位无意义

  assert.equal(sources.normalizeIndexCode('1.000300'), 'SH000300');
  assert.equal(sources.normalizeIndexCode('0.399006'), 'SZ399006');
  assert.equal(sources.normalizeIndexCode('000905'), 'SH000905');
  assert.equal(sources.normalizeIndexCode('SH000922'), 'SH000922');
  assert.throws(() => sources.normalizeIndexCode('abc'), /无法识别/);
});

test('parseJsonp：回调包装解析', () => {
  const obj = parseJsonp(read('jsonp-callback.js'));
  assert.equal(obj.result_code, 0);
  assert.equal(obj.data.items[0].index_code, 'SH000300');
});

// ===========================================================================
// 取数层（stub fetch，离线）
// ===========================================================================

test('fetchMacro：全指标 + 状态 + 双写缓存 + 命中不再请求', async () => {
  const routes = {
    RPT_ECONOMY_CPI: 'datacenter-cpi.json',
    RPT_ECONOMY_PPI: 'datacenter-ppi.json',
    RPT_ECONOMY_PMI: 'datacenter-pmi.json',
    RPT_ECONOMY_GDP: 'datacenter-gdp.json',
    RPT_ECONOMY_CURRENCY_SUPPLY: 'datacenter-currency-supply.json',
    RPT_ECONOMY_DEPOSIT_RESERVE: 'datacenter-deposit-reserve.json',
    RPTA_WEB_TREASURYYIELD: 'treasury-yield.json',
  };
  const calls = stubFetch(routes);
  try {
    const macro = await sources.fetchMacro({ force: true });
    assert.equal(macro.source, 'eastmoney');
    assert.equal(macro.stale, false);
    near(macro.indicators.cpi.yoy, 0.009);
    near(macro.indicators.bond10y.value, 0.01621);
    assert.equal(macro.indicators.socialFinancing, null);
    assert.ok(macro.unavailable.includes('socialFinancing'));
    assert.ok(['easing', 'neutral', 'tightening'].includes(macro.state));
    assert.ok(Array.isArray(macro.signals) && macro.signals.length > 0);
    assert.ok(macro.asOf >= '2026-09-01');

    const own = await readCache('sources/macro.json', 60_000);
    assert.equal(own.hit, true);
    assert.equal(own.value.state, macro.state);
    const legacy = await readCache('macro.json', 60_000); // service 回退路径
    assert.equal(legacy.hit, true);

    const before = calls.length;
    const again = await sources.fetchMacro();
    assert.equal(calls.length, before); // 命中缓存，不再发请求
    assert.equal(again.state, macro.state);
  } finally {
    restoreFetch();
  }
});

test('fetchNav / fetchLatestNav：主源+f10 合并、新鲜度与断网降级', async () => {
  const calls = stubFetch({
    'pingzhongdata/110011.js': 'pingzhongdata-110011.js',
    'f10/lsjz': 'f10-lsjz-110011.json',
  });
  try {
    const nav = await sources.fetchNav('110011', { force: true });
    assert.equal(nav.code, '110011');
    assert.equal(nav.stale, false);
    assert.equal(nav.points.length, 16); // 15 + f10 当日
    assert.equal(nav.points.at(-1).date, '2026-11-03');
    assert.equal(nav.points.at(-1).nav, 4.0874);
    assert.equal(nav.points.at(-1).accNav, 5.8774);
    assert.equal(nav.asOf, '2026-11-03');

    const latest = await sources.fetchLatestNav('110011', { force: true });
    assert.equal(latest.date, '2026-11-03');
    assert.equal(latest.nav, 4.0874);
    near(latest.equityReturn, 0.0095);

    // 命中缓存
    const before = calls.length;
    await sources.fetchNav('110011');
    assert.equal(calls.length, before);

    // 断网 + force：降级返回旧缓存（stale），不抛错
    stubFetch({});
    const stale = await sources.fetchNav('110011', { force: true });
    assert.equal(stale.stale, true);
    assert.equal(stale.points.at(-1).date, '2026-11-03');
  } finally {
    restoreFetch();
  }
});

test('fetchFundInfo / fetchFundStageReturns：字段映射与缓存', async () => {
  stubFetch({
    FundMNNBasicInformation: 'fundmobapi-basic-110011.json',
    FundMNPeriodIncrease: 'fundmobapi-period-110011.json',
  });
  try {
    const info = await sources.fetchFundInfo('110011', { force: true });
    assert.equal(info.stale, false);
    assert.equal(info.scaleYi, 66.84);
    assert.equal(info.manager, null);
    assert.equal(info.asOf, '2026-11-03');
    const again = await sources.fetchFundInfo('110011');
    assert.equal(again.scaleYi, 66.84);

    const stage = await sources.fetchFundStageReturns('110011', { force: true });
    near(stage.returns.y1, -0.2721);
    assert.equal(stage.items.length, 10);
  } finally {
    restoreFetch();
  }
});

test('fetchEtfQuotes / fetchIndexQuotes / fetchEtfHistory：行情与日线', async () => {
  stubFetch({
    // kline 的 URL 里也带 secid=1.000300，必须排在行情路由前面
    'kline/get': 'kline-000300.json',
    'secid=1.510300': 'stock-get-510300.json',
    'secid=1.000300': 'stock-get-000300.json',
  });
  try {
    const etf = await sources.fetchEtfQuotes(['1.510300']);
    assert.equal(etf.length, 1);
    assert.equal(etf[0].code, '510300');
    assert.equal(etf[0].name, '沪深300ETF华泰柏瑞');
    assert.equal(etf[0].price, 4.092);
    near(etf[0].pct, 0.0017);
    assert.equal(etf[0].amount, 19007473545);
    assert.equal(typeof etf[0].ts, 'number');

    const idx = await sources.fetchIndexQuotes(['1.000300']);
    assert.equal(idx[0].code, '000300');
    assert.equal(idx[0].price, 4008.87);
    near(idx[0].pct, -0.002);

    const hist = await sources.fetchEtfHistory('1.000300', { days: 30, force: true });
    assert.equal(hist.points.length, 10);
    assert.equal(hist.points.at(-1).date, '2026-11-03');
    assert.equal(hist.asOf, '2026-11-03');

    // 全部失败且无缓存 -> 抛错（不静默）
    stubFetch({});
    await assert.rejects(() => sources.fetchEtfQuotes(['1.999999'], { force: true }), /全部行情/);
  } finally {
    restoreFetch();
  }
});

test('fetchIndexValuation：蛋卷成功/过滤/断网降级/无缓存返回 []', async () => {
  stubFetch({ 'index_eva/dj': 'danjuan-index-eva.json' });
  try {
    const items = await sources.fetchIndexValuation(null, { force: true });
    assert.equal(items.length, 4);
    assert.ok(items.every((it) => it.source === 'danjuan'));
    const hs300 = items.find((it) => it.code === 'SH000300');
    assert.equal(hs300.pe, 13.504);

    const filtered = await sources.fetchIndexValuation(['1.000300']); // 命中缓存
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].code, 'SH000300');

    // 断网 + force：返回过期缓存并标 stale，不抛
    stubFetch({});
    const fallback = await sources.fetchIndexValuation(null, { force: true });
    assert.equal(fallback.length, 4);
    assert.ok(fallback.every((it) => it.stale === true));

    // 连缓存都没有：返回 []
    await removeFile('cache/sources/valuation-danjuan.json');
    const empty = await sources.fetchIndexValuation(null, { force: true });
    assert.deepEqual(empty, []);
  } finally {
    restoreFetch();
  }
});

test('缓存语义：TTL 命中 / 过期可降级 / 目录隔离', async () => {
  await writeCache('sources/test-ttl.json', { v: 1 }, '2026-01-01');
  const fresh = await readCache('sources/test-ttl.json', 60_000);
  assert.equal(fresh.hit, true);
  assert.equal(fresh.value.v, 1);

  // 手工把 fetchedAt 改老，模拟过期
  await writeJson('cache/sources/test-ttl.json', { fetchedAt: 0, asOf: '2026-01-01', payload: { v: 1 } });
  const expired = await readCache('sources/test-ttl.json', 60_000);
  assert.equal(expired.hit, false);
  assert.equal(expired.stale, true);
  assert.equal(expired.value.v, 1); // 降级仍能拿到值

  assert.ok(fs.existsSync(path.join(DATA_DIR, 'cache', 'sources', 'test-ttl.json')));
  assert.ok(fs.existsSync(path.join(DATA_DIR, 'cache', 'sources', 'macro.json')));
});
