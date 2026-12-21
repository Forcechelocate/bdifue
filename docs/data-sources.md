# dsh-hajijin 数据源清单（v0.1 实测）

> 定位：本项目 `docs/framework-v0.1.md`（框架）与 `docs/contracts.md` §6（数据源契约）的实现依据。
> 实测时间：**2026-11-03 20:00–20:25（Asia/Shanghai）**，环境 Node v24.21.0 / macOS。
> 文中所有 URL、参数、字段、样例均为实测结果（标 ❓ 的除外）。样例值随行情变化，只用于确认字段形状与解析方式。
> 连通性探针：`node dsh-hajijin/tools/probe.mjs`（纯 Node ≥18，无依赖）。

## 0. 通用约定

### 0.1 请求头

所有接口**只读、免费、无需登录**。统一用浏览器 UA；Referer 仅两处必填：

| 接口 / 主机 | UA | Referer | 说明 |
|---|---|---|---|
| `fund.eastmoney.com/data/rankhandler.aspx` | 浏览器 UA | **`https://fund.eastmoney.com/` 必填** | 缺失 → HTTP 200 但 `ErrCode:-999,"无访问权限"` |
| `api.fund.eastmoney.com/f10/lsjz` | 浏览器 UA | **`https://fundf10.eastmoney.com/` 必填** | 缺失会被拒 |
| `fund.eastmoney.com/pingzhongdata/*.js` | 浏览器 UA | 非必需 | 建议带 `https://fund.eastmoney.com/` |
| `fundmobapi.eastmoney.com` | 浏览器 UA | 非必需 | 实测无 Referer 正常 |
| `push2.eastmoney.com` / `push2his.eastmoney.com` | 浏览器 UA | 非必需 | 实测无 Referer/无 `ut` 也 `rc=0` |
| `datacenter-web.eastmoney.com` / `datacenter.eastmoney.com` | 浏览器 UA | 非必需 | 后者（老主机）**必须带 token 参数** |
| `danjuanfunds.com`（蛋卷，第三方） | 浏览器 UA | `https://danjuanfunds.com/` | 指数估值分位 |

UA 实测值：

```
Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36
```

`rankhandler` 在 UA=curl 但带正确 Referer 时也能通过（UA 不严格），其余接口统一用浏览器 UA。

### 0.2 限速与重试

- **同一主机连续请求间隔 ≥300ms**，串行执行；不要并发轰炸。
- `rankhandler` 单次响应 1.1–3.0s；全市场 `ft=all` 共 **20703** 只，`pn=100` 时 208 页。**只按需取页**（`pn` 可小、`pi` 定位），不要每次全量翻页。
- 失败最多重试 1 次；超时建议 8–15s（个别宏观 `reportName` 会挂起，见 §10）。
- 全量场景（如 ETF 清单）分批翻页时，页与页之间也保持 ≥300ms。

### 0.3 成功判定：HTTP 200 ≠ 成功

| 接口 | 成功判据 | 常见“200 假成功” |
|---|---|---|
| `pingzhongdata` | 文本含 `Data_netWorthTrend` 且能括号配平解析 | 302 跳转后返回 HTML 页面 |
| `rankhandler` | 能解析出 `datas:[...]` 且 `datas.length>0` | `ErrCode:-999`（缺 Referer）、非法 ft → 空 datas |
| `fundmobapi` | `Datas` 非 null 且 `ErrCode=0` | 不存在代码 → `Datas:null, ErrCode:0, Success:true` |
| `clist` / `stock/get` | `rc=0` 且 `data` 非空 | `rc=102, data:null` |
| `kline` | `rc=0` 且 `data.klines.length>0` | 缺 `fields1/fields2` → `rc=102, data:null` |
| `datacenter-web` | `code=0` 且 `result.data` 非空 | 未知 reportName → `code:9501` |
| `danjuan` | `result_code=0` 且 `data` 存在 | 错误指数代码 → `result_code:0` 但没有 `data` |
| `fundgz` | **已失效**：200 但正文是 HTML「页面未找到」 | — |

### 0.4 数据形状约定（与 contracts.md §6 一致）

- 日期统一 `YYYY-MM-DD`；时间戳 epoch **毫秒**。
- 比率/涨跌幅统一**小数**：东财返回的 `0.9` 表示 0.9% → 落库 `0.009`。
- `ENDNAV` 单位元 → `scaleYi = ENDNAV / 1e8`。
- 返回值统一 `SourceResult = { data, asOf, fetchedAt, stale, source }`；失败用旧缓存并标 `stale`（framework §2.2）。

## 1. 数据源总表

