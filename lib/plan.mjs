// 哈基金 · 定投计划（§10.5）
//
// 契约：docs/contracts.md §10.5 ——
//   export function buildDcaPlan(advices, config) -> DcaPlan（同步返回普通对象）
//   export function explainPlan(plan) -> string（markdown）
//   export async function previewNextDate(config, calendar) -> 'YYYY-MM-DD'
//
// 口径：
//  - 两参调用必须同步返回普通对象（service.rebuildPool 直接同步取 plan.nextDates[0]，
//    不能返回 Promise）；如果第三个参数传了 { calendar }，则返回 Promise<DcaPlan>
//    用真实交易日历校准期次（这是对契约的扩展，已在回报里列给 Lead）。
//  - 期次：weekly/biweekly 按 plan.weekday（1~5）取严格晚于 today 的下一个该星期几，
//    之后 +7/+14 天；monthly 按 plan.monthDay（1~28）取严格晚于 today 的下月同日。
//    同步路径只跳过周末（节假日由 previewNextDate / calendar 校准）。
//  - 金额：每期金额向下取整到 10 元；单只起购额 ≥ max(100, plan.minBuyYuan)；
//    金额过小时从最低分标的开始减少只数，保证 Σ金额=每期总额、每只金额为 10 的倍数且 ≥ 起购额。
//  - 分配权重 = max(推荐指数−50, 5) 归一化，按最大余额法分配到 10 元单位。
//  - 只纳入 action 为 buy / hold / observe 的建议（observe 表示小额定投试水），
//    reduce / avoid 不纳入。

import { DISCLAIMER, CATEGORY_LABELS } from './constants.mjs';
import { normalizeConfig } from './config.mjs';
import { today as shanghaiToday } from './calendar.mjs';

const FREQUENCIES = ['weekly', 'biweekly', 'monthly'];
const FREQUENCY_LABELS = { weekly: '每周', biweekly: '每两周', monthly: '每月' };
const WEEKDAY_LABELS = { 1: '一', 2: '二', 3: '三', 4: '四', 5: '五' };
const ALLOWED_ACTIONS = ['buy', 'hold', 'observe'];

function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function isValidDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function parseDate(value) {
  if (!isValidDate(value)) return null;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt;
}

