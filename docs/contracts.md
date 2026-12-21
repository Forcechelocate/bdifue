# 哈基金 dsh-hajijin · 内部契约 v0.1

> 供各模块并行开发用。**任何跨模块的数据结构、函数签名、API 路由以本文档为准**；改契约需先改本文档。

## 0. 通用约定

- 包内为 ESM（`type: module`），host 侧只 import 本包 `lib/*.mjs` 与 node 内置模块；host 全局 `fetch`（Node ≥18）可用。
- 日期 `YYYY-MM-DD`；时间戳 epoch ms；百分比一律用**小数**（12.3% = 0.123），UI 再格式化。
- 金额单位：元（¥），保留 2 位小数；份额保留 2 位小数。
- 收益率计算一律用**复权净值序列** `adjNav`（分红再投口径）；估值与成交用单位净值 `nav`。
- 所有对外 JSON：成功 `{ok:true, data, meta}`，失败 `{ok:false, error:{code, message}}`；`meta = {asOf, fetchedAt, stale}`。
- 风险声明常量：`DISCLAIMER = "本插件不构成投资建议，仅供娱乐；投资有风险，亏损自负；禁止商用。"`（`lib/constants.mjs`）。

## 1. 目录与文件归属

```
lib/constants.mjs        Lead   常量（免责声明、风险档位表、默认权重）
lib/store.mjs            Lead   数据目录、原子读写、缓存、日志
lib/http.mjs             Lead   fetch 封装（UA/Referer/限速/重试/超时）
lib/calendar.mjs         Lead   交易日历
lib/config.mjs           Lead   config.json 读写 + 默认值 + 风险档位映射
lib/sources/*.mjs        data   数据抓取与解析（纯函数为主）
lib/indicators.mjs       engine 指标（纯函数）
lib/pool.mjs             engine 基金池漏斗
lib/score.mjs            engine 分项归一化 + 偏好加权推荐指数
lib/strategy.mjs         engine 建议动作/仓位/止损/操作步骤
lib/plan.mjs             engine 定投计划（频率/日期/金额分配/下一期清单）
lib/paper/*.mjs          paper  账本、费用、估值、复盘
lib/schedule.mjs         Lead   插件内置调度器
lib/api.mjs              Lead   /api/hajijin 路由
lib/tools.mjs            Lead   agent 工具
index.js                 Lead   Host 装配
client.js                ui     Client 界面
tests/                   data/engine/paper 各写各的单测，夹具共享
```

## 2. 存储（`lib/store.mjs`）

数据根目录：`process.env.HAJIJIN_DATA_DIR || path.join(process.env.DSH_HOME || ~/.dsh, "hajijin")`

```
config.json                 用户配置（lib/config.mjs 管）
cache/{source}/{key}.json   接口缓存，自带 {fetchedAt, asOf, payload}
pool/{YYYY-MM-DD}.json      每日基金池快照 + latest.json 指针副本
paper/accounts.json         账户
paper/transactions.json     交易流水（数组，按 ts 升序）
paper/snapshots/{accountId}/{YYYY-MM-DD}.json
reports/{daily|weekly|monthly}-{YYYY-MM-DD}.json + .md
logs/{YYYY-MM-DD}.jsonl     事件日志
cache/schedule-state.json   调度状态 {lastRun:{jobId:ts}, running:{}}
```

接口：

```js
export function dataDir(): string
export async function ensureDirs(): Promise<void>
export async function readJson(relOrAbs, fallback = null): Promise<any>
export async function writeJson(relOrAbs, value): Promise<void>      // 临时文件 + rename 原子写
export async function readCache(rel, maxAgeMs = 0): Promise<{hit:boolean, stale:boolean, value:any}>
export async function writeCache(rel, payload, asOf = null): Promise<void>
export async function appendLog(level, event, extra = {}): Promise<void>
export async function readLogs(date, limit = 200): Promise<any[]>
```

## 3. HTTP（`lib/http.mjs`）

```js
export class RateLimiter { constructor(minIntervalMs = 300); async wait(host) }
export async function fetchText(url, opts = {}): Promise<string>
// opts: {headers?, timeoutMs=8000, retries=1, referer?, minIntervalMs?, limiter?}
// 默认头：UA 桌面浏览器；错误抛 HttpError {status, url, bodySnippet}
export async function fetchJson(url, opts): Promise<any>     // 解析 JSON；失败抛 HttpError
export function parseJsonp(text, varName)                     // "var x = {...};" → object
```