| # | 数据 | 接口主机 / 路径 | 状态 | 新鲜度（实测） |
|---|---|---|---|---|
| 1 | 基金净值/累计净值/阶段涨幅 | `fund.eastmoney.com/pingzhongdata/{code}.js` | ✅ 可用 | 最新净值 T-1（当晚约 20:00 后仍可能是 T-1，见 §2.1） |
| 2 | 净值备用（含当日净值） | `api.fund.eastmoney.com/f10/lsjz` | ✅ 可用 | **T 当日净值**（20:16 已见 11-03） |
| 3 | 全市场基金排行 | `fund.eastmoney.com/data/rankhandler.aspx` | ✅ 可用 | 与净值日期一致 |
| 4 | 基金基本信息（类型/风险/规模/申赎状态） | `fundmobapi.eastmoney.com/FundMNewApi/FundMNNBasicInformation` | ✅ 可用 | `FSRQ` 为净值日期 |
| 5 | 阶段涨幅备用 | `fundmobapi.eastmoney.com/FundMNewApi/FundMNPeriodIncrease` | ✅ 可用 | 同上 |
| 6 | ETF 清单 | `push2.eastmoney.com/api/qt/clist/get?fs=...` | ✅ 可用 | 实时 |
| 7 | ETF/指数实时行情 | `push2.eastmoney.com/api/qt/stock/get` | ✅ 可用 | 实时（交易时段） |
| 8 | ETF/指数日 K 线 | `push2his.eastmoney.com/api/qt/stock/kline/get` | ✅ 可用 | 当日收盘后 |
| 9 | 交易日历（由 K 线日期推导） | 同 #8（`secid=1.000300` 或 `1.510300`） | ✅ 可用 | 当日收盘后 |
| 10 | 宏观 CPI | `datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_ECONOMY_CPI` | ✅ 可用 | 月度（约次月 9–10 日） |
| 11 | 宏观 PPI | `reportName=RPT_ECONOMY_PPI` | ✅ 可用 | 月度 |
| 12 | 宏观 PMI | `reportName=RPT_ECONOMY_PMI` | ✅ 可用 | 月度（月末/次月初） |
| 13 | 宏观 GDP | `reportName=RPT_ECONOMY_GDP` | ✅ 可用 | 季度 |
| 14 | 货币供应 M2/M1/M0 | `reportName=RPT_ECONOMY_CURRENCY_SUPPLY` | ✅ 可用 | 月度 |
| 15 | 10Y 国债收益率 | `datacenter.eastmoney.com/api/data/get?type=RPTA_WEB_TREASURYYIELD` | ✅ 可用 | 每日 |
| 16 | 存款准备金率（bonus） | `reportName=RPT_ECONOMY_DEPOSIT_RESERVE` | ✅ 可用 | 不定期 |
| 17 | 社融（社融存量/增量） | —（东财无此报表） | ❌ **不可用** | 见 §9 |
| 18 | 指数估值分位（PE/PB 分位） | 东财 push2 无；改用 `danjuanfunds.com/djapi/index_eva/*`（第三方） | ✅ 蛋卷可用 / ❌ 东财不可用 | 蛋卷每日 |
| 19 | 基金实时估值 `fundgz` | `fundgz.1234567.com.cn/js/{code}.js` | ❌ 已失效 | 见 §10 |
| 20 | 基金经理 | 无现成接口 | ❌ 不可用（v0.1 返回 null） | 见 §12 |

## 2. 基金净值

### 2.1 主源：`pingzhongdata`（含累计净值、阶段涨幅、持仓等）

```
GET https://fund.eastmoney.com/pingzhongdata/{code}.js?v={nowMs}
Referer: https://fund.eastmoney.com/   (建议；非强制)
UA: 浏览器
```

响应是 **JS 文本**（约 600KB/基金，110011 实测 615617 字节），不是 JSON。可提取的顶层变量：

| 变量 | 含义 |
|---|---|
| `fS_name` / `fS_code` | 基金名称 / 代码 |
| `fund_sourceRate` / `fund_Rate` | 原申购费率 / 现申购费率（百分数，如 `"1.50"` / `"0.15"`） |
| `fund_minsg` | 起购金额（元，如 `"10"`） |
| `syl_1n` / `syl_6y` / `syl_3y` / `syl_1y` | 近 1 年 / 6 月 / 3 月 / 1 月收益（%，110011 = `-27.58 / -16.69 / -4.36 / 1.09`） |
| `Data_netWorthTrend` | **单位净值序列** `[{x:ms, y:单位净值, equityReturn:官方日增长率%, unitMoney:事件说明}]` |
| `Data_ACWorthTrend` | **累计净值序列** `[[ms, 累计净值], ...]`（与净值序列一一对应） |
| `Data_fundSharesPositions` | 股票仓位序列 `[[ms, 仓位%]]` |
| `stockCodes` / `zqCodes` | 持仓股票 / 债券代码 |
| `Data_grandTotal` / `Data_rateInSimilarType` | 累计收益对比 / 同类排名 |

实测（110011，4428 点）：

```js
// Data_netWorthTrend 首项 { x: 1213804800000, y: 1, equityReturn: 0, unitMoney: "" }
// Data_netWorthTrend 末项 { x: 1793548800000, y: 4.049, equityReturn: 0.9 }
// Data_ACWorthTrend  末项 [1793548800000, 5.839]
// 时间戳 1793548800000 = 2026-11-02（ms epoch）
```

**三种“净值”的语义（极易误用，落库必须分开）**：

| 名称 | 来源 | 语义 |
|---|---|---|
| 单位净值 nav | `Data_netWorthTrend[].y` | 真实申赎价；**分红/份额拆分当日会跳变** |
| 累计净值 accNav | `Data_ACWorthTrend[][1]` | 简单累计（分红累加），拆分后按新口径 |
| 复权净值 adjNav | `equityReturn` 从首日复利累乘 | 分红再投、拆分已调整，**供引擎算收益** |

证据与误差：

- 510300 第 2 个净值点 `y` 从 1.007 跳到 2.637，`unitMoney:"拆分：每份基金份额折算份"`，当日 `equityReturn=-2.8606`（真实日收益，不是拆分跳变）→ 说明 `y` 不能直接算区间收益。
- 000001 于 2007-01-11 `y` 由 1.834 → 0.979（-46.6%），而 `equityReturn=-1.31` → 拆分比例约 1:1.742。
- `equityReturn` 复利累乘 vs 累计净值：110011 5.6393 vs 5.839；000001 6.119 vs 3.512；510300 1.9214 vs 1.8447；161725 2.418 vs 2.3125。长跨度有 3–4% 量级漂移（官方日增长率 2 位小数的舍入累积），**≤3 年可忽略**；区间收益优先用官方 `syl_*` / `FundMNPeriodIncrease` / 累计净值，不要用 `y` 端点相除。

**解析要点**

