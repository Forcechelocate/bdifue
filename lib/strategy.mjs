// 哈基金 · 建议（纯函数）
//
// 契约：docs/contracts.md §10 ——
//   actionFromScore(score, context, config) -> 'observe'|'buy'|'hold'|'reduce'|'avoid'
//   buildAdvice(rec, config, context={holdings:[]}) -> Advice
//
// 动作阈值（写死在 actionFromScore，测试覆盖边界）：
//   total ≥ 80                  → buy（分批买入）
//   65 ≤ total < 80 + 已持有     → hold（继续持有）；未持有 → observe（观察等待）
//   50 ≤ total < 65             → observe
//   total < 50 + 已持有          → reduce（减仓）；未持有 → avoid（回避）
//   叠加降级：跌破 MA60 再降一级（buy→observe，hold→observe，observe→avoid）；
//            宏观紧缩时权益类 buy→observe。
//
// 仓位：positionPct = 风险档位 positionCap × 分数系数（分数越高越接近上限），
//       只对 buy / hold / reduce 有意义；observe/avoid 为 0。
// 止损：默认 drawdown 型（风险档位 stopLoss）；已跌破 MA60 时改用 ma 型同样阈值复核。
// 文案：只给操作步骤与风险提示，不出现「保证/稳赚/保本」等承诺性措辞。

import { ACTIONS, DISCLAIMER } from './constants.mjs';
import { getRiskTier } from './config.mjs';

const ACTION_ORDER = ['avoid', 'observe', 'hold', 'reduce', 'buy'];

function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function round1(v) {
  const n = toNum(v);
  return n === null ? null : Math.round(n * 10) / 10;
}

function round2(v) {
  const n = toNum(v);
  return n === null ? null : Math.round(n * 100) / 100;
}

function fmtPct(v, digits = 1) {
  const n = toNum(v);
  return n === null ? '—' : `${(n * 100).toFixed(digits)}%`;
}