## 4. 交易日历（`lib/calendar.mjs`）

```js
export async function getTradeDates({forceRefresh=false} = {}): Promise<string[]>  // 升序
export async function isTradingDay(date): Promise<boolean>
export async function lastTradingDay(date = today): Promise<string>
export async function prevTradingDays(date, n): Promise<string[]>   // 含 date 往前 n 个交易日
export function isWeekend(date): boolean
```
实现：`push2his.eastmoney.com/api/qt/stock/kline/get?secid=1.000300&klt=101&fqt=0`（近 2 年）→ 取 klines 日期集合，缓存 `cache/calendar.json`，当日刷新、启动时过期重取；接口失败降级为「周一~周五」。

## 5. 配置（`lib/config.mjs`）

```js
export const RISK_TIERS = {
  veryLow: { key:'veryLow', label:'极低',   maxDrawdown:0.05, gateMaxDD:0.075, positionCap:0.30, stopLoss:0.04 },
  low:     { key:'low',     label:'低',     maxDrawdown:0.10, gateMaxDD:0.15,  positionCap:0.45, stopLoss:0.06 },
  mid:     { key:'mid',     label:'中',     maxDrawdown:0.15, gateMaxDD:0.225, positionCap:0.60, stopLoss:0.09 },
  midHigh: { key:'midHigh', label:'中高',   maxDrawdown:0.25, gateMaxDD:0.375, positionCap:0.75, stopLoss:0.12 },
  high:    { key:'high',    label:'高',     maxDrawdown:0.35, gateMaxDD:0.525, positionCap:0.90, stopLoss:0.15 },
};
export const DEFAULT_WEIGHTS = {
  // 分项权重，和为 1；按风险档位微调（见 getWeights）
  momentum: 0.25, trend: 0.15, riskAdjusted: 0.20, drawdown: 0.20, quality: 0.10, macro: 0.10,
};
export function getWeights(riskKey): typeof DEFAULT_WEIGHTS
export async function loadConfig(): Promise<Config>
export async function saveConfig(patch): Promise<Config>
export async function resetConfig(): Promise<Config>
```

`config.json` 形状：

```json
{
  "version": 1,
  "risk": { "tier": "mid" },
  "pool": {
    "categories": { "equity": true, "index": true, "bond": true, "etf": true },
    "minAgeYears": 3, "minSizeYi": 2, "maxSizeYi": 500,
    "longListSize": 200, "shortListSize": 40, "recommendCount": 10,
    "minBuyYuan": 100
  },
  "horizon": "mid",            // short(≤3月) | mid(3~12月) | long(≥1年)：影响动量窗口权重
  "selection": {               // 选品流程（v0.2.1+）
    "mode": "full",            // full：过闸后全池打分 → 反追高 → 去重 → 取前 N
                               // legacy：近 1 年收益切长/短名单 → 短名单打分 → 类别保底（旧逻辑）
    "antiChase": { "enabled": true, "quantile": 0.9 },   // 剔除近 3 月涨幅 ≥ 池内 90 分位的
    "dedupe": { "family": true, "themeCap": 2 },         // A/C 同族只留一只；名称 4 字片段同主题最多 N 只
    "allocation": {                                      // 组合层（v0.2.2+，默认关闭）
      "enabled": false,        // 开启后 topList = 组合成分（带目标权重），按袖排序
      "equityTarget": 0.65,    // 权益（equity/index/etf）目标权重，30%~90%
      "equityCount": 7,        // 权益袖几只
      "bondCount": 3,          // 债券袖几只
      "maxPerFund": 0.15,      // 单只上限
      "maxTheme": 0.3,         // 同主题累计权重上限（主题=名称里的行业/资产关键词）
      "volBrake": { "enabled": true, "volThreshold": 0.18, "cutPp": 0.1 }
    }                        // volBrake：权益池近 60 日年化波动 > 阈值或宏观偏紧时，权益目标下调 cutPp
  },
  "weights": { "momentum": 25, "trend": 15, "riskAdjusted": 20, "drawdown": 20, "quality": 10, "macro": 10 },
  "benchmark": { "code": "460300", "name": "沪深300" },
  "schedule": {
    "intraday": { "enabled": true, "time": "14:30" },
    "close":    { "enabled": true, "time": "21:30" },
    "catchUpMinutes": 120
  },
  "paper": {
    "initialCash": 100000,
    "buyFeeDiscount": 0.1,
    "redeemFee": { "lt7d": 0.015, "lt1y": 0.005, "ge1y": 0 },
    "etfFee": { "rate": 0.00025, "min": 5 }
  },
  "data": { "navCacheMinutes": 1440, "rankCacheMinutes": 1440, "macroCacheMinutes": 10080, "retries": 1 },
  "plan": {
    "enabled": true,
    "frequency": "weekly",          // weekly | biweekly | monthly
    "weekday": 1,                   // 1=周一 ... 5=周五（weekly/biweekly 用）
    "monthDay": 1,                  // monthly 用
    "amountYuan": 1000,             // 每期金额
    "holdCount": 3,                 // 每期买几只
    "lastGeneratedAt": null
  },
  "ui": { "theme": "auto", "showDisclaimer": true }
}
```