1. 响应是 JS：按变量名定位后做**括号配平扫描**（数组可能嵌套），再 `JSON.parse`。不要用 `\[[^\]]+\]` 这类正则——`Data_ACWorthTrend` 是嵌套数组，会截断报 `SyntaxError`（已踩坑）。
2. 时间戳是 ms，`new Date(x)` 即当天（UTC 零点，显示按东八区仍是同日）。
3. 最新净值日期：实测 2026-11-03 20:16 时最新点为 **2026-11-02**（滞后一天）；同一时刻 `f10/lsjz` 已有 2026-11-03 净值 → **需要当日净值时用 §2.2**。
4. 缓存建议：30–60 分钟；盘后抓一次即够。

映射到 `fundNav.fetchNav`：`{ code, points:[{date, nav, accNav, equityReturn}], fetchedAt, asOf }`；`equityReturn` 转小数（÷100）后复利累乘得 `adjNav`。

### 2.2 备用源：`api.fund.eastmoney.com/f10/lsjz`（更新更快，分页 20 条）

```
GET https://api.fund.eastmoney.com/f10/lsjz?fundCode=110011&pageIndex=1&pageSize=20
Referer: https://fundf10.eastmoney.com/   (必填)
UA: 浏览器
```

响应 JSON：

```json
{ "Data": { "LSJZList": [ { "FSRQ": "2026-11-03", "DWJZ": "4.0874", "LJJZ": "5.8774",
  "JZZZL": "0.95", "SGZT": "限制大额申购", "SHZT": "开放赎回", "NAVTYPE": "1" } ] },
  "TotalCount": 4429 }
```

| 字段 | 含义 | 映射 |
|---|---|---|
| `FSRQ` | 净值日期 | `date` |
| `DWJZ` | 单位净值（字符串） | `nav`（parseFloat） |
| `LJJZ` | 累计净值 | `accNav` |
| `JZZZL` | 日增长率（%） | `equityReturn ÷ 100` |
| `SGZT` / `SHZT` | 申购 / 赎回状态文案 | 供 UI |

- **`pageSize` 上限 20**：写 100 仍返回 20 条；写 2000 会得到 `TotalCount=0`/无数据。按 `pageIndex` 翻页。
- `TotalCount` 实测：110011=4429、510300=3522、000001=6036（含 2026-11-03 当日）。
- 最新行实测 110011：`2026-11-03, DWJZ=4.0874, LJJZ=5.8774, JZZZL=0.95, SGZT=限制大额申购`。
- 用途：T 日净值兜底、历史序列回溯（比 pingzhongdata 多当日）。注意它不含阶段涨幅。

## 3. 全市场基金排行：`rankhandler`

```
GET https://fund.eastmoney.com/data/rankhandler.aspx
  ?op=ph&dt=kf&ft=all&rs=&gs=0&sc=1nzf&st=desc
  &sd=&ed=&qdii=&tabSubtype=,,,,,&pi=1&pn=5&dx=1
Referer: https://fund.eastmoney.com/   (必填)
UA: 浏览器
```

### 3.1 参数

| 参数 | 含义 | 实测取值 |
|---|---|---|
| `op=ph` / `dt=kf` | 排行 / 开放式基金（固定） | — |
| `ft` | 基金类型 | `all`(20703) / `gp`(1103 股票) / `hh`(8618 混合) / `zs`(4645 指数) / `zq`(5069 债券) / `qdii`(227) / `fof`(1036)；非法值 → 空 |
| `sc` | 排序字段 | `1nzf` 近1年、`zzf` 近1周、`jnzf` 今年来 等（均实测 200 正常） |
| `st=desc` | 排序方向 | — |
| `sd` / `ed` | 区间起止（`YYYY-MM-DD`） | **可省略**（省略不影响返回） |
| `pi` | **页码，从 1 起** | `pi=1,2,3...` |
| `pn` | **每页条数（页大小）** | `pn=100` → 100 行；`pi=1&pn=100` → `allPages=208`；`pi=3&pn=30` → 30 行，`allPages=691` |
| `dx=1` | 固定 | — |

`allPages = ceil(allRecords / pn)`；`pageNum` 回显的是 pn。

### 3.2 响应不是 JSON！必须正则解析

```
var rankData = {datas:["002910,易方达供给改革混合,...","..."],allRecords:20703,pageIndex:1,pageNum:100,allPages:208,allNum:20703,zs_count:4645,gp_count:1103,hh_count:8618,zq_count:5069,qdii_count:227,fof_count:1036};
```

- 键没有引号，**不能整体 `JSON.parse`**（已踩坑）。用正则分别取：
  `datas:\[([\s\S]*?)\],allRecords:` → 对捕获内容 `JSON.parse('['+m[1]+']')`；
  `allRecords:(\d+)`、`allPages:(\d+)`、`pageIndex:(\d+)`、`(zs|gp|hh|zq|qdii|fof)_count:(\d+)`。
- `datas` 每项是 `"逗号分隔的 25 列字符串"`，需再 `split(',')`。

### 3.3 `datas` 25 列（依据页面渲染 JS `https://j5.dfcfw.com/sc/js/data/jskrank_min_20220722.js`）

| 索引 | 含义 | 备注 |
|---|---|---|
| 0 | 基金代码 | |
| 1 | 基金简称 | |
| 2 | 拼音缩写 | |
| 3 | 净值日期 | |
| 4 | 单位净值 | |
| 5 | 累计净值 | |
| 6 | 日增长率 % | |
| 7 | 近1周 % | `zzf` |
| 8 | 近1月 % | `1yzf` |
| 9 | 近3月 % | `3yzf` |
| 10 | 近6月 % | `6yzf` |
| 11 | 近1年 % | `1nzf` |
| 12 | 近2年 % | `2nzf` |
| 13 | 近3年 % | `3nzf` |
| 14 | 今年来 % | `jnzf` |
| 15 | 成立来 % | `lnzf` |
| 16 | 成立日期 | |
| 17 | 申购状态代码 | `1/3/8/9`=可申购；`2`=场内/特殊 |
| 18 | 自定义区间收益 %（sd~ed） | 区间=1 年时≈近1年；部分基金为空 |
| 19 | 原申购费率 | 如 `"1.50%"`；C 类常空 |
| 20 | 现申购费率 | 如 `"0.15%"`；C 类 `"0.00%"` |
| 21 | 折扣 | `"1"`=1 折；`99` 或空=无折扣 |
| 22 | 银行卡现费率显示 | 如 `"0.15%"` |
| 23 | ❓ 未定 | A 类=1，C 类空 |
| 24 | ❓ 未定 | A 类有数值（84.36/105.41/223.63…），C 类空；非规模、非回撤 |