function fmtScore(v) {
  const n = toNum(v);
  return n === null ? '—' : Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function labelOf(action) {
  return ACTIONS[action]?.label || action;
}

/** 从 rec / scoreResult 上取总分。 */
function totalOf(rec) {
  if (typeof rec === 'number') return rec;
  if (!rec || typeof rec !== 'object') return null;
  const byScore = rec.score;
  if (typeof byScore === 'number') return byScore;
  if (byScore && typeof byScore === 'object') {
    const t = toNum(byScore.total);
    if (t !== null) return t;
  }
  return toNum(rec.total);
}

/** 基础动作（不含趋势/宏观降级）。 */
function baseAction(total, holding) {
  if (total >= 80) return 'buy';
  if (total >= 65) return holding ? 'hold' : 'observe';
  if (total >= 50) return 'observe';
  return holding ? 'reduce' : 'avoid';
}

/** 降一级：buy→observe（不鼓励加仓）、hold→observe（先观察）、observe→avoid。 */
function downgrade(action) {
  const order = ['avoid', 'observe', 'hold', 'buy'];
  const idx = order.indexOf(action);
  if (action === 'reduce') return 'avoid';
  if (idx <= 0) return 'avoid';
  if (order[idx - 1] === 'hold' && action === 'buy') return 'observe';
  return order[idx - 1];
}

/**
 * 由评分 + 上下文（是否持仓 / 指标 / 宏观）给出动作。
 * context = {holding?:boolean, indicators?, macro?, category?}
 */
export function actionFromScore(score, context = {}, config = {}) {
  const total = clamp(toNum(score) ?? 0, 0, 100);
  const ctx = context && typeof context === 'object' ? context : {};
  const holding = Boolean(ctx.holding);
  let action = baseAction(total, holding);
  const indicators = ctx.indicators || null;
  const macro = ctx.macro || config?.macro || null;
  const category = ctx.category || 'equity';

  // 趋势降级：跌破 MA60（数据缺失时不动）
  if (indicators?.ma?.aboveMa60 === false) action = downgrade(action);

  // 宏观逆风：紧缩环境下权益类再降一级（仅从 buy 降）
  if (
    macro?.state === 'tightening' &&
    ['equity', 'index', 'etf'].includes(category) &&
    action === 'buy'
  ) {
    action = 'observe';
  }
  return action;
}

/** 根据动作与分数给参考仓位（小数，0.35 = 35%）。 */
function positionFor(action, total, holding, cap) {
  const currentPct =
    holding && toNum(holding.weightPct) !== null
      ? toNum(holding.weightPct) / 100
      : holding && toNum(holding.positionPct) !== null
        ? toNum(holding.positionPct)
        : null;
  const factor = clamp((total - 70) / 25, 0.25, 1);
  if (action === 'buy') return round2(cap * factor);
  if (action === 'hold') return round2(currentPct ?? cap * 0.5);
  if (action === 'reduce') return round2((currentPct ?? cap * 0.5) * 0.5);
  return 0;
}

function buildRisks(rec, indicators, macro, action) {
  const risks = [];
  const vol = toNum(indicators?.risk?.vol);
  const max60 = toNum(indicators?.drawdown?.max60);
  if (vol !== null) risks.push(`近 60 日年化波动约 ${fmtPct(vol)}，净值可能明显波动`);
  if (max60 !== null) risks.push(`近 60 日最大回撤 ${fmtPct(max60)}，回撤可能继续扩大`);
  if (rec.category === 'etf') {
    risks.push('场内 ETF 有折溢价与流动性风险，佣金最低 ¥5/笔');
  } else {
    risks.push('场外基金持有不满 7 天赎回费 1.5%，短线卖出成本高');
  }
  if (macro?.state === 'tightening') risks.push('宏观偏紧缩，权益类可能逆风');
  if (!indicators) risks.push('缺少足够的净值历史，指标与结论的置信度下降');
  if (!rec.fees && rec.category !== 'etf') risks.push('费率信息不完整，实际申购费以销售平台为准');
  risks.push('以上为程序化参考，不构成投资建议，亏损自负');
  return risks.slice(0, 6);
}

function buildSteps(rec, action, batches, amountPerBatchYuan, capPct, stopLossPct) {
  const code = String(rec.code ?? '');
  const name = String(rec.name ?? code);
  const isEtf = rec.category === 'etf';
  const batchLine =
    action === 'buy'
      ? `建议分 ${batches} 批买入，每批约 ¥${amountPerBatchYuan}；累计参考仓位不超过 ${capPct}%（定投可摊平成本）。`
      : action === 'hold'
        ? `已有持仓可继续持有，暂不追加；若净值跌破止损线再复核。`
        : `暂不新增买入；先放入观察清单，等评分回到 65 以上再考虑。`;
  if (isEtf) {
    return [
      `证券账户 → 场内基金 → 输入代码「${code}」（${name}），以限价委托买入，注意盘口价差。`,
      `场内 ETF 15:00 前成交，T+1 可卖出；佣金约万 2.5、单笔最低 ¥5。`,
      batchLine,
      `ETF 可能存在折溢价与流动性风险，成交额过低时避免大额买入。`,
      `参考止损：价格自成本回撤 ${fmtPct(stopLossPct)} 或跌破 MA60 时复核/减仓；本内容不构成投资建议。`,
    ];
  }
  return [
    `支付宝 → 理财 → 基金 → 搜索代码「${code}」（${name}），核对基金全称与代码一致。`,
    `交易日 15:00 前提交申购按当日净值确认，15:00 后顺延到下一交易日；份额 T+1 才可见。`,
    batchLine,
    `申购费按平台折扣估算，持有不满 7 天赎回费 1.5%，非必要不要短线卖出。`,
    `参考止损：净值自买入成本回撤 ${fmtPct(stopLossPct)} 或跌破 MA60 时复核/减仓；本内容不构成投资建议。`,
  ];
}

/**
 * 生成单只基金的操作建议。
 * rec 可以是 rankAndPick 的 Recommendation（score 为对象），也可能是已拼好 score 的 PoolEntry。
 * context = {holdings?: [{code, weightPct?}], macro?, indicators?}
 */
export function buildAdvice(rec, config = {}, context = {}) {
  const source = rec && typeof rec === 'object' ? rec : {};
  const cfg = config && typeof config === 'object' ? config : {};
  const ctx = context && typeof context === 'object' ? context : {};
  const holdings = Array.isArray(ctx.holdings)
    ? ctx.holdings
    : Array.isArray(ctx.portfolio?.positions)
      ? ctx.portfolio.positions
      : [];
  const code = String(source.code ?? '');
  const name = String(source.name ?? (code || '—'));
  const category = source.category || null;
  const indicators = source.indicators || ctx.indicators || null;
  const macro = ctx.macro || cfg.macro || null;
  const holding = holdings.find((h) => String(h?.code ?? '') === code) || null;
  const tier = getRiskTier(cfg.risk?.tier ?? cfg.riskTier);
  // 仓位口径：组合层给了目标权重就用它；否则按"推荐数"折算单只上限
  // （10 只 → 单只最多 15%），再受风险档位的总仓位上限约束。
  // 旧逻辑直接用档位上限（high = 90%），对单只基金没有意义。
  const tierCap = toNum(tier.positionCap) ?? 0.6;
  const count = Math.max(1, Math.round(toNum(config?.pool?.recommendCount) ?? 10));
  const perFundCap = Math.min(tierCap, Math.max(0.05, 1.5 / count));
  const cap = toNum(ctx?.weight) ?? perFundCap;
  const capPct = Math.round(cap * 100);
  const stopLossPct = toNum(tier.stopLoss) ?? 0.09;

  const total = clamp(toNum(totalOf(source)) ?? 0, 0, 100);
  const rawScore = source.score && typeof source.score === 'object' ? source.score : null;
  const base = baseAction(total, Boolean(holding));
  const action = actionFromScore(total, {
    holding: Boolean(holding),
    indicators,
    macro,
    category,
  }, cfg);

  // 置信度：分数离 50 越远越有把握；信号与结论一致加分；缺指标扣分
  let confidence = 50 + Math.abs(total - 50) * 0.8;
  const bullish = action === 'buy' || action === 'hold';
  const bearish = action === 'avoid' || action === 'reduce';
  if (bullish && indicators?.ma?.aboveMa60 === true) confidence += 5;
  if (bullish && (indicators?.macd?.state === 'bull' || indicators?.macd?.state === 'crossUp')) confidence += 5;
  if (bearish && indicators?.ma?.aboveMa60 === false) confidence += 5;
  if (!indicators) confidence -= 15;
  if (action === 'observe') confidence -= 5;
  confidence = Math.round(clamp(confidence, 20, 95));

  const positionPct = positionFor(action, total, holding, cap);
  const isBuy = action === 'buy';
  const batches = isBuy ? (total >= 88 ? 1 : total >= 84 ? 2 : 3) : 1;
  const minBuyYuan = Math.max(1, Math.round(toNum(source.minBuyYuan) ?? toNum(cfg.pool?.minBuyYuan) ?? 100));
  const perPeriod = toNum(cfg.plan?.amountYuan) ?? 1000;
  const holdCount = Math.max(1, Math.round(toNum(cfg.plan?.holdCount) ?? 3));
  const amountPerBatchYuan = isBuy
    ? Math.max(minBuyYuan, Math.round(perPeriod / holdCount / batches / 10) * 10)
    : 0;

  const belowMa60 = indicators?.ma?.aboveMa60 === false;
  const stopLoss = {
    type: belowMa60 ? 'ma' : 'drawdown',
    value: stopLossPct,
    note: belowMa60
      ? `已跌破 MA60：以 MA60 为复核线，净值自成本回撤超过 ${fmtPct(stopLossPct)} 时减仓。`
      : `净值自买入成本回撤 ${fmtPct(stopLossPct)} 时复核/减仓；跌破 MA60 先降一级仓位。`,
  };

  const reasons = [];
  if (Array.isArray(rawScore?.reasons)) reasons.push(...rawScore.reasons.slice(0, 3));
  else if (Array.isArray(source.reasons)) reasons.push(...source.reasons.slice(0, 3));
  const downgradeReasons = [];
  if (belowMa60) downgradeReasons.push('跌破 MA60');
  if (macro?.state === 'tightening' && ['equity', 'index', 'etf'].includes(category || 'equity')) {
    downgradeReasons.push('宏观紧缩逆风');
  }
  reasons.push(
    `推荐指数 ${fmtScore(total)}，按阈值给出「${labelOf(action)}」` +
      (downgradeReasons.length ? `（已因${downgradeReasons.join('、')}降级）` : ''),
  );
  if (!indicators) reasons.push('缺少净值指标数据，动作以评分与配置为准，置信度偏低');

  const summary =
    `${name}（${code || '—'}）推荐指数 ${fmtScore(total)}，建议${labelOf(action)}；` +
    `参考仓位 ${Math.round(positionPct * 100)}%` +
    (isBuy ? `，分 ${batches} 批、每批约 ¥${amountPerBatchYuan}。` : '。');

  return {
    code,
    name,
    category,
    score: round1(total),
    action,
    confidence,
    reasons: reasons.slice(0, 6),
    risks: buildRisks(source, indicators, macro, action),
    plan: { batches, amountPerBatchYuan, minBuyYuan, positionCapPct: capPct },
    stopLoss,
    steps: buildSteps(source, action, batches, amountPerBatchYuan, capPct, stopLossPct),
    positionPct,
    stopLossPct,
    summary,
    disclaimer: DISCLAIMER,
  };
}

export default { buildAdvice, actionFromScore };