## 6. 数据源（`lib/sources/`，data 负责）

统一返回 `SourceResult = {data, asOf, fetchedAt, stale, source:'eastmoney'}`；缓存由各 source 内部用 store.readCache/writeCache 管。
详细 URL/字段见 `docs/data-sources.md`（data-scout 产出，以此为准）。

```js
// fundNav.mjs
export async function fetchNav(code, {force=false}={}): Promise<{
  code, points: [{date, nav, accNav, equityReturn}], fetchedAt, asOf
}>
// 来自 pingzhongdata：Data_netWorthTrend 的 x/y/equityReturn；累计净值 Data_ACWorthTrend 若存在则并入 accNav；
// 另生成复权序列 adjNav（equityReturn 复利累乘），由引擎使用。缓存 cache/nav/{code}.json。

// fundRank.mjs
export async function fetchRanking({ft='all', force=false}={}): Promise<{
  rows: [{code, name, pinyin, date, nav, accNav, returns:{d1,w1,m1,m3,m6,y1,y2,y3}, fee, sourceRate, buyable}],
  total, fetchedAt, asOf
}>
// rankhandler；把 datas 的 CSV 列按 data-sources.md 的字段顺序映射；pn 可按页大小请求。

// fundInfo.mjs
export async function fetchFundInfo(code, {force=false}={}): Promise<{
  code, name, type, riskLevel, scaleYi, manager, establishDate, buyable,
  minBuyYuan, fees:{buyRate, sourceRate, managementRate}
}>

// etf.mjs（场内 ETF：入池第四类 + 基准/盘中快照）
export async function fetchEtfQuotes(secids): Promise<Array<{secid, code, name, price, pct, amount, ts}>>
export async function fetchEtfList({force=false}={}): Promise<{rows, total, fetchedAt}>
export async function fetchEtfHistory(secid, {days=750, force=false}={}): Promise<{
  points: [{date, close, pct, amount}], fetchedAt, asOf
}>   // push2his kline（klt=101, fqt=1 前复权），用于 ETF 的动量/回撤/波动计算

// macro.mjs
export async function fetchMacro({force=false}={}): Promise<{
  asOf, indicators: {
    cpi:{date, yoy, mom}, ppi:{date, yoy}, pmi:{date, value},
    gdp:{date, yoy}, m2:{date, yoy}, socialFinancing:{date, value},
    bond10y:{date, value}
  }, state: 'easing'|'neutral'|'tightening', signals: string[]
}>
// 任一分项失败 → 该项 null + signals 里记 warn，不整体失败。

// indexGate.mjs
export async function fetchIndexQuotes(secids=['1.000300','1.000905','0.399006']): Promise<...>
```

## 7. 指标（`lib/indicators.mjs`，engine 负责）

全部纯函数，入参为升序数组；返回普通对象，不抛异常（数据不足返回 null 字段）。

```js
export function computeIndicators(points, opts={}): Indicators
// Indicators = {
//   asOf, bars,
//   lastNav, adjLast,
//   returns: {r20, r40, r60, r120, r250},           // 小数
//   ma: {ma20, ma60, ma20Slope, ma60Slope, aboveMa20, aboveMa60},
//   macd: {dif, dea, hist, state:'bull'|'bear'|'crossUp'|'crossDown'},
//   rsi14,
//   drawdown: {max60, current60, daysSinceHigh},
//   risk: {vol, downsideVol, sharpe, calmar, maxDrawdownY3},
//   series: {dates, nav, adjNav, drawdownSeries}     // 供 UI 画图，可截断近 250 点
// }
export function movingAverage(values, n): Array<number|null>
export function macd(values, fast=12, slow=26, signal=9): {...}
export function rsi(values, n=14): number|null
export function maxDrawdown(values, from=0): {max, peakIdx, troughIdx, current}
export function annualizedVol(dailyReturns, periods=250): number|null
export function sharpe(dailyReturns, riskFree=0.015, periods=250): number|null
export function returnsOver(values, bars): number|null
```