> 23/24 列语义未确定，**不要使用**；文档与实现都按“忽略”处理。

实测样例（`ft=gp` 第 1 行）：

```
002289,华商改革创新股票A,HSGGCXGPA,2026-11-03,4.266,4.266,-3.65,-5.65,-21.33,-18.54,
5.48,48.16,112.28,130.42,41.73,326.6,2018-03-02,1,48.1610,1.50%,0.15%,1,0.15%,1,84.36
```

C 类样例（016052）：同 25 列，但 19/21/23/24 为空、20=`0.00%`、18=`47.1815`。

### 3.4 异常表现

- **缺 Referer** → `var rankData ={ErrCode:-999,Data:"无访问权限"}`（HTTP 200）。`probe.mjs` 里有一条负向用例专门验证这个守卫。
- 非法 `ft`（如 `money`/`lof`/`bogus`）→ `datas:[]`、`allRecords:0`，**无 ErrCode** → 必须校验 `datas.length`。
- `sc` 支持 `1nzf` / `zzf` / `jnzf`，均正常。
- 单次 1.1–3.0s，注意超时与缓存。

映射到 `fundRank.fetchRanking`：列 0/1/2/3/4/5、7–15 → `returns.{w1,m1,m3,m6,y1,y2,y3}`（另有 `d1` 用列 6），列 19/20 → `fee/sourceRate`，列 17 ∈ {1,3,8,9} → `buyable`。

## 4. 基金基本信息：`FundMNNBasicInformation`

```
GET https://fundmobapi.eastmoney.com/FundMNewApi/FundMNNBasicInformation
  ?FCODE=110011&deviceid=Wap&plat=Wap&product=EFund&version=2.0.0
Referer: 非必需
```

响应：`{ Datas: { ...118 个字段... }, ErrCode: 0, Success: true, ... }`

| 字段 | 含义 | 样例（110011） | 映射 |
|---|---|---|---|
| `FCODE` | 代码 | `110011` | code |
| `SHORTNAME` | 简称 | `易方达优质精选混合(QDII)` | name |
| `FTYPE` | 类型 | `QDII-混合偏股`；510300=`指数型-股票` | type |
| `RISKLEVEL` | 风险等级 1–5 | `4`（510300=`5`） | riskLevel |
| `ENDNAV` | 最新规模（元，字符串） | `6683580588.62` | `scaleYi = ÷1e8` |
| `FSRQ` | 净值日期 | `2026-11-03`（510300=`2026-11-02`） | asOf |
| `SGZT` / `SHZT` | 申购 / 赎回状态文案 | `限大额` / `开放赎回`；510300=`场内交易` | buyable 参考 |
| `BUY` | 是否可申购（bool） | `true`；510300=`false` | buyable |
| `ISBUY` | 可申购标记 | `1` / `--` | |
| `MINSG` | 起购金额（元） | `"10"` | minBuyYuan |
| `RATE` / `SOURCERATE` | 现费率 / 原费率 | `0.15%` / `1.50%` | fees.buyRate/sourceRate |
| `JJGS` | 基金公司 | `易方达基金` | — |
| `ESTABDATE` | 成立日期 | `2001-09-21` | establishDate |
| `SYL_Z` | 最新阶段收益（%） | `1.09` | — |
| `INDEXCODE` / `INDEXNAME` | 跟踪指数（ETF/指数基金） | `000300` / `沪深300指数` | — |
| `TRKERROR` | 跟踪误差 | `0.0227` | — |
| `RLEVEL_SZ` | 深交所风险等级? | `--` | — |
| `SHARP1-3` / `MAXRETRA1` / `STDDEV1-3` | 夏普 / 最大回撤 / 标准差（周期 1/2/3） | — | 可选 |
| 其他 | `ISLIST`、`ISFNEW`、`ISAPPOINT`、`PTDT_*`、`MBDT_*`、`YDDT_*`、`DWDT_*`、`FEATURE`、`BFUNDTYPE`、`BENCH` 等 | — | 暂不用 |

- **没有基金经理字段**：全字段无 `JJJL`/`MANAGER`；`FundMNManagerList`/`FundMNNManagerList` → HTTP 404。→ 契约里的 `manager` v0.1 返回 `null`（见 §12）。
- **没有管理费率字段**（`fees.managementRate` 需另想办法，v0.1 可 null）。
- 不存在的代码（999999）→ `{"Datas":null,"ErrCode":0,"Success":true}`：**必须判 `Datas` 非空**。

## 5. 阶段涨幅备用：`FundMNPeriodIncrease`

```
GET https://fundmobapi.eastmoney.com/FundMNewApi/FundMNPeriodIncrease
  ?FCODE=110011&deviceid=Wap&plat=Wap&product=EFund&version=2.0.0
```

响应 `{ Datas: [ ... ], DatasN: 10, ... }`，`title` 取值与含义：

| title | 周期 |
|---|---|
| `Z` | 近 1 周 |
| `Y` | 近 1 月 |
| `3Y` | 近 3 月 |
| `6Y` | 近 6 月 |
| `1N` | 近 1 年 |
| `2N` / `3N` / `…` | 近 2 年 / 3 年… |

每项：`{title, syl, avg, hs300, rank, sc, diff}`：

```json
{"title":"1N","syl":"-27.21","avg":"-8.06","hs300":"-13.85","rank":"5","sc":"5","diff":"73"}
```

