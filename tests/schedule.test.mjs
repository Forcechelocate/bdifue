// 调度器单元测试：时间窗口、补跑、同一 tick 只跑一个任务、state_view。
// 不联网、不写真实数据目录（用临时 HAJIJIN_DATA_DIR）。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';

const ROOT = path.join(os.tmpdir(), `hajijin-sched-test-${process.pid}`);
process.env.HAJIJIN_DATA_DIR = ROOT;

const { Scheduler } = await import('../lib/schedule.mjs');

const BASE = Date.parse('2026-11-03T12:00:00+08:00'); // 周二 12:00 上海时间
const MIN = 60 * 1000;

function weekdayNext(date) {
  const d = new Date(`${date}T00:00:00Z`);
  for (let i = 0; i < 14; i++) {
    d.setUTCDate(d.getUTCDate() + 1);
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) return d.toISOString().slice(0, 10);
  }
  return date;
}

function makeScheduler({ now = BASE, trading = ['2026-11-03'], config = {}, intraday = async () => ({ summary: 'intraday-ok' }), close = async () => ({ summary: 'close-ok' }) } = {}) {
  const configObj = {
    schedule: {
      intraday: { enabled: true, time: '14:30' },
      close: { enabled: true, time: '21:30' },
      catchUpMinutes: 120,
      ...(config.schedule || {}),
    },
    ...config,
  };
  return new Scheduler({
    getConfig: async () => configObj,
    isTradingDay: async (d) => trading.includes(d),
    nextTradingDay: async (d) => weekdayNext(d),
    runIntraday: intraday,
    runClose: close,
    log: async () => {},
    now: () => now,
  });
}

test('nextRunFor：当天未到点返回当天，已过点返回下一个交易日', async () => {
  const s = makeScheduler();
  const jobs = await s._jobs();
  const close = jobs.find((j) => j.id === 'close');
  assert.deepEqual(await s.nextRunFor(close), { date: '2026-11-03', time: '21:30', ts: Date.parse('2026-11-03T21:30:00+08:00') });

  // 15:00 时盘中任务已过点 → 下一个交易日
  const s2 = makeScheduler({ now: Date.parse('2026-11-03T15:00:00+08:00') });
  const intraday = (await s2._jobs()).find((j) => j.id === 'intraday');
  const next = await s2.nextRunFor(intraday);
  assert.equal(next.date, '2026-11-04');
  assert.equal(next.time, '14:30');
});

test('nextRunFor：非交易日跳到下一个工作日', async () => {
  const s = makeScheduler({ now: Date.parse('2026-11-07T10:00:00+08:00'), trading: [] });
  const jobs = await s._jobs();
  const close = jobs.find((j) => j.id === 'close');
  const next = await s.nextRunFor(close);
  assert.equal(next.date, '2026-11-09', '周六应跳到周一');
});

test('tick：窗口内到点会执行一次，之后同一交易日不再执行', async () => {
  let intradayRuns = 0;
  const s = makeScheduler({
    now: BASE + 30 * MIN, // 12:30，盘中任务未到点
    intraday: async () => {
      intradayRuns += 1;
      return { summary: 'ok' };
    },
  });
  await s.tick(true);
  assert.equal(intradayRuns, 0, '未到 14:30 不应运行');

  // 14:35：落在 120 分钟补跑窗口内
  const s2 = makeScheduler({
    now: Date.parse('2026-11-03T14:35:00+08:00'),
    intraday: async () => {
      intradayRuns += 1;
      return { summary: 'ok' };
    },
  });
  await s2.tick(true);
  assert.equal(intradayRuns, 1);
  assert.equal(s2.state.lastRun.intraday, '2026-11-03');
  assert.equal(s2.state.lastResult.intraday.status, 'ok');
  assert.equal(s2.state.lastResult.intraday.reason, 'startup-catchup');

  await s2.tick();
  assert.equal(intradayRuns, 1, '当天已跑过不应重复');
});

test('tick：超过补跑窗口不执行，只记 missed', async () => {
  let runs = 0;
  const s = makeScheduler({
    now: Date.parse('2026-11-03T18:00:00+08:00'),
    intraday: async () => {
      runs += 1;
    },
  });
  await s.tick(true);
  assert.equal(runs, 0);
  assert.equal(s.state.lastResult.intraday.status, 'missed');
});

test('runNow：非交易日拒绝；交易日忽略时间窗口执行', async () => {
  const s = makeScheduler({ now: Date.parse('2026-11-03T09:00:00+08:00') });
  const close = await s.runNow('close');
  assert.equal(close.ok, true, '交易日 9:00 手动也允许（用户主动触发）');

  const s2 = makeScheduler({ now: Date.parse('2026-11-07T10:00:00+08:00'), trading: [] });
  const bad = await s2.runNow('close');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /不是交易日/);

  const unknown = await s.runNow('nope');
  assert.equal(unknown.ok, false);
});

test('state_view：任务列表/下次运行时间/错误字段齐全', async () => {
  const s = makeScheduler();
  const view = await s.state_view();
  assert.equal(view.startedAt, null);
  assert.ok(!view.running);
  assert.equal(view.jobs.length, 2);
  for (const job of view.jobs) {
    assert.ok(job.id && job.label && job.time && 'enabled' in job);
    assert.ok(job.nextRun && job.nextRun.date && job.nextRun.time);
  }
});

test.after(async () => {
  await fsp.rm(ROOT, { recursive: true, force: true });
});