## 8. 基金池（`lib/pool.mjs`，engine 负责）

```js
export async function buildPool(config, deps): Promise<PoolSnapshot>
// deps = { fetchRanking, fetchFundInfo, fetchNav, fetchMacro, isTradingDay }
// PoolSnapshot = {
//   builtAt, tradeDate, params: config.pool,
//   stats: {universe, afterHardFilter, longList, shortList, topList},
//   longList: [PoolEntry], shortList: [PoolEntry], topList: [Recommendation],
//   rejected: [{code, name, reason}],        // 仅采样前 100 条
//   macro: MacroState
// }
```

`stats` 口径（engine 明确）：
- `universe`：排名接口返回的全部基金数（≈2 万）。
- `afterHardFilter`：阶段 A「便宜过滤」（类型可配、成立年限、规模、回撤·成立日期等用排名行可判断的字段）之后的数量；回撤/规模等需查净值的条件在阶段 B 的 detail 才执行，不可能对 2 万只全查。
- `longList`：阶段 B 按类别配额 + 混合收益排序后截断到 `pool.longListSize`（默认 200）的观察池。
- `shortList` / `topList`：评分后的候选池（默认 40）与推荐池（默认 10）。shortList 也按类别配额选取（默认 40 时 equity20/index8/bond5/etf7，按 `pool.categories` 与 `shortListSize` 等比缩放，每类至少 1，不足用其它类别补满），避免权益类把 ETF/债券挤出 → `GET /pool?category=etf` 必须非空；topList 按评分排序且各类别保底（含 etf）。
- 注意：**longList 条目的 `score` 为 null**（评分发生在短名单/全池阶段）；只有 shortList/topList 的条目带 `{total, parts}`。
- `selection`：v0.2.1 起 `stats.selection` 记录本次选品流程——
  - `mode: "full"`：`scoredPool` = 过闸后参与打分的数量；`antiChase = {enabled, cut, dropped}`（`cut` 为 r60 分位阈值，`dropped` 为被剔除数）；`dedupe = {family, themeCap}`。此模式下 shortList = 全池按分数排序的前 N（展示用），topList 不做类别保底。
  - `mode: "legacy"`：`scoredPool` = 短名单数量；topList 仍按类别保底（旧行为）。
  - `allocation`：v0.2.2 起记录组合层——`{enabled, targets:{equity,bond,cash}, cash, brake:{active, reason, cutPp, avgVol}}`；关闭时只有 `{enabled:false}`。

组合层（v0.2.2+，`selection.allocation.enabled`）在快照里多一个 `portfolio` 字段：

```json
"portfolio": {
  "enabled": true,
  "targets": { "equity": 0.55, "bond": 0.45, "cash": 0 },
  "sleeves": [
    { "key": "equity", "target": 0.55, "picks": [ { "code": "006809", "name": "…", "category": "index", "score": 84.9, "weight": 0.0786, "theme": "银行" } ] },
    { "key": "bond",   "target": 0.45, "picks": [ … ] }
  ],
  "byCode": { "006809": 0.0786 },
  "cashWeight": 0,
  "brake": { "active": true, "reason": "权益池近 60 日年化波动 34.5% 高于阈值 18%", "cutPp": 0.1, "avgVol": 0.3447 },
  "warnings": []
}
```

袖内标的不足、或撞上单只/主题上限时，多出来的目标仓位进 `cashWeight`（不会硬塞给别的标的）；
`sum(byCode) + cashWeight = 1`。
开启时 `topList` 直接等于组合成分（按袖 → 权重的顺序，条目上带 `portfolioWeight` 与 `sleeve`），
`advices[i].plan.positionCapPct` 就是该基金的目标权重；关闭时 `positionCapPct` 退化为
`min(风险档位上限, 1.5 / recommendCount)`（10 只 → 单只最多 15%）。

每次重建基金池还会写 `pool/history/{交易日}.json`（`{date, builtAt, mode, allocation, picks:[{code,name,category,score,weight}], poolSize}`），
用于 `tools/eval-picks.mjs` 算持有期收益与 IC。

`PoolEntry`：