- `syl`=本基金区间收益（%），`avg`=同类平均，`hs300`=沪深300，`rank`/`sc`=同类排名/总数，`diff`=领先同类百分点。
- 用途：pingzhongdata 的 `syl_*` 缺失或需沪深300/同类对比时的备用。

## 6. ETF

### 6.1 ETF 清单：`push2 .../clist/get`

```
GET https://push2.eastmoney.com/api/qt/clist/get
  ?pn=1&pz=100&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281
  &fltt=2&invt=2&fid=f3&fs=b:MK0021
  &fields=f1,f2,f3,f5,f6,f12,f13,f14,f15,f16,f17,f18
```

`fs` 分组（来自行情页配置 `quote.eastmoney.com/center/static/build/index.js`：
`fund_etf:{fs:"b:MK0021,b:MK0022,b:MK0023,b:MK0024,b:MK0827",table:"hsgt_etf"}`）：

| fs | 内容 | 实测 total | 说明 |
|---|---|---|---|
| `b:MK0021` | **股票型 ETF** | 1375（沪 755 / 深 620） | 含 510300、510500、588000、159915、512480、512690、563300 等；名称含“黄金”6 只=黄金股 ETF、“有色”28、“港股”6，均股票型 |
| `b:MK0022` | 货币 ETF | 27 | 511880 银华日利等 |
| `b:MK0023` | 跨境 ETF | 245 | 港股 153/恒生 50、纳指 10、标普 9、日经 4、德国 2、法国 1、沙特 2、美国 2、中概 4、亚太 1 |
| `b:MK0024` | 黄金/上海金 ETF | 10 | 属于 MK0827 子集 |
| `b:MK0827` | 商品 ETF | 17 | 黄金 7 + 豆粕 + 有色 + 能源化工 |
| 五组合合并去重 | 上述并集 | **1664** | 沪 913 / 深 751 |
| `e:16` | **全场内基金** | **1776** | 含债券 ETF **52** 只（511010 国债 ETF、511260 十年国债 ETF、511090 30 年国债 ETF、511220 城投债 ETF、511380 转债 ETF）；ETF 涨幅榜页用它 |

- **债券 ETF 只在 `e:16` 里**，MK 组不含 → v0.1 的“基金四类（equity/index/bond/etf）”中若含债券 ETF，用 `e:16` + 名称/类型过滤。
- **`pz` 上限 100**：写 500/2000 仍只返回 100 行 → 全量需 `pi` 翻页（MK0021 14 页、五组合 17 页、`e:16` 18 页），每页间隔 ≥300ms。
- 响应：`{rc:0, data:{total:1375, diff:[{...}]}}`（`np=1` 时 `data.diff` 为数组；`np=2` 为以序号为键的对象，不要用）。

字段：

| 字段 | 含义 | 样例 |
|---|---|---|
| `f12` | 代码 | `516760` |
| `f14` | 名称 | `养殖ETF平安` |
| `f13` | 市场（1=沪，0=深） | `1` |
| `f2` | 现价 | `0.577` |
| `f3` | 涨跌幅 % | `3.22` |
| `f5` | 成交量（手） | `104909` |
| `f6` | 成交额（元） | `6008300` |
| `f15`/`f16` | 最高/最低 | `0.578`/`0.558` |
| `f17`/`f18` | 开盘/昨收 | `0.56`/`0.559` |
| `f1` | ❓（实测恒 3） | 忽略 |
| `f20/f21`、`f24/f25`、`f107/f109/f110/f111` | ❓ 含义未解读 | 不依赖 |

映射到 `etf.fetchEtfList`：`secid = (f13 ? '1.' : '0.') + f12`。

### 6.2 ETF / 指数实时行情：`push2 .../stock/get`

```
GET https://push2.eastmoney.com/api/qt/stock/get
  ?secid=1.510300&fltt=2&invt=2
  &fields=f43,f44,f45,f46,f47,f48,f57,f58,f59,f60,f168,f169,f170,f171
```

`secid` 规则：**沪市 `1.` / 深市 `0.`**，如 510300 → `1.510300`、000300 → `1.000300`、399006 → `0.399006`。

| 字段 | 含义 | 1.510300 实测（fltt=2） | 1.000300 实测 |
|---|---|---|---|
| `f43` | 现价 | `4.092` | `4008.87` |
| `f44` / `f45` | 最高 / 最低 | `4.106` / `4.041` | — |
| `f46` | 开盘 | `4.076` | — |
| `f47` / `f48` | 成交量 / 成交额 | `46539654` / `19007473545.0` | — |
| `f57` / `f58` | 代码 / 名称 | `510300` / `沪深300ETF华泰柏瑞` | — |
| `f59` | 小数位 | `3` | `2` |
| `f60` | 昨收 | `4.085` | — |
| `f168` | 换手率 % | `11.24` | `0.74` |
| `f169` / `f170` | 涨跌额 / 涨跌幅 % | `0.007` / `0.17` | `-8.05` / `-0.2` |
| `f171` | 振幅 % | `1.59` | `1.47` |
| `f162` / `f167` | PE / PB | `"-"` | `"-"` |

- **务必带 `fltt=2&invt=2`**，否则返回整数需按 `f59` 缩放（如 `f43=4092` → 4.092）。
- **指数没有 PE/PB 字段**（`f162/f167="-"`）→ 东财 push2 拿不到估值分位，见 §9。

映射到 `etf.fetchEtfQuotes` / `indexGate.fetchIndexQuotes`：`{price:f43, pct:f170/100, amount:f48, ...}`。

### 6.3 ETF 历史日线

见 §7；`secid=1.510300`、`klt=101&fqt=1`（前复权）取最近 N 天，映射到 `etf.fetchEtfHistory` 的 `points[{date,close,pct,amount}]`。

## 7. K 线与交易日历：`push2his .../kline/get`

