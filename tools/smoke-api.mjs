#!/usr/bin/env node
// 哈基金 API 冒烟测试：对运行中的 DSH Web 服务发请求，验证路由/信封/核心字段。
// 用法：node tools/smoke-api.mjs [--strict] [--base http://127.0.0.1:63332]
//   --strict  数据端点返回 503（核心模块未就绪）也视为失败
// 退出码：0 全部通过（或在非 strict 模式下只有数据端点 warn）；1 有失败。
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    base: { type: 'string', default: process.env.DSH_WEB_ORIGIN || 'http://127.0.0.1:63332' },
    strict: { type: 'boolean', default: false },
  },
});

const BASE = values.base.replace(/\/$/, '');
const STRICT = values.strict;
const API = `${BASE}/api/hajijin`;
let pass = 0;
let fail = 0;
let warn = 0;

function ok(name, extra = '') {
  pass += 1;
  console.log(`[OK]   ${name}${extra ? ' ' + extra : ''}`);
}
function bad(name, detail) {
  fail += 1;
  console.log(`[FAIL] ${name} ${detail}`);
}
function skip(name, detail) {
  warn += 1;
  console.log(`[WARN] ${name} ${detail}`);
}

async function req(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { __raw: text.slice(0, 300) };
  }
  return { status: res.status, json };
}

function assertEnvelope(name, r) {
  if (r.status !== 200 || !r.json || r.json.ok !== true) {
    bad(name, `HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
    return false;
  }
  ok(name, `HTTP 200`);
  return true;
}

// 数据端点：核心模块未就绪时返回 503 {ok:false,error:{code:'unavailable'}}，非 strict 模式记 WARN。
async function dataRoute(name, path, check) {
  const r = await req('GET', path);
  if (r.status === 503 && !STRICT) {
    skip(name, `核心模块未就绪：${JSON.stringify(r.json?.error || {}).slice(0, 160)}`);
    return r;
  }
  if (!assertEnvelope(name, r)) return r;
  try {
    check?.(r.json.data);
  } catch (err) {
    bad(name + '·字段', err.message);
  }
  return r;
}

console.log(`哈基金 API 冒烟 — ${API}${STRICT ? '（strict）' : ''}\n`);

// 1. 健康检查
const health = await req('GET', '/health');
if (assertEnvelope('GET /health', health)) {
  const d = health.json.data;
  if (d.version) ok('health.version', d.version);
  else bad('health.version', '缺失');
  if (d.dataDir) ok('health.dataDir', d.dataDir);
  else bad('health.dataDir', '缺失');
  console.log(`       模块就绪：${d.modules ? '是' : '否'}${d.modulesError ? ' — ' + String(d.modulesError).slice(0, 120) : ''}`);
  if (!d.modules && !STRICT) warn += 1;
}

// 2. 状态
const status = await dataRoute('GET /status', '/status', (d) => {
  for (const key of ['version', 'configSummary', 'pool', 'paper', 'schedule']) {
    if (!(key in d)) throw new Error(`缺少字段 ${key}`);
  }
  if (!d.configSummary?.riskTier) throw new Error('configSummary.riskTier 缺失');
  if (!Array.isArray(d.schedule?.jobs) || d.schedule.jobs.length !== 2) throw new Error('schedule.jobs 应有两个任务');
  for (const j of d.schedule.jobs) {
    if (!j.id || !j.time) throw new Error('schedule job 缺 id/time');
  }
});

// 3. 配置
await dataRoute('GET /config', '/config', (d) => {
  if (!d.risk?.tier) throw new Error('risk.tier 缺失');
  if (!d.weights || typeof d.weights !== 'object') throw new Error('weights 缺失');
  const sum = Object.values(d.weights).reduce((a, b) => a + Number(b || 0), 0);
  if (Math.abs(sum - 100) > 1) throw new Error(`weights 合计 ${sum} ≠ 100`);
  if (!d.pool?.categories) throw new Error('pool.categories 缺失');
});

// 4. 调度
await dataRoute('GET /schedule', '/schedule', (d) => {
  if (!Array.isArray(d.jobs) || d.jobs.length !== 2) throw new Error('jobs 应为 2 个');
});

// 5. 宏观 / 基金池 / 推荐 / 计划
await dataRoute('GET /macro', '/macro');
await dataRoute('GET /pool', '/pool?limit=5', (d) => {
  if (!Array.isArray(d.rows)) throw new Error('rows 不是数组');
});
await dataRoute('GET /recommend', '/recommend?count=3', (d) => {
  if (!Array.isArray(d.rows)) throw new Error('rows 不是数组');
});
await dataRoute('GET /plan', '/plan');

// 6. 模拟盘
await dataRoute('GET /paper/accounts', '/paper/accounts', (d) => {
  if (!Array.isArray(d.accounts)) throw new Error('accounts 不是数组');
});
const accounts = await req('GET', '/paper/accounts');
const firstId = accounts.json?.data?.accounts?.[0]?.id;
if (firstId) {
  await dataRoute('GET /paper/portfolio', `/paper/portfolio?accountId=${encodeURIComponent(firstId)}`);
  await dataRoute('GET /paper/metrics', `/paper/metrics?accountId=${encodeURIComponent(firstId)}`);
  await dataRoute('GET /paper/transactions', `/paper/transactions?accountId=${encodeURIComponent(firstId)}&limit=10`);
} else {
  skip('模拟盘账户', '尚无账户（可在 UI 或 hajijin_paper createAccount 创建）');
}

// 7. 复盘列表
await dataRoute('GET /reports', '/reports?type=daily', (d) => {
  if (!Array.isArray(d.rows)) throw new Error('rows 不是数组');
});

// 8. 错误处理：未知路由 404、未知基金 404
const nf = await req('GET', '/no-such-route');
if (nf.status === 404) ok('未知路由 404');
else bad('未知路由 404', `实际 HTTP ${nf.status}`);
const miss = await req('GET', '/fund/999999');
if (miss.status === 404 || miss.status === 503) ok(`未知基金 ${miss.status}`);
else bad('未知基金', `实际 HTTP ${miss.status}`);

console.log(`\n结果：${pass} 通过 / ${fail} 失败 / ${warn} 警告`);
process.exit(fail > 0 ? 1 : 0);