```json
{
  "code": "161005", "name": "富国天惠成长混合A", "pinyin": "fgthcz",
  "type": "混合型", "category": "equity",            // equity | index | bond | etf
  "secid": null,                                    // 仅 etf：如 "1.510300"；nav 字段用最新价，fees 用佣金模型
  "scaleYi": 120.5, "riskLevel": 3, "manager": "朱少醒", "establishDate": "2005-11-16",
  "buyable": true, "minBuyYuan": 10,
  "fees": {"buyRate": 0.0015, "sourceRate": 0.015, "redeemLt7d": 0.015, "redeemLt1y": 0.005, "redeemGe1y": 0.0},
  "navDate": "2026-11-03", "nav": 3.21, "accNav": 5.67,
  "returns": {"w1":0.01,"m1":0.03,"m3":0.08,"m6":0.12,"y1":0.2,"y2":0.35,"y3":0.4},
  "indicators": {...},
  "score": {"total": 78.4, "parts": {"momentum": 82, "trend": 70, "riskAdjusted": 75, "drawdown": 65, "quality": 80, "macro": 72}},
  "tags": ["高夏普", "低回撤", "成长"]
}
```

长名单（longList）条目 `score: null`；shortList/topList 才带 `{total, parts}`。

## 9. 评分（`lib/score.mjs`，engine 负责）

```js
export function normalizeCrossSection(entries, factorKeys): entries  // 百分位 0~100，缺失用 50
export function scoreFund(entry, config): {total, parts, reasons: string[]}
// 宏观分项：由 pool 传入的 macro.state + 基金风格/类别映射
export function rankAndPick(scoredEntries, config, options?): Recommendation[]
// 按 total 降序，分类别保留（equity/index/bond/etf 至少各 1 只，若池子有），输出 ≤ recommendCount
// options：{ reserveCategories=false, dedupeFamilies=true, themeCap=N }
//   全池模式传 reserveCategories:false + dedupeFamilies + themeCap；不传则与旧版行为一致
export function familyKey(name): string   // 去尾部 A/B/C/D/E/I 等同族键
export function themeGrams(name): Set<string>  // 名称 4 字片段，供同主题上限使用
// 返回的数组额外挂一个「不可枚举」的 stats 属性（{ byCategory, picked }），不要依赖枚举顺序读取它
```

## 10. 建议（`lib/strategy.mjs`，engine 负责）

```js
export function buildAdvice(rec, config, context={holdings:[]}): Advice
// Advice = {
//   code, name, category,                 // category: equity|index|bond|etf
//   score: 78.4,                          // 数字（非 {total,parts}），tools.mjs 依赖
//   summary: '一句话结论',
//   action: 'observe'|'buy'|'hold'|'reduce'|'avoid',
//   confidence: 0~100,
//   reasons: [string], risks: [string],
//   positionPct: 12.5,                    // 建议参考仓位（百分比数字）
//   stopLossPct: 9.0,                     // 止损线（百分比数字）
//   plan: {batches: 1|2|3, amountPerBatchYuan, minBuyYuan, positionCapPct},
//   stopLoss: {type:'drawdown'|'ma', value: 0.12, note: string},
//   steps: [string],                 // 支付宝操作步骤（含 T+1、15:00、费用提示）
//   disclaimer: DISCLAIMER
// }
export function actionFromScore(score, context, config): action
```

### 10.5 定投计划（`lib/plan.mjs`，engine 负责）

```js
export function buildDcaPlan(advices, config, opts={}): DcaPlan | Promise<DcaPlan>
// 两参调用（无 opts.calendar）时同步返回普通对象，用「工作日数学 + 周末跳过」；
// 传 opts.calendar 时返回 Promise，用真实交易日历校准节假日。
// DcaPlan = {
//   generatedAt, frequency:'weekly'|'biweekly'|'monthly',
//   amountYuan, allocations: [{code, name, category, amountYuan, weightPct, reason, minBuyYuan}],
//   nextDates: ['2026-11-09', ...8 期],       // 由 calendar 推导的下一个交易日
//   steps: [string],                          // 每期操作步骤（支付宝定投设置路径 / 手动分批）
//   note: string, disclaimer
// }
export function explainPlan(plan): string      // 给对话工具用的 markdown
export async function previewNextDate(config, calendar): Promise<string>
```

阈值建议：`>=80 buy`；`65~79 observe/hold`；`50~64 observe`；`<50 reduce(持仓)/avoid`；叠加趋势/回撤条件（如跌破 MA60 降一级）。

## 11. 模拟盘（`lib/paper/`，paper 负责）

实现见 `lib/paper/`（paper-dev 交付，30 个 node:test 用例全绿）。签名与口径：

