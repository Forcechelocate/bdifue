/**
 * 数据源层入口（lib/sources/index.mjs）
 *
 * 聚合导出 sources 的全部公开函数（契约 docs/contracts.md §6 + task-5 额外导出），
 * service.mjs 通过 `loadCore()` 动态 import 本文件拿这些依赖：
 *   fetchNav / fetchLatestNav / fetchRanking / fetchFundInfo / fetchMacro /
 *   fetchEtfList / fetchEtfQuotes / fetchEtfHistory / fetchIndexQuotes /
 *   fetchIndexValuation / fetchFundStageReturns
 *
 * 共享限速：所有请求都走 lib/http.mjs 的 defaultLimiter（单例，按 host 串行 ≥300ms），
 * 不需要在这里再包一层。缓存统一落 $DSH_HOME/hajijin/cache/sources/*.json
 * （macro 额外双写 cache/macro.json，兼容 service 的旧缓存回退路径）。
 */
export {
  // nav.mjs —— 基金净值与共享助手
  SOURCE,
  fetchNav,
  fetchLatestNav,
  attachAdjNav,
  mergeNavPoints,
  parseLsjz,
  parsePingzhongJs,
  fmtDay,
  todayCN,
  normalizeDate,
  parsePercent,
  toNum,
  ttlFor,
  cachedJson,
} from './nav.mjs';

export {
  // rank.mjs —— 全市场排行
  fetchRanking,
  parseRankData,
  mapRankRow,
  FT_META,
  SUB_FTS,
  VALID_FTS,
} from './rank.mjs';

export {
  // fund.mjs —— 基本信息 / 阶段涨幅
  fetchFundInfo,
  fetchFundStageReturns,
  mapBasicInfo,
  parsePeriodIncrease,
  categoryOfType,
} from './fund.mjs';

export {
  // etf.mjs —— ETF 清单 / 行情 / K 线 / 指数行情
  fetchEtfList,
  fetchEtfQuotes,
  fetchEtfHistory,
  fetchIndexQuotes,
  parseClistPage,
  parseKline,
  dedupeRows,
  normalizeSecid,
  ETF_FS_GROUPS,
  DEFAULT_INDEX_SECIDS,
} from './etf.mjs';

export {
  // macro.mjs —— 宏观指标
  fetchMacro,
  deriveMacroState,
  mapCpi,
  mapPpi,
  mapPmi,
  mapGdp,
  mapM2,
  mapRrr,
  mapTreasury,
  MACRO_REPORTS,
} from './macro.mjs';

export {
  // valuation.mjs —— 指数估值分位（蛋卷）
  fetchIndexValuation,
  parseDanjuanItems,
  normalizeIndexCode,
  DANJUAN_INDEX_CODES,
  DANJUAN_SOURCE,
} from './valuation.mjs';

/** sources 层版本，便于 UI / 日志标注数据口径 */
export const SOURCES_VERSION = '0.1.0';
