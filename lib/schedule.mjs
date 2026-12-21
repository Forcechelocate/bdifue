// 哈基金 · 插件内置调度器
// 只在 DSH 进程存活时运行；tick 每 60s 检查一次。
// 支持的默认任务：
//   intraday 交易日 14:30 盘中快照（ETF/指数行情，只记录）
//   close    交易日 21:30 收盘作业（净值→基金池→模拟盘估值→当日复盘）
// 错过窗口：启动/恢复时若距计划时间 ≤ catchUpMinutes 则补跑。

import { readJson, writeJson, appendLog } from './store.mjs';
import { shanghaiClock } from './calendar.mjs';

const TICK_MS = 60 * 1000;
const STATE_REL = 'cache/schedule-state.json';

function pad(n) {
  return String(n).padStart(2, '0');
}

function dateOf(clock) {
  return clock.date;
}

function minutesOf(clock) {
  return clock.minutes;
}

function parseTime(time) {
  const [hh, mm] = String(time || '00:00').split(':').map(Number);
  return { hh: hh || 0, mm: mm || 0, minutes: (hh || 0) * 60 + (mm || 0) };
}

function datePlusDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export class Scheduler {
  /**
   * @param {{
   *   getConfig: () => Promise<any>,
   *   isTradingDay: (date: string) => Promise<boolean>,
   *   nextTradingDay: (date: string) => Promise<string>,
   *   runIntraday: () => Promise<any>,
   *   runClose: () => Promise<any>,
   *   log?: (level: string, event: string, extra?: object) => Promise<void>,
   *   now?: () => number,
   *   tickMs?: number,
   * }} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.timer = null;
    this.state = { lastRun: {}, lastResult: {}, running: null, lastError: null };
    this.startedAt = null;
    this.tickMs = deps.tickMs || TICK_MS;
    this.now = deps.now || (() => Date.now());
    this._busy = false;
  }

  async _log(level, event, extra = {}) {
    try {
      if (this.deps.log) await this.deps.log(level, event, extra);
      else await appendLog(level, event, extra);
    } catch {
      /* 忽略日志错误 */
    }
  }

  async _loadState() {
    const saved = await readJson(STATE_REL, null);
    if (saved && typeof saved === 'object') {
      this.state = {
        lastRun: saved.lastRun || {},
        lastResult: saved.lastResult || {},
        running: saved.running || null,
        lastError: saved.lastError || null,
      };
    }
  }

  async _saveState() {
    this.state.running = this.state.running || null;
    await writeJson(STATE_REL, this.state);
  }

  async start() {
    if (this.timer) return;
    this.startedAt = this.now();
    await this._loadState();
    // 上次进程崩溃时可能残留 running 标记
    if (this.state.running) {
      await this._log('warn', 'schedule:stale-running-cleared', { jobId: this.state.running });
      this.state.running = null;
      await this._saveState();
    }
    this.timer = setInterval(() => {
      this.tick().catch((err) => this._log('error', 'schedule:tick-failed', { error: err.message }));
    }, this.tickMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
    // 启动补跑放后台：插件激活不能被一次重任务（重建基金池/复盘）阻塞
    this.tick(true).catch((err) => this._log('error', 'schedule:catchup-failed', { error: err.message }));
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async _jobs() {
    const cfg = await this.deps.getConfig();
    const sch = cfg.schedule || {};
    return [
      {
        id: 'intraday',
        label: '盘中快照（ETF/指数）',
        enabled: sch.intraday?.enabled !== false,
        time: sch.intraday?.time || '14:30',
        tradingOnly: true,
        run: () => this.deps.runIntraday(),
      },
      {
        id: 'close',
        label: '收盘作业（净值/池子/估值/复盘）',
        enabled: sch.close?.enabled !== false,
        time: sch.close?.time || '21:30',
        tradingOnly: true,
        run: () => this.deps.runClose(),
      },
    ].map((j) => ({ ...j, ...parseTime(j.time) }));
  }

  /** 计算 job 的下一次计划时间（上海时区），返回 {date, time, ts} */
  async nextRunFor(job) {
    const now = this.now();
    const clock = shanghaiClock(now);
    const todayTrading = await this.deps.isTradingDay(clock.date);
    const ranToday = this.state.lastRun[job.id] === clock.date;
    const nowMinutes = minutesOf(clock);

    if (todayTrading && !ranToday && nowMinutes < job.minutes) {
      return { date: clock.date, time: `${pad(job.hh)}:${pad(job.mm)}`, ts: this._ts(clock.date, job) };
    }
    // 未来交易日：日历缓存只到「今天」，不能要求 isTradingDay(未来日期) 为真。
    // nextTradingDay 对超出日历范围的日子按工作日兜底，足以用于展示；实际触发仍由 _due 的 isTradingDay 把关。
    let date = clock.date;
    for (let i = 0; i < 14; i++) {
      const next = await this.deps.nextTradingDay(date);
      if (!next || next === date) break;
      date = next;
      if (i === 0 || (await this.deps.isTradingDay(date))) {
        return { date, time: `${pad(job.hh)}:${pad(job.mm)}`, ts: this._ts(date, job) };
      }
    }
    return { date: null, time: `${pad(job.hh)}:${pad(job.mm)}`, ts: null };
  }

  _ts(date, job) {
    return new Date(`${date}T${pad(job.hh)}:${pad(job.mm)}:00+08:00`).getTime();
  }

  /** 判断某任务此刻是否应该触发 */
  async _due(job) {
    if (!job.enabled) return { due: false, reason: 'disabled' };
    const now = this.now();
    const clock = shanghaiClock(now);
    if (!(await this.deps.isTradingDay(clock.date))) return { due: false, reason: 'not-trading-day' };
    if (this.state.lastRun[job.id] === clock.date) return { due: false, reason: 'already-ran' };
    const lateMs = now - this._ts(clock.date, job);
    if (lateMs < 0) return { due: false, reason: 'not-yet' };
    const cfg = await this.deps.getConfig();
    const windowMs = (cfg.schedule?.catchUpMinutes ?? 120) * 60e3;
    if (lateMs > windowMs) return { due: false, reason: 'missed', lateMs };
    return { due: true, lateMs };
  }

  async tick(startup = false) {
    if (this._busy) return;
    this._busy = true;
    try {
      const jobs = await this._jobs();
      for (const job of jobs) {
        const due = await this._due(job);
        if (!due.due) {
          if (startup && due.reason === 'missed') {
            await this._log('warn', 'schedule:missed-window', { jobId: job.id, lateMs: due.lateMs });
            this.state.lastResult[job.id] = { status: 'missed', at: this.now(), lateMs: due.lateMs };
          }
          continue;
        }
        await this._execute(job, { reason: startup ? 'startup-catchup' : 'scheduled' });
        break; // 同一 tick 只跑一个任务，避免并发抓取
      }
      await this._saveState();
    } finally {
      this._busy = false;
    }
  }

  async _execute(job, { reason }) {
    const clock = shanghaiClock(this.now());
    if (this.state.running) {
      await this._log('warn', 'schedule:skip-busy', { jobId: job.id, running: this.state.running });
      return { ok: false, error: '另一个任务正在运行' };
    }
    this.state.running = job.id;
    await this._saveState();
    await this._log('info', 'schedule:start', { jobId: job.id, reason });
    const started = this.now();
    try {
      const result = await job.run();
      this.state.lastRun[job.id] = clock.date;
      this.state.lastResult[job.id] = {
        status: 'ok',
        at: this.now(),
        ms: this.now() - started,
        reason,
        summary: result?.summary || null,
      };
      this.state.lastError = null;
      await this._log('info', 'schedule:done', { jobId: job.id, ms: this.now() - started });
      return { ok: true, result };
    } catch (err) {
      this.state.lastError = { jobId: job.id, message: err.message, at: this.now() };
      this.state.lastResult[job.id] = { status: 'error', at: this.now(), message: err.message, reason };
      await this._log('error', 'schedule:failed', { jobId: job.id, error: err.message });
      return { ok: false, error: err.message };
    } finally {
      this.state.running = null;
      await this._saveState();
    }
  }

  /** 手动立即运行（忽略时间窗口，但仍遵守交易日/开关判断） */
  async runNow(jobId) {
    const jobs = await this._jobs();
    const job = jobs.find((j) => j.id === jobId);
    if (!job) return { ok: false, error: `未知任务：${jobId}` };
    const clock = shanghaiClock(this.now());
    if (!(await this.deps.isTradingDay(clock.date))) {
      return { ok: false, error: '今天不是交易日（可用强制模式刷新数据）' };
    }
    return this._execute(job, { reason: 'manual' });
  }

  /** 启动补跑：只处理窗口内错过的任务（tick(true) 已覆盖） */
  async runCatchUp() {
    await this.tick(true);
    return this.state();
  }

  /** 契约别名（docs/contracts.md §12） */
  state() {
    return this.state_view();
  }

  async state_view() {
    const jobs = await this._jobs();
    const rows = [];
    for (const job of jobs) {
      const next = job.enabled ? await this.nextRunFor(job) : null;
      rows.push({
        id: job.id,
        label: job.label,
        enabled: job.enabled,
        time: job.time,
        lastRun: this.state.lastRun[job.id] || null,
        lastResult: this.state.lastResult[job.id] || null,
        nextRun: next ? { date: next.date, time: next.time } : null,
      });
    }
    return {
      running: this.state.running,
      startedAt: this.startedAt,
      lastError: this.state.lastError,
      jobs: rows,
    };
  }
}

export function createScheduler(deps) {
  return new Scheduler(deps);
}