```js
// ledger.mjs
export function todayShanghai(ts=Date.now()); export function clockShanghai(ts);
export function daysBetween(from, to);
export function effectiveNavDate({tradeDate, ts, tradeDates, afterCutoff, cutoff='15:00'}, {tradeDates, cutoff});
export async function listAccounts(): Promise<Account[]>;              // 默认账户由 service 保证存在
export async function createAccount({name, kind, initialCash}): Promise<Account>
export async function addTransaction(input): Promise<Transaction>     // nav 可空 → pending
export async function resolvePending(navLookup, options={}): Promise<{resolved, pending, errors?}>
export async function listTransactions({accountId, from, to, limit}): Promise<Transaction[]>
export async function deleteTransaction(id): Promise<{deleted:true}>  // 仅 pending
export async function computeCash(accountId): Promise<{cash, reserved, available}>
export async function computePositions(accountId, navMap=null): Promise<Position[]>
export async function computeAttribution(accountId, {from, to})
// Account = {id, name, kind:'mirror'|'virtual', initialCash, createdAt}
// Transaction = {id, accountId, ts, type:'buy'|'sell'|'dividend'|'cashIn'|'cashOut',
//   code, name, tradeDate, navDate, nav, shares, amount, fee, confidence(1-5|null), note, status:'pending'|'done'|'canceled'}
// Position = {code, name, shares, costAmount, avgCost, lastNav, navDate, marketValue, pnl, pnlPct, confidenceAvg, estimated}

// fee.mjs
export function calcBuyFee({amount, sourceRate, discount=0.1, minFee=0}): {rate, fee, netAmount}
export function feeRateForHoldingDays(holdingDays, rules={lt7d,lt1y,ge1y})
export function calcRedeemFee({shares, nav, holdingDays, rules}): {rate, fee, gross, net}  // FIFO 分批计费

// value.mjs
export async function loadPortfolio(accountId, navMap=null): Promise<{cash, reservedCash, availableCash, marketValue, total, positions, pending, ts}>
export async function takeSnapshot(accountId, asOf, navMap=null): Promise<Snapshot>  // asOf 可为 'YYYY-MM-DD' 或 {date,navMap}
export async function listSnapshots(accountId, {from, to}): Promise<Snapshot[]>
export async function computeMetrics(accountId, {from, to, benchmarkSeries=null, riskFreeRate=0.02}): Promise<Metrics>
// Metrics 契约字段 + periodDays/series/winDays/bestDay/worstDay/snapshotCount；
// 快照 <2 时 annualized/volatility/sharpe 为 null；benchmarkSeries 缺失时 benchmarkReturn/excess 为 null（不编造）。

// review.mjs
export async function generateReview({type:'daily'|'weekly'|'monthly', date, accountId?, navMap?, benchmarkSeries?}): Promise<Review>
export async function listReports({type, date}); export async function getReport(type, date);
// Review = {type, date, periodStart, periodEnd, metrics, holdings, changes, attribution[], adviceVsActual[], notes, markdown}
// 同时写 reports/<type>-<date>.json + .md（markdown 含双免责声明）
```

记账口径（务必在 UI/工具文案保持一致）：
- **买入**：`amount` = 净申购额（份额 = amount/nav），`fee` 另计；现金减少 `amount + fee`。pending 买入按 `amount+fee` 冻结，`availableCash = cash - reserved`。
- **卖出**：`amount` = 毛额（shares×nav），赎回费从毛额内扣；赎回费按 FIFO 批次分档（<7 天 1.5% / 7~364 天 0.5% / ≥365 天 0）。
- **分红**：默认红利再投（现金不变、份额 = amount/nav、成本 += amount）；`reinvest:false` 时现金入账。
- **T+1**：15:00 前（不含）当日净值；≥15:00 下一交易日；周末顺延。`resolvePending(navLookup, {tradeDates})` 可注入精确交易日历处理调休；`navLookup(code, expectedNavDate, tx)` 可返回 `{nav,navDate}` / 数字 / `[{date,nav}]`；`navDate < expected` 视为净值未公布，保持 pending。
- 快照路径 `paper/snapshots/<accountId>/<date>.json`，同日幂等。

## 12. 调度（`lib/schedule.mjs`，Lead 负责）