```
GET https://push2his.eastmoney.com/api/qt/stock/kline/get
  ?secid=1.000300
  &fields1=f1,f2,f3,f4,f5,f6
  &fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61
  &klt=101&fqt=0&beg=20260901&end=20261103&lmt=1000
```

**`fields1` 和 `fields2` 必须传**：省略 → HTTP 200 但 `rc=102, data:null`（已踩坑）。坏 `secid` 同为 `rc=102`。

响应：`{rc:0, data:{ code, market, name, decimal, dktotal, preKPrice, klines:[...] }}`，`klines` 每行是逗号分隔字符串，列序：

| # | 字段 |
|---|---|
| 0 | 日期 `YYYY-MM-DD` |
| 1 | 开盘 |
| 2 | 收盘 |
| 3 | 最高 |
| 4 | 最低 |
| 5 | 成交量（手） |
| 6 | 成交额（元） |
| 7 | 振幅 % |
| 8 | 涨跌幅 % |
| 9 | 涨跌额 |
| 10 | 换手率 % |

样例（`secid=1.000300`，40 根日线，首行）：

```
2026-09-01,4618.73,4611.44,4640.08,4604.77,214869581,535708359906.70,0.76,-0.30,-13.65,0.64
```

**交易日历推导**（framework：lib/calendar.mjs）：取沪深 300 ETF（`1.510300`）或指数（`1.000300`）日线，`tradingDates = klines.map(l => l.split(',')[0])`；再看最近 30–60 个自然日：工作日中不在 `tradingDates` 的即休市日。建议 `beg` 取当前日期 -90 天、`end` 取当前日期、`lmt=200`，足够覆盖节假日；当日盘中可能还没有当天 K 线，需容忍 `asOf` 为上一交易日。

## 8. 宏观：`datacenter-web`

统一模板：

```
GET https://datacenter-web.eastmoney.com/api/data/v1/get
  ?columns=ALL&pageNumber=1&pageSize=5
  &sortColumns=REPORT_DATE&sortTypes=-1
  &source=WEB&client=WEB
  &reportName=<REPORT_NAME>
```

响应：`{ code:0, message:"ok", result:{ data:[...], pages, count } }`。未知 reportName → **HTTP 200 + `{code:9501,message:"报表配置不存在,<RN>"}`**（据此可安全试探）。

### 8.1 CPI：`RPT_ECONOMY_CPI`（225 条，最新 2026 年 09 月）

| 字段 | 含义 | 2026-09 样例 |
|---|---|---|
| `REPORT_DATE` | 日期 | `2026-09-01 00:00:00` |
| `TIME` | 中文期间 | `2026年09月份` |
| `NATIONAL_SAME` | 全国同比 % | `0.9` |
| `NATIONAL_BASE` | 当月指数（上年同月=100） | `100.9` |
| `NATIONAL_SEQUENTIAL` | 环比 % | `0.2` |
| `NATIONAL_ACCUMULATE` | **累计指数**（= 100 + 累计同比，如 100.9） | `100.9` |
| `CITY_SAME/BASE/SEQUENTIAL/ACCUMULATE`、`RURAL_*` | 城/乡同结构 | — |

映射：`cpi.yoy = NATIONAL_SAME/100`，`cpi.mom = NATIONAL_SEQUENTIAL/100`。注意 `NATIONAL_ACCUMULATE` 是累计**指数**，不是同比。

### 8.2 PPI：`RPT_ECONOMY_PPI`（249 条，最新 2026-09）

| 字段 | 含义 |
|---|---|
| `REPORT_DATE` / `TIME` | 期间 |
| `BASE` | 当月指数（上年同月=100，如 105） |
| `BASE_SAME` | 同比 %（如 5） |
| `BASE_ACCUMULATE` | **累计同比 %**（如 102.3） |

> 注意与 CPI 语义不同：PPI 的 `*_ACCUMULATE` 是累计**同比**，CPI 的是累计**指数**。

### 8.3 PMI：`RPT_ECONOMY_PMI`（226 条，最新 2026 年 10 月）

| 字段 | 含义 | 2026-10 样例 |
|---|---|---|
| `TIME` | 期间 | `2026年10月份` |
| `MAKE_INDEX` | 制造业 PMI | `49.3` |
| `MAKE_SAME` | 同比变化 | `0.6122449` |
| `NMAKE_INDEX` | 非制造业 PMI | `49.7` |
| `NMAKE_SAME` | 同比变化 | `-0.798` |

映射：`pmi.value = MAKE_INDEX`。

### 8.4 GDP：`RPT_ECONOMY_GDP`（83 条，季度，最新 2026 年第 1-3 季度）

| 字段 | 含义 | 样例 |
|---|---|---|
| `TIME` | 期间 | `2026年第1-3季度` |
| `DOMESTICL_PRODUCT_BASE` | **GDP（亿元）——注意字段拼写 `DOMESTICL`** | `1071071.2` |
| `FIRST_PRODUCT_BASE` / `SECOND_...` / `THIRD_...` | 三次产业（亿元） | — |
| `SUM_SAME` | GDP 同比 % | `4.6` |
| `FIRST_SAME` / `SECOND_SAME` / `THIRD_SAME` | 分产业同比 % | — |

映射：`gdp.yoy = SUM_SAME/100`。

### 8.5 货币供应：`RPT_ECONOMY_CURRENCY_SUPPLY`（225 条，最新 2026-09）

| 字段 | 含义 | 2026-09 样例 |
|---|---|---|
| `BASIC_CURRENCY` | **M2（亿元）** | `3596289.7` |
| `BASIC_CURRENCY_SAME` / `_SEQUENTIAL` | M2 同比 % / 环比 % | `7.2` / — |
| `CURRENCY` | **M1（亿元）** | `1167563.84` |
| `CURRENCY_SAME` / `_SEQUENTIAL` | M1 同比 / 环比 | — |
| `FREE_CASH` | **M0（亿元）** | `150169.14` |
| `FREE_CASH_SAME` / `_SEQUENTIAL` | M0 同比 % / 环比 | `10.6` / — |

