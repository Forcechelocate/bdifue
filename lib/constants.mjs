// 哈基金 · 全局常量
// 所有跨模块共享的枚举、阈值、文案放这里，避免散落。

export const VERSION = '0.2.2';

export const DISCLAIMER =
  '本插件不构成投资建议，仅供娱乐；投资有风险，亏损自负；禁止商用。';

export const DATA_DISCLAIMER =
  '数据来自第三方公开接口，可能存在延迟、缺失或错误，净值与费率以基金公司公告为准。';

/** 风险档位：最大可接受回撤 → 基金池硬门槛、评分权重、仓位上限、止损线 */
export const RISK_TIERS = {
  veryLow: {
    key: 'veryLow',
    label: '极低',
    maxDrawdown: 0.05,
    gateMaxDD: 0.075,
    positionCap: 0.30,
    stopLoss: 0.04,
    weights: { momentum: 0.15, trend: 0.10, riskAdjusted: 0.25, drawdown: 0.30, quality: 0.15, macro: 0.05 },
  },
  low: {
    key: 'low',
    label: '低',
    maxDrawdown: 0.10,
    gateMaxDD: 0.15,
    positionCap: 0.45,
    stopLoss: 0.06,
    weights: { momentum: 0.20, trend: 0.10, riskAdjusted: 0.25, drawdown: 0.20, quality: 0.15, macro: 0.10 },
  },
  mid: {
    key: 'mid',
    label: '中',
    maxDrawdown: 0.15,
    gateMaxDD: 0.225,
    positionCap: 0.60,
    stopLoss: 0.09,
    weights: { momentum: 0.25, trend: 0.15, riskAdjusted: 0.20, drawdown: 0.20, quality: 0.10, macro: 0.10 },
  },
  midHigh: {
    key: 'midHigh',
    label: '中高',
    maxDrawdown: 0.25,
    gateMaxDD: 0.375,
    positionCap: 0.75,
    stopLoss: 0.12,
    weights: { momentum: 0.30, trend: 0.18, riskAdjusted: 0.20, drawdown: 0.15, quality: 0.09, macro: 0.08 },
  },
  high: {
    key: 'high',
    label: '高',
    maxDrawdown: 0.35,
    gateMaxDD: 0.525,
    positionCap: 0.90,
    stopLoss: 0.15,
    weights: { momentum: 0.35, trend: 0.20, riskAdjusted: 0.18, drawdown: 0.10, quality: 0.09, macro: 0.08 },
  },
};

export const RISK_TIER_ORDER = ['veryLow', 'low', 'mid', 'midHigh', 'high'];

export const DEFAULT_WEIGHTS = RISK_TIERS.mid.weights;

/** 评分分项键（与权重对象一致） */
export const SCORE_PARTS = ['momentum', 'trend', 'riskAdjusted', 'drawdown', 'quality', 'macro'];

/** 基金类别 */
export const CATEGORIES = ['equity', 'index', 'bond', 'etf'];

export const CATEGORY_LABELS = {
  equity: '主动权益',
  index: '指数 / 指数增强',
  bond: '债券 / 固收+ / 货币',
  etf: '场内 ETF',
};

/** 投资期限 → 动量窗口权重（r20/r40/r60） */
export const HORIZONS = {
  short: { key: 'short', label: '短线（≤3 个月）', momentumMix: { r20: 0.6, r40: 0.3, r60: 0.1 } },
  mid: { key: 'mid', label: '中线（3~12 个月）', momentumMix: { r20: 0.35, r40: 0.35, r60: 0.3 } },
  long: { key: 'long', label: '长线（≥1 年）', momentumMix: { r20: 0.2, r40: 0.3, r60: 0.5 } },
};

/** 缓存有效期（毫秒） */
export const CACHE_TTL = {
  nav: 24 * 3600e3, // 净值：交易日每天一次
  rank: 24 * 3600e3,
  info: 7 * 24 * 3600e3,
  macro: 7 * 24 * 3600e3,
  etfQuote: 60e3, // 盘中行情 1 分钟
  etfHistory: 24 * 3600e3,
  calendar: 24 * 3600e3,
  indexQuote: 60e3,
};

/** 默认调度任务 */
export const DEFAULT_JOBS = {
  intraday: { id: 'intraday', label: '盘中快照（ETF/指数）', time: '14:30', enabled: true },
  close: { id: 'close', label: '收盘作业（净值/池子/估值/复盘）', time: '21:30', enabled: true },
};

/** 动作枚举 */
export const ACTIONS = {
  buy: { key: 'buy', label: '分批买入', tone: 'buy' },
  hold: { key: 'hold', label: '继续持有', tone: 'hold' },
  observe: { key: 'observe', label: '观察等待', tone: 'neutral' },
  reduce: { key: 'reduce', label: '减仓', tone: 'warn' },
  avoid: { key: 'avoid', label: '回避', tone: 'danger' },
};

/** 基准候选 */
export const BENCHMARKS = {
  hs300: { key: 'hs300', code: '460300', name: '沪深300（场外联接）', secid: '1.000300', kind: 'fund' },
  hs300etf: { key: 'hs300etf', code: '510300', name: '沪深300ETF（场内）', secid: '1.510300', kind: 'etf' },
  zz500: { key: 'zz500', code: '510500', name: '中证500（场内）', secid: '1.000905', kind: 'etf' },
  cyb: { key: 'cyb', code: '159915', name: '创业板（场内）', secid: '0.399006', kind: 'etf' },
};