```js
export function createScheduler(deps): Scheduler
// 实例方法：start(), stop(), tick(startup?), runNow(jobId), runCatchUp(),
//          state_view() -> {running, startedAt, lastError, jobs:[{id,label,enabled,time,lastRun,lastResult,nextRun}]}
// 注意：构造函数里有实例属性 this.state，会遮蔽原型方法；契约以 state_view() 为准。
// runNow(jobId)：仍要求当天是交易日（非交易日返回 {ok:false,error}），但忽略计划时间窗口。
// deps = { getConfig, isTradingDay, nextTradingDay, runIntraday, runClose, log, now?, tickMs? }
// tick 60s；同一 tick 只跑一个任务；catch-up 窗口 config.schedule.catchUpMinutes（默认 120）。
// nextRunFor 对未来交易日采用 nextTradingDay 近似（日历缓存只到当天），实际触发由 _due 的 isTradingDay 把关。
```

## 13. HTTP API（`lib/api.mjs`，Lead 负责，ui 照此写）

前缀 `/api/hajijin`，同源 cookie。所有 GET 无副作用（除 `refresh=`/`refresh` 参数）；写操作仅本地 JSON。

| Method | Path | 入参 | 返回 data |
|---|---|---|---|
| GET | `/health` | – | `{ok, version, node, dataDir, now}` |
| GET | `/status` | – | `{configSummary, dataFreshness, pool:{builtAt,tradeDate,counts}, paper:{accounts:[{id,name,kind,total,todayPnl}],positions}, schedule, lastError}` |
| GET | `/config` | – | 完整 config |
| PUT | `/config` | patch | 合并后 config（深合并，白名单字段） |
| POST | `/refresh` | `{scope:'all'\|'macro'\|'pool'\|'nav', codes?}` | `{scope, ok, ms, warnings[]}` |
| GET | `/macro` | – | `{state, indicators, signals, asOf, fetchedAt, stale}` |
| GET | `/pool` | `?category=&q=&sort=&page=` | `{builtAt, tradeDate, stats, rows: PoolEntry[], total}` |
| GET | `/fund/:code` | – | `{meta, nav (近250点), indicators, score, advice, holdings?}` |
| GET | `/recommend` | `?refresh=1` | `{builtAt, macro, rows: Advice[]}` |
| GET | `/plan` | – | `DcaPlan`（当前配置的定投计划 + 下一期日期） |
| POST | `/plan/generate` | `{amountYuan?, frequency?, holdCount?}` | 生成/保存 `DcaPlan` |
| GET | `/paper/accounts` | – | `accounts[]` |
| POST | `/paper/accounts` | `{name, kind, initialCash}` | account |
| GET | `/paper/transactions` | `?accountId=&from=&to=` | `{rows, pending}` |
| POST | `/paper/transactions` | transaction input | transaction |
| DELETE | `/paper/transactions/:id` | – | `{deleted:true}`（仅 pending） |
| GET | `/paper/portfolio` | `?accountId=` | `{cash, marketValue, total, positions, pending[]}` |
| GET | `/paper/snapshots` | `?accountId=&from=&to=` | `{rows, metrics}` |
| GET | `/paper/metrics` | `?accountId=&from=&to=` | metrics |
| GET | `/reports` | `?type=&date=` | `{rows:[{type,date,path}]}` |
| POST | `/reports/generate` | `{type, date}` | review |
| GET | `/reports/:type/:date` | – | review（json + markdown） |
| GET | `/schedule` | – | scheduler.state_view() 的结构 |
| POST | `/schedule/run` | `{jobId}` | `{started:true}` |
| POST | `/schedule/toggle` | `{jobId, enabled}` | scheduler.state() |

## 13.5 Service 契约（`lib/service.mjs`，Lead 负责，api.mjs 只依赖它）

`createService(deps) → service`；`deps = { config, calendar, scheduler, core, log }`，其中 `core()` 延迟返回
`{ sources, indicators, pool, score, strategy, plan, paper }`（动态 import，缺模块时抛 `unavailable`）。
`lib/api.mjs` 的 `createApi(service)` 按下表调用（全部 async，异常由 api 转 500/503）：