规则：`*_SAME` = 同比 %，`*_SEQUENTIAL` = 环比 %。映射：`m2.yoy = BASIC_CURRENCY_SAME/100`。

### 8.6 存款准备金率（bonus）：`RPT_ECONOMY_DEPOSIT_RESERVE`

字段：`REPORT_DATE`、`PUBLISH_DATE`、`TRADE_DATE`、`INTEREST_RATE_BB/BA/SB/SA`、`CHANGE_RATE_B/S`、`NEXT_SH_RATE`、`NEXT_SZ_RATE`、`MONTH_DATE`、`REMARK`。

### 8.7 10Y 国债收益率（老主机 + token，独立接口）

```
GET https://datacenter.eastmoney.com/api/data/get
  ?type=RPTA_WEB_TREASURYYIELD&sty=ALL&st=SOLAR_DATE&sr=-1
  &token=894050c76af8597a853f5b408b759f5d&p=1&ps=3&pageNo=1&pageNum=1
```

- **必须带 `token`**；主机是 `datacenter.eastmoney.com`（不是 datacenter-web）。响应 `{code:0, result:{data:[...],pages:3127}}`。
- 列名是 `EMM*` 代码：

| 字段 | 含义 | 2026-11-03 实测 |
|---|---|---|
| `SOLAR_DATE` | 日期 | `2026-11-03` |
| `EMM00166466` | 中国 10Y 国债收益率 % | `1.621` |
| `EMM00166462` | 5Y | `1.3307` |
| `EMM00588704` | 2Y | `1.2274` |
| `EMM00166469` | 30Y | `2.0508` |
| `EMM01276014` | 10Y-2Y 利差 | `0.3936` |
| `EMM00000024` | 中国 GDP 同比 | 当前 null |
| `EMG*` | 美国国债收益率 | 当前 null |

映射：`bond10y.value = EMM00166466/100`。

### 8.8 社融：❌ 东财不可用

实测以下 reportName 全部 `code:9501 报表配置不存在`：

`RPT_ECONOMY_TOTAL_SOCIAL_FINANCING`、`RPT_ECONOMY_SOCIAL_FINANCING`、`RPT_ECONOMY_SHRZ`、`RPT_ECONOMY_SRF`、`RPT_ECONOMY_SOCIAL_FINANCE`、`RPT_ECONOMY_TOTAL_FINANCE`、`RPT_ECONOMY_SOCIETY_FINANCING`、`RPT_ECONOMY_FINANCE`、`RPT_ECONOMY_CREDIT`、`RPT_ECONOMY_SOCIAL_FINANCING_GROWTH`、`RPT_ECONOMY_SHESRZ`。

且公开资料（akshare 数据源文档）显示社融的真实来源是**商务部 MOFCOM**（`data.mofcom.gov.cn`，POST 裸 JSON），不在东财 datacenter。

→ `macro.fetchMacro()` 中 `socialFinancing` 返回 `null` + warn；替代方案（见 §12）：PBOC 官网 / MOFCOM 接口，或用 `M2 同比 + 10Y 收益率` 作为流动性代理。

## 9. 指数估值分位

### 9.1 东财：不可用

`push2 .../stock/get?secid=1.000300` 的 `f162`（PE）/`f167`（PB）均为 `"-"`；`clist` 的 ETF/指数列表也无估值字段。→ **东财 push2 不能拿指数估值分位**。

### 9.2 蛋卷（danjuan）指数估值：可用（第三方）

```
GET https://danjuanfunds.com/djapi/index_eva/dj
Referer: https://danjuanfunds.com/
UA: 浏览器
```

响应：

```json
{ "result_code": 0, "data": { "items": [ { "index_code": "SH000300", "name": "沪深300",
  "pe": 13.504, "pb": 1.3403, "pe_percentile": 0.6736, "pb_percentile": 0.2096,
  "roe": 0.0993, "yeild": 0.0302, "ts": 1793635200000, "eva_type": "mid",
  "eva_type_int": 2, "date": "11-03", "bond_yeild": 0.05 } ], 
  "current_page": 1, "size": 63, "total_items": 63, "total_pages": 1 } }
```

| 字段 | 含义 |
|---|---|
| `index_code` | 指数代码，如 `SH000300` / `SZ399006` |
| `name` | 指数名 |
| `pe` / `pb` | 当前 PE / PB |
| `pe_percentile` / `pb_percentile` | **历史分位（0–1，已是小数，直接用）** |
| `roe` | ROE（小数） |
| `yeild` | 股息率（小数，原文拼写 yeild） |
| `eva_type` | `low` / `mid` / `high` 估值档 |
| `ts` | 时间戳（ms） |
| `date` | `MM-DD` |
| `bond_yeild` | 参考债券收益率 |

- **一次返回全部 63 个指数**（`total_items=63`）；`?page=2&size=5` 参数被忽略，仍返回同一整页。
- 单指数：`GET https://danjuanfunds.com/djapi/index_eva/detail/{code}` → `data` 为单个对象（字段同上 + `peg`）。

实测（detail）：

| 代码 | 名称 | pe | pe_percentile | pb_percentile |
|---|---|---|---|---|
| `SH000300` | 沪深300 | 13.504 | 0.6736 | 0.2096 |
| `SH000905` | 中证500 | 26.9453 | 0.5644 | — |
| `SZ399006` | 创业板指 | 27.1006 | 0.0528 | — |
| `SH000922` | 中证红利 | 9.244 | 0.8828 | — |
| `SH000688` | 科创50 | 85.7497 | 0.7127 | — |

