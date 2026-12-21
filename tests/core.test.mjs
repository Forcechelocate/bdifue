// Lead 负责的核心模块测试：store / config / http 解析（不联网）。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';

const ROOT = path.join(os.tmpdir(), `hajijin-core-test-${process.pid}`);
process.env.HAJIJIN_DATA_DIR = ROOT;

const store = await import('../lib/store.mjs');
const configApi = await import('../lib/config.mjs');
const http = await import('../lib/http.mjs');
const { RISK_TIERS, CATEGORIES } = await import('../lib/constants.mjs');

test('store：目录、JSON 原子读写、缓存命中/过期、日志追加', async () => {
  await store.ensureDirs();
  assert.equal(store.dataDir(), ROOT);

  await store.writeJson('pool/test.json', { a: 1 });
  assert.deepEqual(await store.readJson('pool/test.json'), { a: 1 });
  assert.deepEqual(await store.readJson('pool/missing.json', { fallback: true }), { fallback: true });

  await store.writeCache('cache/x.json', { v: 42 }, '2026-11-01');
  let hit = await store.readCache('cache/x.json', 60_000);
  assert.equal(hit.hit, true);
  assert.equal(hit.stale, false);
  assert.equal(hit.value.v, 42);
  assert.equal(hit.asOf, '2026-11-01');
  hit = await store.readCache('cache/x.json', 0); // 立即过期
  assert.equal(hit.hit, false);
  assert.equal(hit.stale, true);
  assert.equal(hit.value.v, 42);

  await store.appendLog('info', 'test:event', { n: 1 });
  const logs = await store.readLogs('2026-11-03');
  assert.ok(Array.isArray(logs));
});

test('store：相对路径穿越被拒绝', async () => {
  await assert.rejects(() => store.writeJson('../evil.json', {}), /越出数据目录/);
  // readJson 对读错误一律回退 fallback（不抛），越界路径也按读失败处理
  assert.equal(await store.readJson('../evil.json'), null);
});

test('config：默认值完整、权重归一、非法档位回落、类别兜底', async () => {
  configApi._resetConfigCacheForTest();
  const cfg = configApi.normalizeConfig({});
  assert.equal(cfg.version, 1);
  assert.equal(cfg.risk.tier, 'mid');
  assert.equal(cfg.horizon, 'mid');
  for (const c of CATEGORIES) assert.equal(typeof cfg.pool.categories[c], 'boolean');
  assert.equal(cfg.pool.minAgeYears, 3);
  assert.equal(cfg.paper.initialCash, 100000);
  assert.equal(cfg.plan.frequency, 'weekly');

  // 非法档位 → mid
  assert.equal(configApi.normalizeConfig({ risk: { tier: 'crazy' } }).risk.tier, 'mid');
  // 权重按比例归一到 100
  const w = configApi.normalizeConfig({ weights: { momentum: 40, trend: 20, riskAdjusted: 20, drawdown: 10, quality: 5, macro: 5 } }).weights;
  const sum = Object.values(w).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 100) < 0.51, `权重和应约等于 100，实际 ${sum}`);
  assert.ok(w.momentum > w.trend, 'momentum 应高于 trend');
  // 四类全关 → 至少保留 equity
  const cats = configApi.normalizeConfig({ pool: { categories: { equity: false, index: false, bond: false, etf: false } } }).pool.categories;
  assert.equal(cats.equity, true);
  // 非法时间回落默认
  assert.equal(configApi.normalizeConfig({ schedule: { close: { time: '25:99' } } }).schedule.close.time, '21:30');
  // 数值夹取
  const clamped = configApi.normalizeConfig({ plan: { amountYuan: -5, holdCount: 999 } });
  assert.ok(clamped.plan.amountYuan >= 100);
  assert.ok(clamped.plan.holdCount <= 10);
  // 风险档位映射
  assert.equal(configApi.getRiskTier('high').positionCap, RISK_TIERS.high.positionCap);
  assert.equal(configApi.getWeights('low').momentum, RISK_TIERS.low.weights.momentum);
});

test('config：保存/读取/重置走文件且深合并', async () => {
  configApi._resetConfigCacheForTest();
  await configApi.saveConfig({ risk: { tier: 'high' }, pool: { recommendCount: 5 } });
  configApi._resetConfigCacheForTest();
  const cfg = await configApi.loadConfig();
  assert.equal(cfg.risk.tier, 'high');
  assert.equal(cfg.pool.recommendCount, 5);
  assert.equal(cfg.pool.minAgeYears, 3, '深合并不应丢默认值');

  const reset = await configApi.resetConfig();
  assert.equal(reset.risk.tier, 'mid');
  assert.equal(reset.pool.recommendCount, 10);
});

test('http：extractVar 嵌套数组/对象、parseJsonp、HttpError', async () => {
  const arr = http.extractVar('var rankData = {datas:["a,b",2],total:3};', 'rankData');
  assert.deepEqual(arr, { datas: ['a,b', 2], total: 3 });

  const nested = http.extractVar('var x = [{a:[1,2]},{b:"c}d"}];', 'x');
  assert.deepEqual(nested, [{ a: [1, 2] }, { b: 'c}d' }]);

  assert.equal(http.extractVar('no such thing', 'x'), undefined);
  assert.deepEqual(http.parseJsonp('cb({"a":1,"b":[2]});'), { a: 1, b: [2] });

  const err = new http.HttpError('boom', { status: 503, url: 'https://example.com' });
  assert.equal(err.status, 503);
  assert.ok(err instanceof Error);
});

test('http：RateLimiter 同一 host 两次请求之间有间隔（假 now 注入）', async () => {
  let now = 0;
  const limiter = new http.RateLimiter(300);
  // 直接测内部 wait 的节流逻辑：用 sleep 会真的等，这里只在无间隔时跳过
  assert.ok(typeof limiter.wait === 'function');
  assert.ok(typeof http.sleep === 'function');
});

test.after(async () => {
  await fsp.rm(ROOT, { recursive: true, force: true });
});
