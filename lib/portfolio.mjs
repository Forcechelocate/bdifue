// 组合构建层：把「打分最高的 10 只」变成「有目标仓位的组合」。
//
// 为什么单独一层：打分只回答「谁更好」，不回答「各买多少、合起来什么形状」。
// 这一层负责三件事：
//   1. 先定袖（权益 / 债券）的目标权重，再从袖内选标的——组合形状由配置决定，不由打分决定；
//   2. 约束：单只上限、同主题上限、A/C 同族只留一只；
//   3. 风险闸：权益袖波动过高或宏观偏紧时，下调权益权重（下调的部分进现金，不摊到债券上）。
//
// 注意：默认 enabled = false。回测显示固定 70/30 会摊薄 2020/2025 这类年份的收益，
// 最差年并没有改善（见 docs/strategy-plan.md），所以是否启用交给用户，不默认改产品行为。

import { familyKey } from './score.mjs';

const DEFAULTS = {
  enabled: false,
  equityTarget: 0.65,
  equityCount: 7,
  bondCount: 3,
  maxPerFund: 0.15,
  maxTheme: 0.3,
  volBrake: { enabled: true, volThreshold: 0.18, cutPp: 0.1 },
};

const EQUITY_CATEGORIES = new Set(['equity', 'index', 'etf']);