- 坑：错误代码（如 `SZ399905`、`SH999999`）→ HTTP 200 `{"result_code":0}` 但**无 `data`** → 判 `data`/`data.name`。
- 坑：部分指数 `pe=0`（如国证地产 `SZ399393`，`pe_percentile=0`）→ 使用前判 `pe>0`，否则分位无意义。
- 该源为第三方（蛋卷/雪球系），可用性无 SLA；不可用时 `indexGate` 应降级（估值分位置空，不阻塞推荐）。

## 10. 异常表现汇总

| 场景 | 实际表现 | 处理 |
|---|---|---|
| `rankhandler` 缺 Referer | HTTP 200 `var rankData ={ErrCode:-999,Data:"无访问权限"}` | 必带 Referer；解析时先看 ErrCode |
| `rankhandler` 非法 ft | HTTP 200、`datas:[]`、`allRecords:0`，无 ErrCode | 校验 `datas.length>0` |
| `kline` 缺 `fields1/fields2` | HTTP 200 `rc:102, data:null` | 参数写全 |
| `kline` 坏 secid | HTTP 200 `rc:102, data:null` | 校验 `rc===0 && data && data.klines` |
| `datacenter-web` 未知 reportName | HTTP 200 `code:9501 "报表配置不存在"` | 按 code 判定，不重试 |
| `datacenter-web` 个别 reportName 挂起 | 实测 `RPT_ECONOMY_INTEREST_RATE` 挂起 157s 后 fetch failed | 超时 8–15s；只请求已验证的 reportName |
| `fundgz` 实时估值 | HTTP 200 但正文为 HTML「页面未找到 - 东方财富网」 | **已失效，禁用**；实时估值只能等净值 |
| `fundmobapi` 不存在代码 | `Datas:null, ErrCode:0, Success:true` | 判 `Datas` 非空 |
| `fundmobapi` 基金经理类路径 | `FundMNManagerList` 等 → HTTP 404 `ErrCode:404` | 不用 |
| `f10/lsjz` pageSize 过大 | 写 2000 → `TotalCount=0`/无数据 | 固定 `pageSize=20` 翻页 |
| `danjuan` 错误指数代码 | HTTP 200 `{"result_code":0}` 无 `data` | 判 `data` |
| `danjuan` `pe=0` | 分位无意义 | 判 `pe>0` |
| `fund.eastmoney.com/etf.html`、`/data/etf.html` | 301 → notfound（无 ETF 分类页） | 用 clist `fs` 分组代替 |
| `quote.eastmoney.com/center/gridlist.html` | JS 渲染，无静态表 | 用 clist API 代替 |
| `pingzhongdata` 嵌套数组解析 | 正则 `\[[^\]]+\]` 截断 → `JSON.parse` SyntaxError | 括号配平扫描 |

## 11. 缓存与新鲜度建议

| 数据 | 建议 TTL | `asOf` 取法 |
|---|---|---|
| 基金净值（pingzhongdata / f10） | 30–60 min（盘后一次） | 最新点的日期 |
| 排行 rankhandler | 30–60 min | `datas[0][3]` 或当前 |
| 基金基本信息 | 12 h | `FSRQ` |
| ETF 清单 | 6–12 h | 抓取时刻 |
| ETF/指数实时行情 | 30–60 s（盘中） | 抓取时刻 |
| 日 K 线 / 交易日历 | 1 天 | 最后一根 K 线日期 |
| 宏观 CPI/PPI/PMI/GDP/M2 | 12 h | `REPORT_DATE` |
| 10Y 国债 | 1 h | `SOLAR_DATE` |
| 蛋卷估值分位 | 6–12 h | `date` |

失败一律回退旧缓存并标 `stale`（framework §2.2）；`macro.fetchMacro()` 单项失败 → 该指标 `null` + warn，不影响其他指标。

## 12. 未解决问题 / 需 Lead 决策

1. **社融缺失**：东财无报表。建议 v0.1 `socialFinancing` 置 `null`，`state` 判断只用 CPI/PPI/PMI/M2/10Y；若要补，需引入 MOFCOM/PBOC（非东财、可能需 POST/反爬，未验证）。
2. **基金经理 `manager` 无接口**：`FundMNNBasicInformation` 118 字段无此字段，`FundMNManagerList` 404。建议 v0.1 返回 `null`（UI 显示“—”，不阻塞）；后续可解析 `fundf10` 基金经理页（`jbgk` 页面可访问但结构未验证）。
3. **管理费率 `fees.managementRate`**：同上，无接口，建议 v0.1 置 `null`。
4. **指数估值分位依赖第三方蛋卷**：是否接受（低于日频、无 SLA）？若不可接受，`indexGate` 的估值分位维度应关闭。
5. **ETF 范围**：MK 五组合 1664 只（不含债券 ETF）；债券 ETF 52 只仅在 `e:16`。需确定 v0.1 是否纳入债券 ETF。
6. **rank `datas` 第 23/24 列**语义未定（A 类有值、C 类空；非规模/回撤）→ 实现中一律忽略。
7. **`stock/get` 字段 `f20/f21/f24/f25/f107/f109/f110/f111`** 含义未解读 → 不依赖。

## 13. 附：`tools/probe.mjs`

```bash
node dsh-hajijin/tools/probe.mjs          # 跑全部探针
```

- 纯 Node ≥18（`global fetch`），零依赖；逐项打印 `[OK]/[FAIL] 名称 HTTP状态 耗时ms 样例`；同名主机请求间隔 ≥300ms，失败重试 ≤1 次。
- **核心 6 类**（任一失败 → 退出码 1）：基金净值、排行、基本信息、ETF、宏观 CPI、交易日历（ETF 含“清单 + 行情”两个核心探针，共 7 个核心项）。
- 扩展项（失败只告警不改变退出码）：PPI、PMI、GDP、M2、10Y、ETF 行情、ETF 历史 K 线、指数行情、阶段涨幅、蛋卷估值、`rankhandler` 缺 Referer 的负向用例。


---

📡 Signals: [free trading signals — daily picks](https://194-242-56-10.sslip.io/m/gh)