```js
getHealth() -> {version, node, dataDir, now, scheduler:boolean}
getStatus() -> {configSummary, dataFreshness, pool:{builtAt,tradeDate,counts}, paper, schedule, lastError}
getConfig() / patchConfig(patch) / resetConfig()
refresh(scope, codes?) -> {scope, ok, ms, warnings[]}
getMacro({refresh}) -> MacroSnapshot
getPool({category,q,sort,order,page,pageSize}) -> {builtAt,tradeDate,stats,rows,total}
getFund(code) -> {meta,nav,indicators,score,advice,holdings}
getRecommend({refresh,count}) -> {builtAt,macro,rows}
getPlan() / generatePlan(params) -> DcaPlan
paperListAccounts() / paperCreateAccount(input)
paperListTransactions({accountId,from,to,limit}) / paperAddTransaction(input) / paperDeleteTransaction(id)
paperPortfolio({accountId}) / paperSnapshots({accountId,from,to}) / paperMetrics({accountId,from,to})
listReports({type,date}) / generateReport({type,date}) / getReport(type,date)
getSchedule() / runSchedule(jobId) / toggleSchedule(jobId, enabled)
```

- `getHealth` 必须不依赖 core（数据层挂掉也要能答）。
- `patchConfig` 只接受白名单字段（risk/pool/horizon/weights/benchmark/schedule/paper/data/plan），返回规范化后的完整 config。
- `refresh` scope：`all|macro|pool|nav`；并发调用由 api 层 409 保护，service 内部也要幂等。
- 每个读接口返回的 data 若来自缓存，可带 `{meta:{asOf,fetchedAt,stale}}`（由 service 附加）。

## 14. Agent 工具（`lib/tools.mjs`，Lead 负责）

`hajijin_status` / `hajijin_refresh{scope,codes?}` / `hajijin_recommend{count?,category?,refresh?}` / `hajijin_fund{code}` / `hajijin_pool{category?,q?,limit?}` / `hajijin_plan{regenerate?}` / `hajijin_paper{action:status|accounts|buy|sell|dividend|reset, ...}` / `hajijin_review{type,date?}` / `hajijin_config{action:get|set, patch?}`。
统一：写操作需带 `accountId`；返回文本末尾附 `DISCLAIMER`；不提供任何交易/账户登录能力。

## 15. Client（`client.js`，ui 负责）

- 侧栏 `sidebar.panellist`：`{id:'hajijin', order:12, label: () => t('title')}`，点击 `layout.selectPanel('hajijin')`。
- `main` keyed slot：`key:'hajijin'`，页签 `today | pool | paper | review`，状态通过 `/status` + 各 API 拉取。今日页含「推荐榜 + 定投计划卡（下一期日期/每只金额/操作步骤）」。
- `settings.section`：`{id:'hajijin', order:40}`，四块：交易偏好（风险档位 5 选 1 + 期限 + 类别开关 + 推荐数量）/ 定时任务（两个开关+时间+补跑分钟+立即运行+状态）/ 数据源（缓存状态、手动刷新、数据目录、数据免责）/ 风险声明（免责全文 + 许可）。
- 所有页面底部固定 `DISCLAIMER`；数据 `stale` 时黄色提示；空态/错误态/加载态齐全。
- 图表用内联 SVG；不引入第三方库；样式用 `<style>` + `ctx.effect` 清理；配色用宿主 CSS 变量并带 `prefers-color-scheme` 兜底。
- **服务依赖必须声明**（2026-11-03 真机教训）：Cordis 对未在插件 `inject` 中声明的服务采取严格访问策略——直接读 `ctx.locale` 会抛 `cannot get property "locale" without inject`，导致 client fiber FAILED、整页 web boot 失败（页面空白/打不开）。因此导出必须是 `return { inject: ['slots', 'locale'], apply }`；凡 apply 内直接访问的服务（当前为 `slots`、`locale`）都要列进 `inject`；`layout` 用 `ctx.inject(['layout'], cb)` 懒加载，不必静态声明。新增服务访问时同步改 inject 并跑真机验证。
- 排查方法（可复用）：刷新页面触发 web boot，若失败可在 `~/Library/Logs/DeepSeek Harness/crash-*-web-boot.log` 看到 `web boot: N entries did not activate` + `<id>: <state>`；`<id>: loading` 表示 fiber 存在但未激活（常见于 apply 抛异常后 fiber 失败但审计时序显示 loading）。调试时可在 apply 里对 `ctx.fiber.state`（0 pending/1 loading/2 active/3 failed）与 `ctx.fiber._error` 打点定位异常。

## 16. 测试

- `node --test tests/`，纯 Node（node:test + node:assert），无依赖。
- `tests/fixtures/`：`nav-161005.json`、`rank-sample.json`、`macro-sample.json`、`transactions-sample.json`。
- 引擎测试：指标数值、评分排序稳定性、策略阈值；paper 测试：费用/T+1/持仓/收益；API 冒烟：起一个假 ctx 调 handler。