function formatDate(dt) {
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function addDays(date, n) {
  const dt = parseDate(date);
  if (!dt) return date;
  return formatDate(new Date(dt.getTime() + n * 86400e3));
}

function dayOfWeek(date) {
  const dt = parseDate(date);
  return dt ? dt.getUTCDay() : null; // 0=周日 … 6=周六
}

function makeDate(year, month, day) {
  return formatDate(new Date(Date.UTC(year, month - 1, day)));
}

function safeToday(calendar) {
  try {
    if (calendar && typeof calendar.today === 'function') {
      const value = calendar.today();
      if (isValidDate(value)) return value;
    }
  } catch {
    /* ignore */
  }
  try {
    const value = shanghaiToday();
    if (isValidDate(value)) return value;
  } catch {
    /* ignore */
  }
  return formatDate(new Date());
}

/** 计算未来 count 个定投期次（纯日期数学，跳过周末；节假日由 calendar 校准）。 */
export function nextDatesFor(config, todayDate, count = 8) {
  const cfg = config && typeof config === 'object' ? config : {};
  const planCfg = cfg.plan && typeof cfg.plan === 'object' ? cfg.plan : {};
  const n = Math.max(1, Math.round(toNum(count) ?? 8));
  const base = isValidDate(todayDate) ? todayDate : safeToday(null);
  const frequency = FREQUENCIES.includes(planCfg.frequency) ? planCfg.frequency : 'weekly';
  const weekday = clamp(Math.round(toNum(planCfg.weekday) ?? 1), 1, 5);
  const monthDay = clamp(Math.round(toNum(planCfg.monthDay) ?? 1), 1, 28);
  const dates = [];

  if (frequency === 'monthly') {
    const baseDt = parseDate(base);
    let year = baseDt.getUTCFullYear();
    let month = baseDt.getUTCMonth() + 1;
    let candidate = makeDate(year, month, monthDay);
    if (candidate <= base) {
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
      candidate = makeDate(year, month, monthDay);
    }
    while (dates.length < n) {
      dates.push(candidate);
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
      candidate = makeDate(year, month, monthDay);
    }
    return dates;
  }

  const step = frequency === 'biweekly' ? 14 : 7;
  const baseDow = dayOfWeek(base);
  let delta = (weekday % 7) - baseDow;
  if (delta <= 0) delta += 7;
  let cursor = addDays(base, delta);
  while (dates.length < n) {
    // 单步跳过周末（周一~周五的期次天然不会落在周末，这里只是防御）
    const dow = dayOfWeek(cursor);
    if (dow !== 0 && dow !== 6) dates.push(cursor);
    cursor = addDays(cursor, step);
  }
  return dates;
}

// ---------------------------------------------------------------------------
// 建议 → 计划条目
// ---------------------------------------------------------------------------

function normalizeAdvice(item) {
  if (!item || typeof item !== 'object') return null;
  const code = String(item.code ?? '').trim();
  if (!code) return null;
  const score = item.score;
  const total =
    toNum(typeof score === 'number' ? score : score?.total) ?? toNum(item.total) ?? 50;
  const action = typeof item.action === 'string' ? item.action : null;
  if (action && !ALLOWED_ACTIONS.includes(action)) return null;
  const minBuyYuan =
    toNum(item.plan?.minBuyYuan) ?? toNum(item.minBuyYuan) ?? toNum(item.plan?.minBuy) ?? null;
  return {
    code,
    name: String(item.name ?? code),
    category: item.category ?? null,
    total: clamp(total, 0, 100),
    reason: Array.isArray(item.reasons) && item.reasons.length ? String(item.reasons[0]) : '',
    minBuyYuan,
    action,
  };
}

function minBuyOf(item, cfg) {
  const raw = toNum(item.minBuyYuan) ?? toNum(cfg.pool?.minBuyYuan) ?? 100;
  return Math.max(100, Math.ceil(raw / 10) * 10);
}

function buildAllocations(chosen, totalAmount, cfg) {
  if (!chosen.length) return [];
  const totalUnits = Math.round(totalAmount / 10);
  const mins = chosen.map((item) => minBuyOf(item, cfg));
  const minUnits = mins.map((m) => Math.round(m / 10));
  const sumMinUnits = minUnits.reduce((s, v) => s + v, 0);

  // 金额连一只的起购额都不够：只买第一只，金额为总额（在 note 里提示）
  if (sumMinUnits > totalUnits) {
    return [
      {
        code: chosen[0].code,
        name: chosen[0].name,
        category: chosen[0].category,
        amountYuan: totalAmount,
        weightPct: 100,
        reason: reasonOf(chosen[0], 100),
        minBuyYuan: mins[0],
        shortfall: true,
      },
    ];
  }

  const remainingUnits = totalUnits - sumMinUnits;
  const weights = chosen.map((item) => Math.max(item.total - 50, 5));
  const weightSum = weights.reduce((s, v) => s + v, 0) || 1;
  const quotas = weights.map((w) => (remainingUnits * w) / weightSum);
  const floors = quotas.map((q) => Math.floor(q));
  let assigned = floors.reduce((s, v) => s + v, 0);
  const order = quotas
    .map((q, index) => ({ index, frac: q - floors[index] }))
    .sort((a, b) => (b.frac !== a.frac ? b.frac - a.frac : chosen[b.index].total - chosen[a.index].total));
  for (const item of order) {
    if (assigned >= remainingUnits) break;
    floors[item.index] += 1;
    assigned += 1;
  }
  let cursor = 0;
  while (assigned < remainingUnits) {
    floors[cursor % floors.length] += 1;
    assigned += 1;
    cursor += 1;
  }
  const units = minUnits.map((base, index) => base + floors[index]);
  const amounts = units.map((u) => u * 10);
  // 权重（保留 1 位，末项配平到 100）
  let pctSum = 0;
  const allocations = amounts.map((amount, index) => {
    const isLast = index === amounts.length - 1;
    const weightPct = isLast
      ? Math.round((100 - pctSum) * 10) / 10
      : Math.round((amount / totalAmount) * 1000) / 10;
    if (!isLast) pctSum += weightPct;
    return {
      code: chosen[index].code,
      name: chosen[index].name,
      category: chosen[index].category,
      amountYuan: amount,
      weightPct,
      reason: reasonOf(chosen[index], weightPct),
      minBuyYuan: mins[index],
    };
  });
  return allocations;
}

function reasonOf(item, weightPct) {
  const head = item.reason ? item.reason.slice(0, 60) : `推荐指数 ${Math.round(item.total)}`;
  return `${head}（定投权重 ${weightPct.toFixed(1)}%）`;
}

// ---------------------------------------------------------------------------
// buildDcaPlan
// ---------------------------------------------------------------------------

/**
 * 生成定投计划。
 * @param {Array} advices Advice[]（buildAdvice 输出）或 Recommendation[]
 * @param {object} config 完整配置
 * @param {object} [opts] {today?:'YYYY-MM-DD', calendar?}。传 calendar 时返回 Promise<DcaPlan>
 * @returns {object|Promise<object>} DcaPlan
 */
export function buildDcaPlan(advices, config = {}, opts = {}) {
  const cfg = normalizeConfig(config && typeof config === 'object' ? config : {});
  const planCfg = cfg.plan || {};
  const options = opts && typeof opts === 'object' ? opts : {};
  const todayDate = isValidDate(options.today) ? options.today : safeToday(options.calendar);
  const frequency = FREQUENCIES.includes(planCfg.frequency) ? planCfg.frequency : 'weekly';
  const holdCount = clamp(Math.round(toNum(planCfg.holdCount) ?? 3), 1, 10);
  const requestedAmount = Math.max(100, Math.round((toNum(planCfg.amountYuan) ?? 1000) / 10) * 10);

  let candidates = (Array.isArray(advices) ? advices : []).map(normalizeAdvice).filter(Boolean);
  candidates.sort((a, b) => (b.total !== a.total ? b.total - a.total : a.code.localeCompare(b.code)));
  const chosen = candidates.slice(0, holdCount);
  const trimmedCount = Math.max(0, candidates.length - chosen.length);

  // 金额过小时逐只减少标的
  let effectiveCount = chosen.length;
  while (
    effectiveCount > 1 &&
    chosen.slice(0, effectiveCount).reduce((sum, item) => sum + Math.round(minBuyOf(item, cfg) / 10), 0) * 10 >
      requestedAmount
  ) {
    effectiveCount -= 1;
  }
  const finalChosen = chosen.slice(0, effectiveCount);
  const allocations = buildAllocations(finalChosen, requestedAmount, cfg);
  const nextDates = nextDatesFor(cfg, todayDate, 8);

  const notes = [];
  if (!allocations.length) {
    notes.push('暂无符合条件的标的（需要 buy / hold / observe 状态的建议），本期暂不定投。');
  }
  if (effectiveCount < chosen.length) {
    notes.push(`本期金额不足以覆盖全部标的，已从最低分起减少到 ${effectiveCount} 只。`);
  }
  if (trimmedCount > 0) notes.push(`按 holdCount=${holdCount} 只分散，已从总分靠前标的中选取。`);
  if (allocations.some((a) => a.shortfall)) {
    notes.push('本期金额低于单只起购额，可累计到下期或提高单期金额。');
  }
  notes.push('定投不保证收益；遇节假日扣款顺延，实际以支付宝确认页为准。');

  const basePlan = {
    generatedAt: new Date().toISOString(),
    frequency,
    amountYuan: requestedAmount,
    allocations: allocations.map(({ shortfall, ...rest }) => rest),
    nextDates,
    nextDate: nextDates[0] ?? null,
    steps: buildSteps(frequency, planCfg, requestedAmount, allocations, cfg),
    note: notes.join(''),
    disclaimer: DISCLAIMER,
  };

  const calendar = options.calendar;
  if (calendar && typeof calendar === 'object') {
    return adjustPlanWithCalendar(basePlan, calendar);
  }
  return basePlan;
}

async function adjustPlanWithCalendar(plan, calendar) {
  const dates = [];
  for (const nominal of plan.nextDates) {
    let target = nominal;
    try {
      if (typeof calendar.isTradingDay === 'function') {
        let guard = 0;
        while (!(await calendar.isTradingDay(target)) && guard < 15) {
          target = await calendar.nextTradingDay(target);
          guard += 1;
        }
      } else if (typeof calendar.isWeekend === 'function' && calendar.isWeekend(target)) {
        target = addDays(target, 1);
      }
    } catch {
      // 日历不可用时保留纯日期估计
    }
    while (dates.includes(target)) target = addDays(target, 1);
    dates.push(target);
  }
  return { ...plan, nextDates: dates, nextDate: dates[0] ?? null };
}

function buildSteps(frequency, planCfg, amountYuan, allocations, cfg) {
  const label = FREQUENCY_LABELS[frequency] || '每周';
  const perPeriod = allocations.reduce((sum, a) => sum + a.amountYuan, 0);
  const periods = allocations.length;
  const totalText = allocations.length ? `¥${perPeriod}` : `¥${amountYuan}`;
  return [
    `支付宝 → 理财 → 基金 → 定投专区（或目标基金页「定投」），按下方清单逐个设置${label}定投。`,
    `扣款日建议选交易日 15:00 前；15:00 后顺延到下一交易日，份额 T+1 才可见。`,
    `每期合计约 ${totalText}，分配给 ${periods || 0} 只标的；可一次设置多笔定投，保持金额与清单一致。`,
    `定投不保证盈利，短期浮亏属正常，建议至少坚持 6~12 期；持有不满 7 天赎回费 1.5%。`,
    `遇法定节假日扣款自动顺延，实际扣款日与确认净值以支付宝页面为准。`,
    `本插件只生成计划，不自动执行、不自动记账；请自行核对金额与风险承受能力。`,
  ];
}

// ---------------------------------------------------------------------------
// explainPlan / previewNextDate
// ---------------------------------------------------------------------------

function fmtMoney(value) {
  const n = toNum(value);
  if (n === null) return '0';
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

/** 定投计划 → markdown（给 UI/工具展示）。 */
export function explainPlan(plan = {}) {
  const p = plan && typeof plan === 'object' ? plan : {};
  const allocations = Array.isArray(p.allocations) ? p.allocations : [];
  const nextDates = Array.isArray(p.nextDates) ? p.nextDates.filter(isValidDate) : [];
  const lines = [];
  lines.push('# 定投计划');
  lines.push('');
  lines.push(`- 频率：${FREQUENCY_LABELS[p.frequency] || '每周'}`);
  lines.push(`- 每期金额：¥${fmtMoney(p.amountYuan)}`);
  if (nextDates.length) lines.push(`- 下一期：${nextDates[0]}`);
  lines.push(`- 分配标的：${allocations.length} 只`);
  lines.push('');
  if (allocations.length) {
    lines.push('## 本期分配');
    lines.push('');
    lines.push('| 代码 | 名称 | 类别 | 金额 | 权重 | 说明 |');
    lines.push('| --- | --- | --- | ---: | ---: | --- |');
    for (const a of allocations) {
      const cat = CATEGORY_LABELS[a.category] || a.category || '—';
      const pct = toNum(a.weightPct);
      lines.push(
        `| ${a.code ?? '—'} | ${a.name ?? '—'} | ${cat} | ¥${fmtMoney(a.amountYuan)} | ${pct === null ? '—' : pct.toFixed(1)}% | ${a.reason ?? '—'} |`,
      );
    }
  } else {
    lines.push('本期没有符合条件的标的，暂不设定投。');
  }
  lines.push('');
  if (nextDates.length) {
    lines.push('## 计划期次');
    lines.push('');
    for (const date of nextDates) lines.push(`- ${date}`);
    lines.push('');
  }
  const steps = Array.isArray(p.steps) ? p.steps : [];
  if (steps.length) {
    lines.push('## 操作步骤');
    lines.push('');
    steps.forEach((step, index) => lines.push(`${index + 1}. ${step}`));
    lines.push('');
  }
  if (p.note) {
    lines.push(`> ${p.note}`);
    lines.push('');
  }
  lines.push(p.disclaimer || DISCLAIMER);
  lines.push('');
  return lines.join('\n');
}

/** 下一个定投交易日（按当前配置 + 交易日历校准）。 */
export async function previewNextDate(config = {}, calendar = {}) {
  const cfg = normalizeConfig(config && typeof config === 'object' ? config : {});
  const cal = calendar && typeof calendar === 'object' ? calendar : {};
  const todayDate = safeToday(cal);
  let target = nextDatesFor(cfg, todayDate, 1)[0];
  try {
    if (typeof cal.isTradingDay === 'function') {
      let guard = 0;
      while (!(await cal.isTradingDay(target)) && guard < 15) {
        if (typeof cal.nextTradingDay !== 'function') break;
        target = await cal.nextTradingDay(target);
        guard += 1;
      }
    }
  } catch {
    // 日历失败时回退到纯日期估计
  }
  return target;
}

export default { buildDcaPlan, explainPlan, previewNextDate };
