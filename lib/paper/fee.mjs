// 哈基金 · 模拟盘费用计算（纯函数、无 I/O）
//
// 口径贴近支付宝场外基金（docs/framework-v0.1.md §5.3）：
//   · 申购费：折后费率 = 原费率 × 折扣（默认 1 折），fee = max(金额 × 折后费率, minFee)。
//     calcBuyFee 的 amount 是「申购金额（毛额，含费）」，netAmount = amount - fee，
//     真实份额按 netAmount / 确认净值 折算；账本 ledger.mjs 的买入记账口径见其文件头注释。
//   · 赎回费：份额 × 净值 × 分档费率：持有 <7 天 1.5%、7 天~1 年 0.5%、≥1 年 0，
//     默认分档值来自 lib/config.mjs 的 config.paper.redeemFee（可配）。
//   · ETF 场内佣金（万 2.5、最低 ¥5）不在本文件：由调用方把 sourceRate/minFee 传进来即可。
//
// 数值约定：金额/费用保留 2 位小数（四舍五入）；费率用小数（0.015 = 1.5%）。

import { DEFAULT_CONFIG } from '../config.mjs';

/** 申购费默认折扣：1 折（0.1） */
export const DEFAULT_BUY_DISCOUNT = DEFAULT_CONFIG.paper.buyFeeDiscount;
/** 赎回费默认分档：<7 天 / 7 天~1 年 / ≥1 年 */
export const DEFAULT_REDEEM_RULES = Object.freeze({ ...DEFAULT_CONFIG.paper.redeemFee });

/** 四舍五入到 2 位小数（避免 -0） */
export function round2(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const sign = n < 0 ? -1 : 1;
  const out = (sign * Math.round(Math.abs(n) * 100 + 1e-9)) / 100;
  return out === 0 ? 0 : out;
}

/** 四舍五入到 4 位小数（净值/成本价用） */
export function round4(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const sign = n < 0 ? -1 : 1;
  const out = (sign * Math.round(Math.abs(n) * 10000 + 1e-9)) / 10000;
  return out === 0 ? 0 : out;
}

function toRate(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * 申购费。
 * @param {{amount:number, sourceRate?:number, discount?:number, minFee?:number}} input
 *   amount     申购金额（毛额，元）
 *   sourceRate 基金原申购费率（小数，如 0.015 = 1.5%）；缺省 0（无申购费）
 *   discount   折扣（默认 1 折 = 0.1）
 *   minFee     最低费用（场内 ETF 常用 ¥5；场外基金默认 0）
 * @returns {{rate:number, fee:number, netAmount:number}}
 *   rate      折后费率（小数）
 *   fee       申购费（2 位小数）
 *   netAmount 净申购金额 = amount - fee（用于折算份额）
 */
export function calcBuyFee({ amount, sourceRate = 0, discount = DEFAULT_BUY_DISCOUNT, minFee = 0 } = {}) {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) throw new RangeError('calcBuyFee: amount 必须是大于 0 的数字');
  const rate = Math.min(1, toRate(sourceRate, 0) * toRate(discount, DEFAULT_BUY_DISCOUNT));
  const min = toRate(minFee, 0);
  if (rate <= 0 && min <= 0) return { rate: 0, fee: 0, netAmount: round2(amt) };
  let fee = rate > 0 ? round2(amt * rate) : 0;
  if (min > 0) fee = Math.max(fee, round2(min));
  fee = Math.min(fee, round2(amt));
  return { rate, fee, netAmount: round2(amt - fee) };
}

/**
 * 按持有天数给出赎回费率分档。
 * @param {number} holdingDays 持有天数（自然日）
 * @param {{lt7d:number, lt1y:number, ge1y:number}} [rules]
 */
export function feeRateForHoldingDays(holdingDays, rules = DEFAULT_REDEEM_RULES) {
  const days = Number(holdingDays);
  const d = Number.isFinite(days) && days > 0 ? days : 0;
  const r = rules || DEFAULT_REDEEM_RULES;
  if (d < 7) return toRate(r.lt7d, DEFAULT_REDEEM_RULES.lt7d);
  if (d < 365) return toRate(r.lt1y, DEFAULT_REDEEM_RULES.lt1y);
  return toRate(r.ge1y, DEFAULT_REDEEM_RULES.ge1y);
}

/**
 * 赎回费：份额 × 净值 × 费率。
 * @param {{shares:number, nav:number, holdingDays:number, rules?:object}} input
 * @returns {{rate:number, fee:number, gross:number, net:number}}
 */
export function calcRedeemFee({ shares, nav, holdingDays, rules = DEFAULT_REDEEM_RULES } = {}) {
  const s = Number(shares);
  const n = Number(nav);
  if (!Number.isFinite(s) || s <= 0) throw new RangeError('calcRedeemFee: shares 必须是大于 0 的数字');
  if (!Number.isFinite(n) || n <= 0) throw new RangeError('calcRedeemFee: nav 必须是大于 0 的数字');
  const rate = feeRateForHoldingDays(holdingDays, rules);
  const gross = round2(s * n);
  const fee = Math.min(round2(gross * rate), gross);
  return { rate, fee, gross, net: round2(gross - fee) };
}