function toNum(v) {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function scoreOf(entry) {
  const s = entry?.score;
  if (typeof s === 'number') return s;
  return toNum(s?.total) ?? 0;
}

function round4(x) {
  return Math.round(x * 10000) / 10000;
}

// 主题聚类：名称里命中同一行业/资产关键词就算同主题（比 4 字片段更好解释，
// 也不会把「华商稳健」「华商稳定」这种同一家公司但不同策略的基金误判成同主题）。
const THEME_KEYWORDS = [
  ['银行', '银行'],
  ['证券', '券商'],
  ['保险', '保险'],
  ['医药', '医药'],
  ['医疗', '医药'],
  ['生物', '医药'],
  ['健康', '医药'],
  ['消费', '消费'],
  ['白酒', '消费'],
  ['食品', '消费'],
  ['家电', '消费'],
  ['科技', '科技'],
  ['信息', '科技'],
  ['电子', '科技'],
  ['半导体', '科技'],
  ['芯片', '科技'],
  ['通信', '科技'],
  ['计算机', '科技'],
  ['软件', '科技'],
  ['人工智能', '科技'],
  ['新能源', '新能源'],
  ['光伏', '新能源'],
  ['电池', '新能源'],
  ['碳中和', '新能源'],
  ['汽车', '新能源'],
  ['军工', '军工'],
  ['国防', '军工'],
  ['地产', '地产'],
  ['煤炭', '资源'],
  ['有色', '资源'],
  ['钢铁', '资源'],
  ['化工', '资源'],
  ['黄金', '贵金属'],
  ['原油', '油气'],
  ['油气', '油气'],
  ['标普', '美股'],
  ['纳斯达克', '美股'],
  ['纳指', '美股'],
  ['道琼斯', '美股'],
  ['恒生', '港股'],
  ['港股', '港股'],
  ['香港', '港股'],
  ['中概', '港股'],
  ['互联网', '互联网'],
  ['传媒', '传媒'],
  ['游戏', '传媒'],
  ['红利', '红利'],
  ['价值', '价值'],
  ['成长', '成长'],
  ['可转', '转债'],
  ['转债', '转债'],
  ['短债', '短债'],
  ['纯债', '纯债'],
  ['信用', '信用债'],
  ['利率', '利率债'],
  ['久期', '利率债'],
  ['债', '债券'],
];

/** 名称 → 主题 key。命中第一个关键词即返回；都不命中算「其他」。 */
export function themeKeyOf(name) {
  const text = String(name == null ? '' : name);
  for (const [kw, key] of THEME_KEYWORDS) {
    if (text.includes(kw)) return key;
  }
  return '其他';
}

/** 袖内挑人：按分数降序，同族只留一只，同主题累计权重不超上限。 */
function pickSleeve(list, { count, sleeveWeight, maxPerFund, maxTheme }) {
  const sorted = list.slice().sort((a, b) => scoreOf(b) - scoreOf(a) || String(a.code).localeCompare(String(b.code)));
  const seenFamily = new Set();
  const themeUse = new Map();
  const picks = [];
  const base = sleeveWeight / Math.max(1, count);
  const perFund = Math.min(base, maxPerFund);
  for (const entry of sorted) {
    if (picks.length >= count) break;
    const fam = familyKey(entry.name || entry.code);
    if (seenFamily.has(fam)) continue;
    const theme = themeKeyOf(entry.name || '');
    if (maxTheme > 0 && (themeUse.get(theme) || 0) + perFund > maxTheme + 1e-9) continue;
    seenFamily.add(fam);
    themeUse.set(theme, (themeUse.get(theme) || 0) + perFund);
    picks.push({ entry, weight: perFund, theme });
  }
  return picks;
}

/**
 * @param {object} input
 * @param {Array} input.scored  已评分、已排序的全池条目（score.total 可用）
 * @param {object} input.config 完整配置（读 config.selection.allocation）
 * @param {object|null} input.macro 宏观结果（state 用于风险闸）
 * @returns {object} 组合：targets / sleeves / byCode / cashWeight / brake / warnings
 */
export function buildPortfolio({ scored = [], config = {}, macro = null } = {}) {
  const cfg = { ...DEFAULTS, ...(config?.selection?.allocation || {}) };
  cfg.volBrake = { ...DEFAULTS.volBrake, ...(cfg.volBrake || {}) };
  const warnings = [];
  const equityUniverse = [];
  const bondUniverse = [];
  for (const entry of scored) {
    const cat = String(entry?.category || '');
    if (cat === 'bond') bondUniverse.push(entry);
    else if (EQUITY_CATEGORIES.has(cat)) equityUniverse.push(entry);
  }

  let equityTarget = toNum(cfg.equityTarget) ?? DEFAULTS.equityTarget;
  const bondTargetRaw = 1 - equityTarget;
  let brake = { active: false, reason: '', cutPp: 0 };

  // --- 风险闸：权益袖波动过高，或宏观偏紧 ---
  const brakeCfg = cfg.volBrake;
  if (brakeCfg.enabled) {
    const vols = equityUniverse
      .slice(0, 60)
      .map((e) => toNum(e?.indicators?.risk?.vol))
      .filter((v) => v !== null);
    const avgVol = vols.length ? vols.reduce((s, v) => s + v, 0) / vols.length : null;
    const threshold = toNum(brakeCfg.volThreshold) ?? DEFAULTS.volBrake.volThreshold;
    const cutPp = toNum(brakeCfg.cutPp) ?? DEFAULTS.volBrake.cutPp;
    if (avgVol !== null && avgVol > threshold) {
      brake = {
        active: true,
        reason: `权益池近 60 日年化波动 ${(avgVol * 100).toFixed(1)}% 高于阈值 ${(threshold * 100).toFixed(0)}%`,
        cutPp,
        avgVol: round4(avgVol),
      };
    } else if (macro?.state === 'tightening') {
      brake = { active: true, reason: '宏观偏紧缩', cutPp, avgVol: avgVol === null ? null : round4(avgVol) };
    } else if (avgVol !== null) {
      brake.avgVol = round4(avgVol);
    }
    if (brake.active) {
      const cut = Math.min(cutPp, Math.max(0, equityTarget - 0.2));
      equityTarget = round4(equityTarget - cut);
      brake.cutPp = round4(cut);
      warnings.push(`风险闸触发：${brake.reason}，权益目标下调 ${(cut * 100).toFixed(0)}pp`);
    }
  }

  const bondTarget = Math.max(0, 1 - equityTarget);
  const sleeves = [];
  const byCode = {};
  let invested = 0;

  const equityCount = Math.max(1, Math.round(toNum(cfg.equityCount) ?? DEFAULTS.equityCount));
  const bondCount = Math.max(1, Math.round(toNum(cfg.bondCount) ?? DEFAULTS.bondCount));

  const addSleeve = (key, target, universe, count) => {
    if (target <= 0) return;
    const picks = pickSleeve(universe, {
      count,
      sleeveWeight: target,
      maxPerFund: toNum(cfg.maxPerFund) ?? DEFAULTS.maxPerFund,
      maxTheme: key === 'equity' ? toNum(cfg.maxTheme) ?? DEFAULTS.maxTheme : 1,
    });
    if (!picks.length) {
      warnings.push(`${key === 'equity' ? '权益' : '债券'}袖没有可买标的，目标仓位转入现金`);
      return;
    }
    sleeves.push({
      key,
      target: round4(target),
      picks: picks.map((p) => ({
        code: String(p.entry.code),
        name: p.entry.name,
        category: p.entry.category,
        score: round4(scoreOf(p.entry)),
        weight: round4(p.weight),
        theme: p.theme,
      })),
    });
    for (const p of picks) {
      byCode[String(p.entry.code)] = round4(p.weight);
      invested += p.weight;
    }
  };

  addSleeve('equity', equityTarget, equityUniverse, equityCount);
  addSleeve('bond', bondTarget, bondUniverse, bondCount);

  // 收口：把 4 位小数带来的误差归一到最大的那只，保证「现金 + 持仓 = 100%」。
  // 袖里标的不足或撞上单只/主题上限时，多出来的目标仓位进现金——不硬塞给别的标的。
  for (const sleeve of sleeves) {
    for (const p of sleeve.picks) {
      p.weight = round4(p.weight);
      byCode[p.code] = p.weight;
    }
  }
  let total = round4(Object.values(byCode).reduce((a, b) => a + b, 0));
  if (total > 1) {
    const picks = sleeves.flatMap((s) => s.picks).sort((a, b) => b.weight - a.weight);
    if (picks.length) {
      picks[0].weight = round4(picks[0].weight - (total - 1));
      byCode[picks[0].code] = picks[0].weight;
      total = round4(Object.values(byCode).reduce((a, b) => a + b, 0));
    }
  }
  invested = total;

  const sum = round4(invested);
  const cash = round4(Math.max(0, 1 - sum));
  if (equityUniverse.length < equityCount) warnings.push(`权益池只有 ${equityUniverse.length} 只，少于目标 ${equityCount} 只`);
  if (bondUniverse.length < bondCount) warnings.push(`债券池只有 ${bondUniverse.length} 只，少于目标 ${bondCount} 只`);

  return {
    enabled: true,
    targets: { equity: round4(equityTarget), bond: round4(bondTarget), cash },
    sleeves,
    byCode,
    cashWeight: cash,
    brake,
    warnings,
  };
}

export default { buildPortfolio };
