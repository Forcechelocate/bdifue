// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
/* 哈基金（dsh-hajijin）· Web 客户端
 *
 * 结构约定（docs/contracts.md §15）：
 *   - 侧栏图标 sidebar.panellist：id 'hajijin'，order 12，label 用 locale title
 *   - 主面板 main：key 'hajijin'，四个页签（今日 / 基金池 / 模拟盘 / 复盘）
 *   - 设置页 settings.section：id 'hajijin'，order 40
 *   - 所有请求走同源 /api/hajijin/*，统一解析 { ok, data, error } 信封
 *   - 样式、locale、slot 注册都在 apply 内用 ctx.effect 兜底清理
 *   - 无第三方依赖；图表一律内联 SVG
 */
window.__ModuleLoader__.load({
  id: 'dsh-hajijin',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-hajijin'
    const PANEL_ID = 'hajijin'
    const API = '/api/hajijin'

    const DISCLAIMER = '本插件不构成投资建议，仅供娱乐；投资有风险，亏损自负；禁止商用。'
    const DATA_DISCLAIMER = '数据来自第三方公开接口，可能存在延迟、缺失或错误；净值与费率以基金公司公告为准。'

    const CATEGORIES = ['equity', 'index', 'bond', 'etf']
    const RISK_ORDER = ['veryLow', 'low', 'mid', 'midHigh', 'high']
    const RISK_DD = { veryLow: 0.05, low: 0.1, mid: 0.15, midHigh: 0.25, high: 0.35 }
    // 各风险档位的默认六维权重（与 lib/constants.mjs RISK_TIERS 保持一致）；选档位时同步滑杆
    const RISK_WEIGHTS = {
      veryLow: { momentum: 15, trend: 10, riskAdjusted: 25, drawdown: 30, quality: 15, macro: 5 },
      low: { momentum: 20, trend: 10, riskAdjusted: 25, drawdown: 20, quality: 15, macro: 10 },
      mid: { momentum: 25, trend: 15, riskAdjusted: 20, drawdown: 20, quality: 10, macro: 10 },
      midHigh: { momentum: 30, trend: 18, riskAdjusted: 20, drawdown: 15, quality: 9, macro: 8 },
      high: { momentum: 35, trend: 20, riskAdjusted: 18, drawdown: 10, quality: 9, macro: 8 },
    }
    const HORIZONS = ['short', 'mid', 'long']
    const FREQUENCIES = ['weekly', 'biweekly', 'monthly']
    const TRADE_TYPES = ['buy', 'sell', 'dividend', 'cashIn', 'cashOut']
    const SCORE_PARTS = ['momentum', 'trend', 'riskAdjusted', 'drawdown', 'quality', 'macro']
    const BENCH_FALLBACK = [
      { key: 'hs300', code: '460300', name: '沪深300（场外联接）' },
      { key: 'hs300etf', code: '510300', name: '沪深300ETF（场内）' },
      { key: 'zz500', code: '510500', name: '中证500（场内）' },
    ]
    const DEFAULT_WEIGHTS = { momentum: 25, trend: 15, riskAdjusted: 20, drawdown: 20, quality: 10, macro: 10 }

    // ------------------------------------------------------------------ 文案
    const zh = {
      title: '哈基金',
      subtitle: '散户场外基金助手 · 只给建议与操作步骤，不接触账户、不下单',
      refresh: '刷新',
      refreshing: '刷新中…',
      loading: '加载中…',
      retry: '重试',
      close: '关闭',
      save: '保存',
      saving: '保存中…',
      saved: '已保存',
      reset: '恢复默认',
      cancel: '取消',
      confirm: '确认',
      delete: '删除',
      all: '全部',
      search: '搜索',
      prevPage: '上一页',
      nextPage: '下一页',
      pageInfo: '第 {0} / {1} 页',
      totalCount: '共 {0} 项',
      unitYi: '亿',
      unitYuan: '元',
      unitDays: '天',
      expand: '展开',
      collapse: '收起',
      errorTitle: '加载失败',
      loadFailed: '请求失败',
      networkError: '网络错误，请确认 Host 在运行后重试',
      coreUnavailable: '数据层建设中，稍后重试',
      refreshBusy: '已有刷新任务在运行，请稍后再试',
      stale: '数据可能已过期',
      updatedAt: '更新于 {0}',
      noData: '暂无数据',
      notAvailable: '暂无',
      warnings: '警告',
      disclaimerTitle: '风险声明',
      dataDisclaimer: '数据来自第三方公开接口，可能存在延迟、缺失或错误；净值与费率以基金公司公告为准。',
      generating: '生成中…',
      generated: '已生成',
      saveFailed: '保存失败',
      refreshDone: '刷新完成',
      refreshDoneWarn: '刷新完成，但有 {0} 条警告',
      tabsAria: '哈基金页签',

      tabToday: '今日',
      tabPool: '基金池',
      tabPaper: '模拟盘',
      tabReview: '复盘',

      statusOk: '接口正常',
      statusOffline: '接口不可达',
      statusChecking: '检查中…',
      versionLabel: '版本',
      dataDirLabel: '数据目录',
      todayLabel: '今天',
      tradingDay: '交易日',
      nonTradingDay: '非交易日',
      modulesReady: '数据层就绪',
      modulesPending: '数据层建设中',
      schedulerOn: '调度器已启动',
      schedulerOff: '调度器未启动',
      poolCountLabel: '推荐池 {0} 只',
      paperAccountsLabel: '模拟盘 {0} 个',

      macroTitle: '市场宏观',
      macroState: '宏观状态',
      macroState_easing: '宽松',
      macroState_neutral: '中性',
      macroState_tightening: '收紧',
      macroCpi: 'CPI 同比',
      macroPpi: 'PPI 同比',
      macroPmi: 'PMI',
      macroM2: 'M2 同比',
      macroBond10y: '10Y 国债',
      macroSignals: '信号',
      macroNoData: '宏观数据尚未刷新',
      macroAsOf: '数据日期 {0}',
      recTitle: '今日推荐榜',
      recSub: '评分 = 六维加权；点行查看操作步骤与风险点',
      recRank: '#',
      recCode: '代码',
      recName: '名称',
      recCategory: '类别',
      recScore: '总分',
      recParts: '分项',
      recAction: '建议',
      recPosition: '参考仓位',
      recReason: '一句话理由',
      recEmpty: '还没有推荐数据',
      recEmptyHint: '先刷新基金池（宏观 + 排名 + 净值），完成后这里会出现推荐榜。',
      recNeedsRefresh: '推荐池尚未构建',
      recNeedsRefreshHint: '点右上角「刷新」重建基金池，通常需要 1~3 分钟。',
      recBuiltAt: '构建于 {0}',
      part_momentum: '动量',
      part_trend: '趋势',
      part_riskAdjusted: '风险调整',
      part_drawdown: '回撤',
      part_quality: '质量',
      part_macro: '宏观',
      action_buy: '分批买入',
      action_hold: '继续持有',
      action_observe: '观察等待',
      action_reduce: '减仓',
      action_avoid: '回避',
      adviceTitle: '建议详情',
      adviceSteps: '操作步骤',
      adviceStopLoss: '止损线',
      adviceFees: '费用与确认',
      adviceFeeBuy: '场外基金 T 日 15:00 前提交，按当日净值确认，T+1 确认份额；7 天内赎回通常收 1.5% 惩罚性赎回费。',
      adviceFeeSell: '赎回按持有天数计费：<7 天 1.5%，7 天~1 年 0.5%，≥1 年通常免费（以基金公告为准）。',
      adviceRisks: '风险点',
      adviceConfidence: '信心',
      adviceBatches: '分批次数',
      adviceAmountPerBatch: '每批金额',
      advicePositionCap: '仓位上限',
      adviceMinBuy: '起购金额',
      adviceNoDetail: '该标的暂无完整建议',
      planTitle: '定投计划',
      planSub: '按推荐榜自动分配每期金额',
      planEmpty: '还没有定投计划',
      planEmptyHint: '生成计划后，这里会显示频率、下次日期、每只基金金额与设置步骤。',
      planFrequency: '频率',
      planFreq_weekly: '每周',
      planFreq_biweekly: '每两周',
      planFreq_monthly: '每月',
      planNextDate: '下次定投',
      planAmount: '每期金额',
      planHoldCount: '持有标的数',
      planAllocations: '金额分配',
      planWeight: '权重',
      planSteps: '设置步骤',
      planNote: '说明',
      planGenerate: '生成计划',
      planRegenerate: '重新生成',
      planGeneratedAt: '生成于 {0}',
      planConfigLabel: '计划参数',
      planNextDates: '未来几期',
      planNeedRefresh: '需要先有推荐数据才能生成计划',

      poolTitle: '基金池',
      poolSub: '长名单筛选 → 短名单评分 → 推荐',
      poolSubFull: '全池打分 → 反追高 → 去重 → 推荐',
      poolSubLegacy: '长名单筛选 → 短名单评分 → 推荐',
      poolAntiChased: '反追高剔除 {0} 只',
      poolSearch: '搜索代码 / 名称 / 拼音',
      poolSort: '排序',
      sort_score: '综合评分',
      sort_mom60: '60 日动量',
      sort_drawdown: '最大回撤',
      sort_scale: '规模',
      sortOrder: '排序方向',
      catAll: '全部类别',
      cat_equity: '主动权益',
      cat_index: '指数 / 增强',
      cat_bond: '债券 / 固收+',
      cat_etf: '场内 ETF',
      poolColCode: '代码',
      poolColName: '名称',
      poolColCat: '类别',
      poolColScale: '规模（亿）',
      poolColM3: '近 3 月',
      poolColY1: '近 1 年',
      poolColMom60: '60 日动量',
      poolColMaxDD: '60 日最大回撤',
      poolColScore: '评分',
      poolColStatus: '状态',
      poolBuiltAt: '构建于 {0} · 交易日 {1}',
      poolNeedsRefresh: '基金池尚未构建',
      poolNeedsRefreshHint: '点右上角「刷新」抓取排名与净值，完成后可在这里筛选。',
      poolEmpty: '没有符合条件的基金',
      poolEmptyHint: '试试清空搜索词或切换类别。',
      poolTotal: '共 {0} 只',
      fundTitle: '基金详情',
      fundBasic: '基本信息',
      fundNavChart: '净值走势（近 250 个交易日）',
      fundIndicators: '技术指标',
      fundScore: '评分构成',
      fundAdvice: '操作建议',
      fundHoldings: '十大重仓',
      fundNoHoldings: '暂无重仓数据',
      fundWarnings: '数据警告',
      fundBuyable: '可申购',
      fundPaused: '暂停申购',
      fundMinBuy: '起购金额',
      fundFee: '申购费率',
      fundManager: '基金经理',
      fundSize: '规模',
      fundEstablish: '成立日期',
      fundRiskLevel: '风险等级',
      fundNavLabel: '净值 {0}（{1}）',
      fundNoChart: '净值数据不足，无法绘图',
      ind_r20: '20 日收益',
      ind_r60: '60 日收益',
      ind_r120: '120 日收益',
      ind_r250: '250 日收益',
      ind_vol: '年化波动',
      ind_sharpe: '夏普比率',
      ind_maxdd: '三年最大回撤',
      ind_rsi: 'RSI(14)',

      paperTitle: '模拟盘',
      paperSub: '双账户：实盘镜像 / 策略模拟；只记账，不接触真实账户',
      paperAccounts: '账户',
      paperNoAccounts: '还没有模拟盘账户',
      paperNoAccountsHint: '创建一个「策略模拟」账户（虚拟资金）开始记录，或创建「实盘镜像」手工对照。',
      paperCreate: '创建账户',
      paperCreateTitle: '新建模拟账户',
      paperName: '账户名称',
      paperKind: '账户类型',
      kind_mirror: '实盘镜像',
      kind_virtual: '策略模拟',
      paperInitialCash: '初始资金（元）',
      paperCreateSubmit: '创建',
      paperCash: '可用现金',
      paperMarketValue: '持仓市值',
      paperTotal: '总资产',
      paperPending: '待确认',
      paperPositions: '持仓',
      paperNoPositions: '暂无持仓',
      paperTransactions: '交易流水',
      paperNoTransactions: '暂无交易记录',
      paperTradeTitle: '记账',
      paperTradeType: '交易类型',
      tx_buy: '买入',
      tx_sell: '卖出',
      tx_dividend: '分红',
      tx_cashIn: '入金',
      tx_cashOut: '出金',
      paperCode: '基金代码',
      paperAmount: '金额（元）',
      paperShares: '份额',
      paperNav: '成交净值',
      paperNavOptional: '留空 = 待净值确认',
      paperConfidence: '信心',
      paperNote: '备注',
      paperNotePlaceholder: '为什么买 / 卖（可选）',
      paperSubmit: '记录交易',
      paperTradeDone: '已记录，待确认的流水会在收盘后按净值补全',
      status_pending: '待确认',
      status_done: '已确认',
      status_canceled: '已取消',
      paperDelete: '删除',
      paperDeleteConfirm: '确认删除？',
      paperMetrics: '绩效指标',
      metric_totalReturn: '总收益',
      metric_annualized: '年化收益',
      metric_maxDrawdown: '最大回撤',
      metric_volatility: '波动率',
      metric_sharpe: '夏普',
      metric_winRate: '胜率',
      metric_benchmarkReturn: '基准收益',
      metric_excess: '超额收益',
      metric_days: '统计天数',
      paperSnapshots: '资产曲线',
      paperSnapshotEmpty: '快照不足，收盘作业后自动生成每日快照',
      paperNavPending: '待确认',
      paperBuyHint: '15:00 前按当日净值确认；15:00 后顺延至下一交易日',
      paperAccountSelect: '选择账户',
      paperCreated: '账户已创建',
      paperDeleted: '流水已删除',
      paperTradeError: '记账失败',
      paperInvalidCode: '请输入 6 位基金代码',
      paperRequiredAmount: '请输入有效的金额或份额',
      metricEmpty: '数据不足，暂无法计算',
      paperNoAccountHint: '先创建账户，再记录第一笔交易。',

      reviewTitle: '复盘',
      reviewSub: '日 / 周 / 月复盘报告，含持仓变化与建议对照',
      reviewGenerate: '生成今日复盘',
      reviewGenerating: '生成中…',
      reviewType: '类型',
      type_daily: '日报',
      type_weekly: '周报',
      type_monthly: '月报',
      reviewFilterAll: '全部',
      reviewEmpty: '还没有复盘报告',
      reviewEmptyHint: '点「生成今日复盘」生成第一份日报，之后每天收盘作业也会自动生成。',
      reviewDate: '日期',
      reviewTypeCol: '类型',
      reviewView: '查看',
      reviewDetail: '复盘详情',
      reviewMarkdownEmpty: '该报告没有 markdown 正文，下面展示摘要数据。',
      reviewMetrics: '本期指标',
      reviewHoldings: '持仓',
      reviewChanges: '变动',
      reviewNotes: '备注',
      reviewGenerated: '复盘已生成',
      reviewSelectHint: '选择左侧报告查看详情',
      reviewFileMissing: '报告文件缺失',
      reviewNoReports: '暂无报告',

      setTitle: '哈基金设置',
      setSub: '交易偏好、定时任务、数据源与风险声明（改动保存到本地 config.json）',
      prefTitle: '交易偏好',
      prefSub: '风险档位决定基金池门槛、仓位上限与止损线',
      riskTier: '风险偏好',
      riskTierHint: '最大可接受回撤（风险档位）',
      riskTier_veryLow: '极低风险',
      riskTier_low: '低风险',
      riskTier_mid: '中风险',
      riskTier_midHigh: '中高风险',
      riskTier_high: '高风险',
      riskDrawdown: '最大回撤 {0}',
      horizon: '投资期限',
      horizon_short: '短线（≤3 个月）',
      horizon_mid: '中线（3~12 个月）',
      horizon_long: '长线（≥1 年）',
      recommendCount: '推荐条数',
      selTitle: '选品流程',
      selSub: '决定「哪些基金能进推荐榜」；改完需重新构建基金池生效',
      selMode: '选品模式',
      selMode_full: '全池打分（推荐）',
      selMode_legacy: '旧逻辑（收益预筛）',
      selModeHint_full: '过闸后全池横向打分 → 反追高 → 去重 → 取前 N；回测超额 +4.9%（2015–2025）',
      selModeHint_legacy: '先按近 1 年收益切长/短名单，再在短名单里打分；回测超额 −0.2%',
      selAntiChase: '反追高',
      selAntiChaseHint: '剔除近 3 个月涨幅排在全池前 10% 的基金（避免买在板块顶）',
      selDedupe: 'A/C 份额去重',
      selDedupeHint: '同一只基金的 A/C 份额只留一只',
      selTheme: '同主题上限',
      selThemeHint: '名称含相同 4 字片段的最多几只（0 = 不限）',
      selAlloc: '组合层：按目标仓位分配',
      selAllocHint: '开启后先定权益/债券目标权重，再在各自袖内选品；单只 ≤15%、同主题 ≤30%。回测显示它会降低收益、只在部分年份改善回撤，建议小资金试。',
      selEquityTarget: '权益目标仓位',
      selEquityTargetHint: '30%–90%，其余为债券（0–10% 可能留现金）。仅组合层开启时生效。',
      poolAlloc: '目标权益 {0}% / 债券 {1}%',
      categoriesTitle: '基金池类别',
      categoryCheck: '覆盖类别',
      weightsTitle: '评分权重',
      weightsHint: '六维权重，保存时自动归一到 100',
      weight_momentum: '动量',
      weight_trend: '趋势',
      weight_riskAdjusted: '风险调整',
      weight_drawdown: '回撤',
      weight_quality: '质量',
      weight_macro: '宏观',
      weightsSum: '当前合计 {0}',
      scheduleTitle: '定时任务',
      scheduleSub: '只在 DSH 打开时执行；启动后会补跑错过的任务',
      intraday: '盘中快照',
      close: '收盘作业',
      catchUp: '启动补跑',
      minutes: '分钟',
      benchmarkTitle: '基准',
      benchmark: '业绩基准',
      paperFeesTitle: '模拟盘费率',
      buyFeeDiscount: '申购费折扣',
      redeemLt7d: '赎回费（<7 天，%）',
      redeemLt1y: '赎回费（7 天~1 年，%）',
      redeemGe1y: '赎回费（≥1 年，%）',
      etfRate: 'ETF 佣金率（%）',
      etfMin: 'ETF 最低佣金（元）',
      planTitle: '定投计划',
      planSub: '每期金额会按推荐榜自动分配到 N 只基金',
      planEnabled: '启用定投计划',
      planFrequency: '频率',
      planWeekday: '每周几',
      planMonthDay: '每月几号',
      planAmountYuan: '每期金额（元）',
      planHoldCount: '持有标的数',
      weekday1: '周一',
      weekday2: '周二',
      weekday3: '周三',
      weekday4: '周四',
      weekday5: '周五',
      webuiTitle: '网页版',
      webuiSub: '浏览器里看今日推荐、自选跟踪与实盘镜像（只监听本机 127.0.0.1，不需要 DSH 登录）',
      webuiAddr: '地址',
      webuiOpen: '在浏览器打开',
      webuiCopy: '复制地址',
      webuiCopied: '地址已复制',
      dataTitle: '数据源',
      dataSub: '数据全部来自第三方公开接口，只读、不登录',
      dataDir: '数据目录',
      dataFresh: '数据新鲜度',
      refreshAll: '立即刷新全部数据',
      settingsSave: '保存设置',
      settingsSaved: '设置已保存',
      settingsResetHint: '恢复默认值会覆盖当前配置（需要再点保存）',
      settingsReset: '恢复默认',
      invalidTime: '时间格式应为 HH:MM',
      invalidNumber: '存在非法数字',
      weightsAdjusted: '权重已按比例归一到 100',
      atLeastOneCategory: '至少选择一个基金类别',
      saveLabel: '保存',
      macroTitleShort: '宏观',
      dataRefreshWarn: '刷新完成，但有警告：{0}',
      statusDataFreshness: '数据更新时间',
      statusFreshMacro: '宏观',
      statusFreshPool: '基金池',
      statusPaperAccounts: '模拟盘账户',
      statusScheduler: '调度',

      toast_refreshed: '数据刷新完成',
      toast_refreshWarn: '刷新完成，有 {0} 条警告',
      toast_plan: '定投计划已生成',
      toast_trade: '交易已记录',
      toast_deleted: '已删除',
      toast_account: '账户已创建',
      toast_report: '复盘已生成',
      toast_saved: '设置已保存',
      toast_reset: '已恢复默认配置',
    }

    const en = {
      title: 'Hajijin',
      subtitle: 'Retail fund assistant · advice and steps only, no account access, no orders',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      loading: 'Loading…',
      retry: 'Retry',
      close: 'Close',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      reset: 'Reset defaults',
      cancel: 'Cancel',
      confirm: 'Confirm',
      delete: 'Delete',
      all: 'All',
      search: 'Search',
      prevPage: 'Prev',
      nextPage: 'Next',
      pageInfo: 'Page {0} / {1}',
      totalCount: '{0} items',
      unitYi: '100M',
      unitYuan: 'CNY',
      unitDays: 'days',
      expand: 'Expand',
      collapse: 'Collapse',
      errorTitle: 'Load failed',
      loadFailed: 'Request failed',
      networkError: 'Network error. Make sure the host is running, then retry.',
      coreUnavailable: 'Data layer is being built, please retry later',
      refreshBusy: 'A refresh is already running, please retry later',
      stale: 'Data may be stale',
      updatedAt: 'Updated {0}',
      noData: 'No data',
      notAvailable: 'n/a',
      warnings: 'Warnings',
      disclaimerTitle: 'Risk notice',
      dataDisclaimer: 'Data comes from third-party public APIs and may be delayed, missing or wrong. NAV and fees are subject to fund company announcements.',
      generating: 'Generating…',
      generated: 'Generated',
      saveFailed: 'Save failed',
      refreshDone: 'Refresh complete',
      refreshDoneWarn: 'Refresh complete with {0} warning(s)',
      tabsAria: 'Hajijin tabs',

      tabToday: 'Today',
      tabPool: 'Fund pool',
      tabPaper: 'Paper',
      tabReview: 'Review',

      statusOk: 'API OK',
      statusOffline: 'API unreachable',
      statusChecking: 'Checking…',
      versionLabel: 'Version',
      dataDirLabel: 'Data dir',
      todayLabel: 'Today',
      tradingDay: 'trading day',
      nonTradingDay: 'non-trading day',
      modulesReady: 'Data layer ready',
      modulesPending: 'Data layer building',
      schedulerOn: 'Scheduler running',
      schedulerOff: 'Scheduler stopped',
      poolCountLabel: '{0} picks',
      paperAccountsLabel: '{0} paper account(s)',

      macroTitle: 'Macro',
      macroState: 'Macro state',
      macroState_easing: 'Easing',
      macroState_neutral: 'Neutral',
      macroState_tightening: 'Tightening',
      macroCpi: 'CPI YoY',
      macroPpi: 'PPI YoY',
      macroPmi: 'PMI',
      macroM2: 'M2 YoY',
      macroBond10y: '10Y bond',
      macroSignals: 'Signals',
      macroNoData: 'Macro data not refreshed yet',
      macroAsOf: 'As of {0}',
      recTitle: 'Today picks',
      recSub: 'Score = weighted six dimensions; click a row for steps and risks',
      recRank: '#',
      recCode: 'Code',
      recName: 'Name',
      recCategory: 'Category',
      recScore: 'Score',
      recParts: 'Parts',
      recAction: 'Action',
      recPosition: 'Position',
      recReason: 'Why',
      recEmpty: 'No recommendations yet',
      recEmptyHint: 'Refresh the fund pool (macro + ranking + NAV) and picks will appear here.',
      recNeedsRefresh: 'Fund pool not built yet',
      recNeedsRefreshHint: 'Click Refresh at the top right. It usually takes 1-3 minutes.',
      recBuiltAt: 'Built {0}',
      part_momentum: 'Momentum',
      part_trend: 'Trend',
      part_riskAdjusted: 'Risk-adj',
      part_drawdown: 'Drawdown',
      part_quality: 'Quality',
      part_macro: 'Macro',
      action_buy: 'Buy in batches',
      action_hold: 'Hold',
      action_observe: 'Watch',
      action_reduce: 'Reduce',
      action_avoid: 'Avoid',
      adviceTitle: 'Advice detail',
      adviceSteps: 'Steps',
      adviceStopLoss: 'Stop loss',
      adviceFees: 'Fees & settlement',
      adviceFeeBuy: 'Submit before 15:00 on a trading day to get that day NAV; shares confirm T+1. Redemption within 7 days usually costs 1.5%.',
      adviceFeeSell: 'Redemption fee by holding period: <7 days 1.5%, 7 days-1 year 0.5%, >=1 year usually free (subject to fund announcement).',
      adviceRisks: 'Risks',
      adviceConfidence: 'Confidence',
      adviceBatches: 'Batches',
      adviceAmountPerBatch: 'Per batch',
      advicePositionCap: 'Position cap',
      adviceMinBuy: 'Min purchase',
      adviceNoDetail: 'No full advice for this fund',
      planTitle: 'DCA plan',
      planSub: 'Allocate each period by the recommendation ranking',
      planEmpty: 'No DCA plan yet',
      planEmptyHint: 'Generate a plan to see frequency, next dates, per-fund amounts and setup steps.',
      planFrequency: 'Frequency',
      planFreq_weekly: 'Weekly',
      planFreq_biweekly: 'Biweekly',
      planFreq_monthly: 'Monthly',
      planNextDate: 'Next date',
      planAmount: 'Amount per period',
      planHoldCount: 'Holdings',
      planAllocations: 'Allocation',
      planWeight: 'Weight',
      planSteps: 'Setup steps',
      planNote: 'Note',
      planGenerate: 'Generate plan',
      planRegenerate: 'Regenerate',
      planGeneratedAt: 'Generated {0}',
      planConfigLabel: 'Plan params',
      planNextDates: 'Upcoming dates',
      planNeedRefresh: 'Recommendations are required first',

      poolTitle: 'Fund pool',
      poolSub: 'Long list screen → short list score → picks',
      poolSubFull: 'Full-pool scoring → anti-chase → dedupe → picks',
      poolSubLegacy: 'Long list screen → short list score → picks',
      poolAntiChased: '{0} dropped by anti-chase',
      poolSearch: 'Search code / name / pinyin',
      poolSort: 'Sort',
      sort_score: 'Score',
      sort_mom60: '60d momentum',
      sort_drawdown: 'Max drawdown',
      sort_scale: 'Scale',
      sortOrder: 'Order',
      catAll: 'All categories',
      cat_equity: 'Active equity',
      cat_index: 'Index / enhanced',
      cat_bond: 'Bond / fixed income',
      cat_etf: 'On-exchange ETF',
      poolColCode: 'Code',
      poolColName: 'Name',
      poolColCat: 'Category',
      poolColScale: 'Scale (100M)',
      poolColM3: '3M',
      poolColY1: '1Y',
      poolColMom60: '60d momentum',
      poolColMaxDD: '60d max DD',
      poolColScore: 'Score',
      poolColStatus: 'Status',
      poolBuiltAt: 'Built {0} · trade date {1}',
      poolNeedsRefresh: 'Fund pool not built yet',
      poolNeedsRefreshHint: 'Click Refresh to fetch ranking and NAV, then filter here.',
      poolEmpty: 'No funds match',
      poolEmptyHint: 'Try clearing the search or switching category.',
      poolTotal: '{0} funds',
      fundTitle: 'Fund detail',
      fundBasic: 'Basics',
      fundNavChart: 'NAV trend (last 250 trading days)',
      fundIndicators: 'Indicators',
      fundScore: 'Score breakdown',
      fundAdvice: 'Advice',
      fundHoldings: 'Top holdings',
      fundNoHoldings: 'No holdings data',
      fundWarnings: 'Warnings',
      fundBuyable: 'Open',
      fundPaused: 'Suspended',
      fundMinBuy: 'Min purchase',
      fundFee: 'Purchase fee',
      fundManager: 'Manager',
      fundSize: 'Scale',
      fundEstablish: 'Established',
      fundRiskLevel: 'Risk level',
      fundNavLabel: 'NAV {0} ({1})',
      fundNoChart: 'Not enough NAV data to draw',
      ind_r20: '20d return',
      ind_r60: '60d return',
      ind_r120: '120d return',
      ind_r250: '250d return',
      ind_vol: 'Annual vol',
      ind_sharpe: 'Sharpe',
      ind_maxdd: '3y max drawdown',
      ind_rsi: 'RSI(14)',

      paperTitle: 'Paper trading',
      paperSub: 'Two accounts: real mirror / strategy simulation; bookkeeping only',
      paperAccounts: 'Accounts',
      paperNoAccounts: 'No paper account yet',
      paperNoAccountsHint: 'Create a strategy-simulation account (virtual cash) to start, or a real-mirror account for manual tracking.',
      paperCreate: 'Create account',
      paperCreateTitle: 'New paper account',
      paperName: 'Account name',
      paperKind: 'Account type',
      kind_mirror: 'Real mirror',
      kind_virtual: 'Strategy sim',
      paperInitialCash: 'Initial cash (CNY)',
      paperCreateSubmit: 'Create',
      paperCash: 'Cash',
      paperMarketValue: 'Market value',
      paperTotal: 'Total assets',
      paperPending: 'Pending',
      paperPositions: 'Positions',
      paperNoPositions: 'No positions',
      paperTransactions: 'Transactions',
      paperNoTransactions: 'No transactions',
      paperTradeTitle: 'Book trade',
      paperTradeType: 'Type',
      tx_buy: 'Buy',
      tx_sell: 'Sell',
      tx_dividend: 'Dividend',
      tx_cashIn: 'Cash in',
      tx_cashOut: 'Cash out',
      paperCode: 'Fund code',
      paperAmount: 'Amount (CNY)',
      paperShares: 'Shares',
      paperNav: 'NAV',
      paperNavOptional: 'blank = wait for NAV',
      paperConfidence: 'Confidence',
      paperNote: 'Note',
      paperNotePlaceholder: 'Why buy / sell (optional)',
      paperSubmit: 'Book trade',
      paperTradeDone: 'Booked; pending trades get NAV-filled at close',
      status_pending: 'Pending',
      status_done: 'Done',
      status_canceled: 'Canceled',
      paperDelete: 'Delete',
      paperDeleteConfirm: 'Confirm delete?',
      paperMetrics: 'Metrics',
      metric_totalReturn: 'Total return',
      metric_annualized: 'Annualized',
      metric_maxDrawdown: 'Max drawdown',
      metric_volatility: 'Volatility',
      metric_sharpe: 'Sharpe',
      metric_winRate: 'Win rate',
      metric_benchmarkReturn: 'Benchmark',
      metric_excess: 'Excess',
      metric_days: 'Days',
      paperSnapshots: 'Equity curve',
      paperSnapshotEmpty: 'Not enough snapshots; daily snapshots are taken at close',
      paperNavPending: 'Pending',
      paperBuyHint: 'Before 15:00 uses today NAV; after 15:00 rolls to next trading day',
      paperAccountSelect: 'Select account',
      paperCreated: 'Account created',
      paperDeleted: 'Transaction deleted',
      paperTradeError: 'Booking failed',
      paperInvalidCode: 'Enter a 6-digit fund code',
      paperRequiredAmount: 'Enter a valid amount or shares',
      metricEmpty: 'Not enough data to compute',
      paperNoAccountHint: 'Create an account first, then book the first trade.',

      reviewTitle: 'Review',
      reviewSub: 'Daily / weekly / monthly review with holdings and advice comparison',
      reviewGenerate: 'Generate today review',
      reviewGenerating: 'Generating…',
      reviewType: 'Type',
      type_daily: 'Daily',
      type_weekly: 'Weekly',
      type_monthly: 'Monthly',
      reviewFilterAll: 'All',
      reviewEmpty: 'No review yet',
      reviewEmptyHint: 'Generate today review to create the first daily report. The close job will also generate one each day.',
      reviewDate: 'Date',
      reviewTypeCol: 'Type',
      reviewView: 'View',
      reviewDetail: 'Review detail',
      reviewMarkdownEmpty: 'This report has no markdown body; summary data follows.',
      reviewMetrics: 'Period metrics',
      reviewHoldings: 'Holdings',
      reviewChanges: 'Changes',
      reviewNotes: 'Notes',
      reviewGenerated: 'Review generated',
      reviewSelectHint: 'Select a report on the left',
      reviewFileMissing: 'Report file missing',
      reviewNoReports: 'No reports',

      setTitle: 'Hajijin settings',
      setSub: 'Preferences, schedules, data sources and risk notice (saved to local config.json)',
      prefTitle: 'Trading preferences',
      prefSub: 'Risk tier drives pool gates, position caps and stop loss',
      riskTier: 'Risk preference',
      riskTierHint: 'Max acceptable drawdown',
      riskTier_veryLow: 'Very low',
      riskTier_low: 'Low',
      riskTier_mid: 'Mid',
      riskTier_midHigh: 'Mid-high',
      riskTier_high: 'High',
      riskDrawdown: 'Max drawdown {0}',
      horizon: 'Horizon',
      horizon_short: 'Short (<=3 months)',
      horizon_mid: 'Mid (3-12 months)',
      horizon_long: 'Long (>=1 year)',
      recommendCount: 'Recommendation count',
      selTitle: 'Selection pipeline',
      selSub: 'Decides what can enter the ranking; rebuild the pool to apply',
      selMode: 'Mode',
      selMode_full: 'Full-pool scoring (recommended)',
      selMode_legacy: 'Legacy (return pre-filter)',
      selModeHint_full: 'Score the whole gated pool → anti-chase → dedupe → top N; +4.9% excess in 2015-2025 backtest',
      selModeHint_legacy: 'Pre-filter by 1y return, then score the short list; -0.2% excess',
      selAntiChase: 'Anti-chase',
      selAntiChaseHint: 'Drop funds whose 3-month return is in the top 10% of the pool',
      selDedupe: 'A/C dedupe',
      selDedupeHint: 'Keep only one share class per fund',
      selTheme: 'Theme cap',
      selThemeHint: 'Max funds sharing a 4-char name fragment (0 = no cap)',
      selAlloc: 'Portfolio layer: target weights',
      selAllocHint: 'When on, equity/bond targets are set first and funds are picked within each sleeve; single fund <=15%, single theme <=30%. Backtests show lower return and only occasional drawdown relief — try with small size.',
      selEquityTarget: 'Equity target',
      selEquityTargetHint: '30%–90%; the rest goes to bonds (0–10% may stay in cash). Only applies when the portfolio layer is on.',
      poolAlloc: 'Target equity {0}% / bonds {1}%',
      categoriesTitle: 'Pool categories',
      categoryCheck: 'Categories',
      weightsTitle: 'Score weights',
      weightsHint: 'Six dimensions; normalized to 100 on save',
      weight_momentum: 'Momentum',
      weight_trend: 'Trend',
      weight_riskAdjusted: 'Risk-adj',
      weight_drawdown: 'Drawdown',
      weight_quality: 'Quality',
      weight_macro: 'Macro',
      weightsSum: 'Current sum {0}',
      scheduleTitle: 'Schedules',
      scheduleSub: 'Runs only while DSH is open; missed jobs catch up on start',
      intraday: 'Intraday snapshot',
      close: 'Close job',
      catchUp: 'Catch up',
      minutes: 'minutes',
      benchmarkTitle: 'Benchmark',
      benchmark: 'Performance benchmark',
      paperFeesTitle: 'Paper fees',
      buyFeeDiscount: 'Purchase fee discount',
      redeemLt7d: 'Redemption (<7d, %)',
      redeemLt1y: 'Redemption (7d-1y, %)',
      redeemGe1y: 'Redemption (>=1y, %)',
      etfRate: 'ETF commission rate (%)',
      etfMin: 'ETF min commission (CNY)',
      planTitle: 'DCA plan',
      planSub: 'Period amount is allocated across N funds by ranking',
      planEnabled: 'Enable DCA plan',
      planFrequency: 'Frequency',
      planWeekday: 'Weekday',
      planMonthDay: 'Month day',
      planAmountYuan: 'Amount per period (CNY)',
      planHoldCount: 'Holdings count',
      weekday1: 'Mon',
      weekday2: 'Tue',
      weekday3: 'Wed',
      weekday4: 'Thu',
      weekday5: 'Fri',
      webuiTitle: 'Web page',
      webuiSub: 'Open today picks, watchlist and the live mirror in a browser (127.0.0.1 only, no DSH login)',
      webuiAddr: 'Address',
      webuiOpen: 'Open in browser',
      webuiCopy: 'Copy address',
      webuiCopied: 'Address copied',
      dataTitle: 'Data sources',
      dataSub: 'All data from third-party public APIs; read-only, no login',
      dataDir: 'Data dir',
      dataFresh: 'Data freshness',
      refreshAll: 'Refresh all data now',
      settingsSave: 'Save settings',
      settingsSaved: 'Settings saved',
      settingsResetHint: 'Reset overwrites current values (click Save to persist)',
      settingsReset: 'Reset defaults',
      invalidTime: 'Time must be HH:MM',
      invalidNumber: 'Invalid number',
      weightsAdjusted: 'Weights normalized to 100',
      atLeastOneCategory: 'Select at least one category',
      saveLabel: 'Save',
      macroTitleShort: 'Macro',
      dataRefreshWarn: 'Refresh finished with warnings: {0}',
      statusDataFreshness: 'Last data update',
      statusFreshMacro: 'Macro',
      statusFreshPool: 'Pool',
      statusPaperAccounts: 'Paper accounts',
      statusScheduler: 'Scheduler',

      toast_refreshed: 'Data refreshed',
      toast_refreshWarn: 'Refresh finished with {0} warning(s)',
      toast_plan: 'DCA plan generated',
      toast_trade: 'Trade booked',
      toast_deleted: 'Deleted',
      toast_account: 'Account created',
      toast_report: 'Review generated',
      toast_saved: 'Settings saved',
      toast_reset: 'Defaults restored',
    }

    const TEXT = { zh, en }

    // ------------------------------------------------------------------ i18n
    const LocaleContext = React.createContext(null)

    function formatArgs(text, args) {
      return String(text).replace(/\{(\d+)\}/g, (m, i) => {
        const v = args[Number(i)]
        return v === undefined || v === null ? m : String(v)
      })
    }

    function makeT(ctx) {
      let bound = null
      try {
        if (ctx && ctx.locale && typeof ctx.locale.bind === 'function') bound = ctx.locale.bind(NS)
      } catch {
        bound = null
      }
      const missing = new Set()
      return function t(key, ...args) {
        let out = null
        try {
          if (typeof bound === 'function') out = bound(key)
        } catch {
          out = null
        }
        if (typeof out !== 'string' || out === key || out === '') {
          const dict = (TEXT.zh && TEXT.zh[key]) || (TEXT.en && TEXT.en[key])
          if (dict === undefined) {
            if (!missing.has(key)) {
              missing.add(key)
              if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-hajijin] missing i18n key:', key)
            }
            return key
          }
          out = dict
        }
        return formatArgs(out, args)
      }
    }

    function useT() {
      const t = React.useContext(LocaleContext)
      return typeof t === 'function' ? t : null
    }

    // ------------------------------------------------------------------ 格式化
    function numOrNull(v) {
      const n = typeof v === 'number' ? v : Number(v)
      return Number.isFinite(n) ? n : null
    }

    function fmtPct(v, digits = 2) {
      const n = numOrNull(v)
      return n === null ? '—' : (n * 100).toFixed(digits) + '%'
    }

    function fmtSignedPct(v, digits = 2) {
      const n = numOrNull(v)
      if (n === null) return '—'
      const s = (n * 100).toFixed(digits) + '%'
      return n > 0 ? '+' + s : s
    }

    function fmtMoney(v, digits = 2) {
      const n = numOrNull(v)
      if (n === null) return '—'
      try {
        return '¥' + n.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: digits })
      } catch {
        return '¥' + n.toFixed(digits)
      }
    }

    function fmtNum(v, digits = 2) {
      const n = numOrNull(v)
      return n === null ? '—' : n.toFixed(digits)
    }

    function fmtInt(v) {
      const n = numOrNull(v)
      return n === null ? '—' : String(Math.round(n))
    }

    function fmtDate(v) {
      if (!v) return '—'
      const s = String(v)
      return s.length >= 10 ? s.slice(0, 10) : s
    }

    function fmtTime(v) {
      if (!v) return '—'
      return String(v).slice(0, 5)
    }

    function pctNorm(v) {
      const n = numOrNull(v)
      if (n === null) return null
      return Math.abs(n) <= 1 ? n * 100 : n
    }

    function fmtCapPct(v) {
      const n = pctNorm(v)
      return n === null ? '—' : n.toFixed(1) + '%'
    }

    function cls(...names) {
      return names.filter(Boolean).join(' ')
    }

    function todayShanghaiClient() {
      return new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
    }

    // ------------------------------------------------------------------ 请求
    async function apiRequest(path, opts = {}) {
      const init = { method: opts.method || 'GET', credentials: 'same-origin', headers: {} }
      if (opts.body !== undefined) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(opts.body)
      }
      let res
      try {
        res = await fetch(API + path, init)
      } catch (cause) {
        const err = new Error((cause && cause.message) || 'network error')
        err.code = 'network'
        err.cause = cause
        throw err
      }
      let payload = null
      try {
        payload = await res.json()
      } catch {
        payload = null
      }
      if (!res.ok || !payload || payload.ok !== true) {
        const info = (payload && payload.error) || {}
        const err = new Error(info.message || 'HTTP ' + res.status)
        err.code = info.code || 'http_error'
        err.status = res.status
        err.detail = info.detail
        throw err
      }
      return payload.data
    }

    function requestErrorText(t, err) {
      if (!err) return ''
      if (err.code === 'network') return t('networkError')
      if (err.code === 'unavailable' || err.code === 'core-unavailable' || (err.status === 503)) return t('coreUnavailable')
      if (err.code === 'busy' || err.status === 409) return t('refreshBusy')
      return (err && err.message) || t('loadFailed')
    }

    // ------------------------------------------------------------------ hooks
    function useApi(path, version) {
      const [state, setState] = React.useState({ status: path ? 'loading' : 'idle', data: null, error: null })
      const [nonce, setNonce] = React.useState(0)
      const ver = version === undefined ? 0 : version
      React.useEffect(() => {
        if (!path) {
          setState({ status: 'idle', data: null, error: null })
          return undefined
        }
        let alive = true
        setState({ status: 'loading', data: null, error: null })
        apiRequest(path)
          .then((data) => {
            if (alive) setState({ status: 'ok', data, error: null })
          })
          .catch((err) => {
            if (alive) setState({ status: 'error', data: null, error: err })
          })
        return () => {
          alive = false
        }
      }, [path, ver, nonce])
      const reload = React.useCallback(() => setNonce((n) => n + 1), [])
      return { status: state.status, data: state.data, error: state.error, reload }
    }

    function useDebounced(value, delay) {
      const [out, setOut] = React.useState(value)
      React.useEffect(() => {
        const timer = setTimeout(() => setOut(value), delay || 300)
        return () => clearTimeout(timer)
      }, [value, delay])
      return out
    }

    function useToasts() {
      const [items, setItems] = React.useState([])
      const idRef = React.useRef(0)
      const timers = React.useRef(new Map())
      React.useEffect(() => {
        const map = timers.current
        return () => {
          for (const timer of map.values()) clearTimeout(timer)
          map.clear()
        }
      }, [])
      const notify = React.useCallback((kind, message) => {
        const id = ++idRef.current
        setItems((list) => list.concat({ id, kind, message }))
        const timer = setTimeout(() => {
          timers.current.delete(id)
          setItems((list) => list.filter((x) => x.id !== id))
        }, 4200)
        timers.current.set(id, timer)
        return id
      }, [])
      const dismiss = React.useCallback((id) => {
        const timer = timers.current.get(id)
        if (timer) {
          clearTimeout(timer)
          timers.current.delete(id)
        }
        setItems((list) => list.filter((x) => x.id !== id))
      }, [])
      return { items, notify, dismiss }
    }

    // ------------------------------------------------------------------ 样式
    const CSS = `
.hj-app{
  box-sizing:border-box;
  --hj-text: var(--dsw-alias-label-primary, #1d2733);
  --hj-text-2: var(--dsw-alias-label-secondary, #5b6673);
  --hj-text-3: var(--dsw-alias-label-tertiary, #8a94a1);
  --hj-bg: var(--dsw-alias-bg-layer-1, #ffffff);
  --hj-bg-2: var(--dsw-alias-bg-layer-2, #f6f8fa);
  --hj-bg-3: var(--dsw-alias-bg-layer-3, #eef2f5);
  --hj-border: var(--dsw-alias-border-l2, rgba(120,132,146,.22));
  --hj-border-strong: var(--dsw-alias-border-l3, rgba(120,132,146,.38));
  --hj-brand: var(--dsw-alias-brand-primary, #0e9384);
  --hj-brand-2: var(--dsw-alias-brand-secondary, #0f766e);
  --hj-accent: #0e9384;
  --hj-accent-2: #0b7c70;
  --hj-brand-weak: rgba(14,147,132,.10);
  --hj-success: var(--dsw-alias-state-success-primary, #0e8a5f);
  --hj-warn: var(--dsw-alias-state-warn-primary, #b26a00);
  --hj-danger: var(--dsw-alias-state-error-primary, #c0392b);
  --hj-shadow: var(--dsw-shadow-lv1, 0 1px 2px rgba(16,24,40,.06));
  color:var(--hj-text);
  background:var(--hj-bg);
  font-size:13px;
  line-height:1.55;
  padding:20px 22px 28px;
  min-height:100%;
  width:100%;
}
.hj-app *,.hj-app *::before,.hj-app *::after{box-sizing:border-box}
/* 主面板要自己当滚动容器（宿主主面板惯例 height:100% + overflow:auto）。
   否则内容把外层 grid 行撑高，左侧主侧栏的会话列表就失去滚动范围。 */
.hj-app--main{height:100%;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain}
.hj-app input,.hj-app select,.hj-app textarea,.hj-app button{font:inherit;color:inherit}
@media (prefers-color-scheme: dark){
  .hj-app{
    --hj-text: var(--dsw-alias-label-primary, #e6edf3);
    --hj-text-2: var(--dsw-alias-label-secondary, #b3bdc9);
    --hj-text-3: var(--dsw-alias-label-tertiary, #8b95a3);
    --hj-bg: var(--dsw-alias-bg-layer-1, #161b22);
    --hj-bg-2: var(--dsw-alias-bg-layer-2, #1c232c);
    --hj-bg-3: var(--dsw-alias-bg-layer-3, #232b36);
    --hj-border: var(--dsw-alias-border-l2, rgba(160,170,180,.2));
    --hj-brand-weak: rgba(20,184,166,.14);
    --hj-accent: #14b8a6;
    --hj-accent-2: #0d9488;
  }
}
.hj-wrap{max-width:1180px;margin:0 auto}
.hj-header{display:flex;flex-wrap:wrap;align-items:flex-start;gap:12px;justify-content:space-between;margin-bottom:16px}
.hj-title{font-size:22px;font-weight:650;letter-spacing:.2px;margin:0;display:flex;align-items:center;gap:8px}
.hj-title-dot{width:10px;height:10px;border-radius:3px;background:linear-gradient(135deg,var(--hj-brand),var(--hj-brand-2));display:inline-block;transform:rotate(45deg)}
.hj-sub{color:var(--hj-text-2);margin-top:4px;font-size:12px}
.hj-header-right{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.hj-pill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;border:1px solid var(--hj-border);background:var(--hj-bg-2);color:var(--hj-text-2);font-size:12px;white-space:nowrap}
.hj-pill-dot{width:7px;height:7px;border-radius:50%;background:var(--hj-text-3)}
.hj-pill--ok .hj-pill-dot{background:var(--hj-success)}
.hj-pill--warn .hj-pill-dot{background:var(--hj-warn)}
.hj-pill--err .hj-pill-dot{background:var(--hj-danger)}
.hj-pill--brand{border-color:var(--hj-brand);color:var(--hj-brand);background:var(--hj-brand-weak)}
.hj-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:1px solid var(--hj-border);background:var(--hj-bg);border-radius:8px;padding:6px 12px;cursor:pointer;font-size:12px;transition:background .15s,border-color .15s;white-space:nowrap}
.hj-btn:hover{background:var(--hj-bg-3);border-color:var(--hj-border-strong)}
.hj-btn:disabled{opacity:.55;cursor:not-allowed}
.hj-btn--primary{background:var(--hj-accent);border-color:var(--hj-accent);color:#fff}
.hj-btn--primary:hover{background:var(--hj-accent-2);border-color:var(--hj-accent-2)}
.hj-app button.hj-btn--primary{color:#fff}
.hj-app button.hj-btn--primary:disabled{color:rgba(255,255,255,.85)}
.hj-btn--ghost{background:transparent;border-color:transparent;color:var(--hj-text-2)}
.hj-btn--ghost:hover{background:var(--hj-bg-3);border-color:transparent}
.hj-btn--danger{color:var(--hj-danger);border-color:var(--hj-border)}
.hj-btn--small{padding:3px 8px;font-size:11px;border-radius:6px}
.hj-tabs{display:flex;gap:4px;border-bottom:1px solid var(--hj-border);margin-bottom:16px;overflow-x:auto}
.hj-tab{appearance:none;border:none;background:transparent;padding:9px 14px;cursor:pointer;color:var(--hj-text-2);font-size:13px;border-bottom:2px solid transparent;margin-bottom:-1px;white-space:nowrap}
.hj-tab:hover{color:var(--hj-text)}
.hj-tab--active{color:var(--hj-brand);border-bottom-color:var(--hj-brand);font-weight:600}
.hj-card{border:1px solid var(--hj-border);border-radius:12px;background:var(--hj-bg);box-shadow:var(--hj-shadow);padding:14px 16px;margin-bottom:16px;overflow:hidden}
.hj-card--flat{box-shadow:none;background:var(--hj-bg-2)}
.hj-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:10px;flex-wrap:wrap}
.hj-card-title{font-size:14px;font-weight:600;display:flex;align-items:center;gap:8px}
.hj-card-sub{color:var(--hj-text-3);font-size:12px;margin-top:2px}
.hj-card-right{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.hj-grid{display:grid;gap:12px}
.hj-grid--2{grid-template-columns:repeat(2,minmax(0,1fr))}
.hj-grid--3{grid-template-columns:repeat(3,minmax(0,1fr))}
.hj-grid--4{grid-template-columns:repeat(4,minmax(0,1fr))}
.hj-grid--6{grid-template-columns:repeat(6,minmax(0,1fr))}
.hj-grid--2-1{grid-template-columns:minmax(0,2.2fr) minmax(290px,1fr)}
.hj-stat{border:1px solid var(--hj-border);border-radius:10px;padding:10px 12px;background:var(--hj-bg-2)}
.hj-stat-label{color:var(--hj-text-3);font-size:11px;margin-bottom:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hj-stat-value{font-size:16px;font-weight:600;font-variant-numeric:tabular-nums}
.hj-stat-value--sm{font-size:13px;font-weight:600}
.hj-badge{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:11px;border:1px solid var(--hj-border);background:var(--hj-bg-2);color:var(--hj-text-2);white-space:nowrap}
.hj-badge--buy{color:#fff;background:var(--hj-brand);border-color:var(--hj-brand)}
.hj-badge--hold{color:var(--hj-success);border-color:rgba(14,138,95,.4);background:rgba(14,138,95,.08)}
.hj-badge--neutral{color:var(--hj-text-2)}
.hj-badge--warn{color:var(--hj-warn);border-color:rgba(178,106,0,.4);background:rgba(178,106,0,.1)}
.hj-badge--danger{color:var(--hj-danger);border-color:rgba(192,57,43,.4);background:rgba(192,57,43,.08)}
.hj-badge--stale{color:var(--hj-warn);border-color:rgba(178,106,0,.4);background:rgba(178,106,0,.1)}
.hj-badge--muted{color:var(--hj-text-3)}
.hj-table-wrap{overflow-x:auto;margin:0 -4px}
.hj-table{width:100%;border-collapse:collapse;font-size:12px}
.hj-table th{color:var(--hj-text-3);font-weight:500;text-align:left;padding:7px 8px;border-bottom:1px solid var(--hj-border);white-space:nowrap}
.hj-table td{padding:7px 8px;border-bottom:1px solid var(--hj-border);vertical-align:middle}
.hj-table tbody tr:last-child td{border-bottom:none}
.hj-table tbody tr.hj-row--click{cursor:pointer}
.hj-table tbody tr.hj-row--click:hover{background:var(--hj-bg-2)}
.hj-table .hj-num{font-variant-numeric:tabular-nums;white-space:nowrap}
.hj-table th.hj-sortable{cursor:pointer;user-select:none}
.hj-table th.hj-sortable:hover{color:var(--hj-text)}
.hj-sort-active{color:var(--hj-brand)!important}
.hj-up{color:var(--hj-danger)}
.hj-down{color:var(--hj-success)}
.hj-parts{display:flex;gap:3px;align-items:flex-end;height:18px}
.hj-parts-bar{width:6px;border-radius:2px;background:var(--hj-brand);opacity:.75;min-height:2px}
.hj-parts-bar--empty{background:var(--hj-border)}
.hj-progress{height:5px;border-radius:999px;background:var(--hj-bg-3);overflow:hidden;min-width:42px}
.hj-progress-fill{height:100%;border-radius:999px;background:var(--hj-brand)}
.hj-progress-fill--warn{background:var(--hj-warn)}
.hj-progress-fill--danger{background:var(--hj-danger)}
.hj-kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:6px 14px;font-size:12px}
.hj-kv dt{color:var(--hj-text-3)}
.hj-kv dd{margin:0;text-align:right;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.hj-stars{letter-spacing:2px;color:var(--hj-brand);white-space:nowrap}
.hj-stars-off{color:var(--hj-border-strong)}
.hj-form{display:grid;gap:12px}
.hj-field{display:grid;gap:4px;min-width:0}
.hj-field-label{font-size:12px;color:var(--hj-text-2);display:flex;align-items:center;gap:6px}
.hj-field-hint{font-size:11px;color:var(--hj-text-3)}
.hj-input,.hj-select,.hj-textarea{border:1px solid var(--hj-border);border-radius:8px;background:var(--hj-bg);padding:6px 9px;font-size:12px;min-width:0;width:100%;outline:none}
.hj-input:focus,.hj-select:focus,.hj-textarea:focus{border-color:var(--hj-brand);box-shadow:0 0 0 2px var(--hj-brand-weak)}
.hj-textarea{resize:vertical;min-height:54px}
.hj-form-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;align-items:end}
.hj-check{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;user-select:none}
.hj-check input{accent-color:var(--hj-brand);margin:0}
.hj-range-row{display:grid;grid-template-columns:96px minmax(80px,1fr) 52px;align-items:center;gap:10px}
.hj-range-row input[type=range]{width:100%;accent-color:var(--hj-brand)}
.hj-range-val{text-align:right;font-variant-numeric:tabular-nums;color:var(--hj-text-2)}
.hj-radio-list{display:flex;flex-wrap:wrap;gap:8px}
.hj-radio{border:1px solid var(--hj-border);border-radius:8px;padding:6px 10px;cursor:pointer;font-size:12px;background:var(--hj-bg);display:flex;flex-direction:column;gap:1px;min-width:92px}
.hj-radio--active{border-color:var(--hj-brand);background:var(--hj-brand-weak);color:var(--hj-brand)}
.hj-radio small{color:var(--hj-text-3);font-size:10px}
.hj-radio--active small{color:var(--hj-brand);opacity:.85}
.hj-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px}
.hj-toolbar .hj-input{width:auto;flex:1;min-width:140px;max-width:260px}
.hj-spacer{flex:1}
.hj-muted{color:var(--hj-text-3)}
.hj-warn-text{color:var(--hj-warn)}
.hj-danger-text{color:var(--hj-danger)}
.hj-success-text{color:var(--hj-success)}
.hj-empty{border:1px dashed var(--hj-border-strong);border-radius:10px;padding:26px 18px;text-align:center;color:var(--hj-text-2);background:var(--hj-bg-2)}
.hj-empty-title{font-weight:600;color:var(--hj-text);margin-bottom:4px}
.hj-empty-hint{font-size:12px;color:var(--hj-text-3);max-width:520px;margin:0 auto}
.hj-empty-actions{margin-top:12px;display:flex;justify-content:center;gap:8px}
.hj-error{border:1px solid rgba(192,57,43,.35);background:rgba(192,57,43,.06);color:var(--hj-danger);border-radius:10px;padding:12px 14px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.hj-loading{display:flex;align-items:center;justify-content:center;gap:8px;padding:26px 12px;color:var(--hj-text-3)}
.hj-spinner{width:14px;height:14px;border-radius:50%;border:2px solid var(--hj-border);border-top-color:var(--hj-brand);animation:hj-spin .8s linear infinite}
@keyframes hj-spin{to{transform:rotate(360deg)}}
.hj-banner{border-radius:8px;padding:8px 12px;font-size:12px;margin-bottom:10px;border:1px solid var(--hj-border);background:var(--hj-bg-2);color:var(--hj-text-2);display:flex;gap:8px;align-items:flex-start}
.hj-banner--warn{border-color:rgba(178,106,0,.35);background:rgba(178,106,0,.08);color:var(--hj-warn)}
.hj-banner--err{border-color:rgba(192,57,43,.35);background:rgba(192,57,43,.06);color:var(--hj-danger)}
.hj-banner--info{border-color:rgba(14,147,132,.35);background:var(--hj-brand-weak);color:var(--hj-brand-2)}
.hj-chart{display:block;width:100%;height:auto;overflow:visible}
.hj-chart-wrap{margin-top:6px;border-radius:8px;background:var(--hj-bg-2);padding:8px 6px 4px}
.hj-chart-meta{display:flex;justify-content:space-between;font-size:11px;color:var(--hj-text-3);padding:0 4px}
.hj-list{margin:0;padding-left:18px}
.hj-list li{margin:2px 0}
.hj-steps{margin:0;padding-left:20px}
.hj-steps li{margin:3px 0}
.hj-chips{display:flex;flex-wrap:wrap;gap:6px}
.hj-divider{height:1px;background:var(--hj-border);margin:12px 0}
.hj-two-col{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:14px}
.hj-three-col{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}
.hj-detail-row td{background:var(--hj-bg-2);padding:12px 14px!important}
.hj-detail{display:grid;gap:10px}
.hj-detail dt{color:var(--hj-text-3)}
.hj-drawer-overlay{position:fixed;inset:0;background:rgba(15,20,26,.35);z-index:60;display:flex;justify-content:flex-end;animation:hj-fade .18s ease-out}
@keyframes hj-fade{from{opacity:0}to{opacity:1}}
.hj-drawer{width:min(580px,100%);height:100%;overflow-y:auto;background:var(--hj-bg);box-shadow:-8px 0 30px rgba(15,20,26,.18);padding:18px 20px 32px;animation:hj-slide .2s ease-out}
@keyframes hj-slide{from{transform:translateX(18px);opacity:.6}to{transform:translateX(0);opacity:1}}
.hj-drawer-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;position:sticky;top:0;background:var(--hj-bg);padding-bottom:10px;border-bottom:1px solid var(--hj-border);margin-bottom:12px;z-index:1}
.hj-drawer-title{font-size:16px;font-weight:650}
.hj-drawer-sub{color:var(--hj-text-3);font-size:12px;margin-top:2px}
.hj-toast-wrap{position:fixed;bottom:22px;left:50%;transform:translateX(-50%);display:flex;flex-direction:column;gap:8px;z-index:90;max-width:min(520px,92vw)}
.hj-toast{border:1px solid var(--hj-border);border-radius:10px;background:var(--hj-bg);box-shadow:0 6px 20px rgba(16,24,40,.18);padding:9px 14px;font-size:12px;cursor:pointer;animation:hj-fade .16s ease-out}
.hj-toast--ok{border-left:3px solid var(--hj-success)}
.hj-toast--warn{border-left:3px solid var(--hj-warn)}
.hj-toast--error{border-left:3px solid var(--hj-danger)}
.hj-toast--info{border-left:3px solid var(--hj-brand)}
.hj-disclaimer{margin-top:14px;border-top:1px dashed var(--hj-border);padding-top:10px;color:var(--hj-text-3);font-size:11px;line-height:1.6}
.hj-disclaimer strong{color:var(--hj-text-2);font-weight:600}
.hj-md{font-size:12px;line-height:1.7;overflow-wrap:anywhere}
.hj-md-h{font-weight:650;margin:10px 0 4px;color:var(--hj-text)}
.hj-md-h1{font-size:16px}
.hj-md-h2{font-size:14px}
.hj-md-h3{font-size:13px}
.hj-md-h4{font-size:12px;color:var(--hj-text-2)}
.hj-md-p{margin:4px 0;color:var(--hj-text-2);white-space:pre-wrap}
.hj-md-list{margin:4px 0;padding-left:18px}
.hj-md-list li{margin:2px 0;color:var(--hj-text-2)}
.hj-md-table{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--hj-text-2);white-space:pre-wrap;margin:2px 0}
.hj-md-li{margin:2px 0;color:var(--hj-text-2);white-space:pre-wrap}
.hj-quote{color:var(--hj-text-3);font-size:11px}
.hj-account-card{border:1px solid var(--hj-border);border-radius:10px;background:var(--hj-bg-2);padding:10px 12px;cursor:pointer;min-width:150px;flex:1;max-width:230px;transition:border-color .15s,background .15s}
.hj-account-card:hover{border-color:var(--hj-border-strong)}
.hj-account-card--active{border-color:var(--hj-brand);background:var(--hj-brand-weak)}
.hj-account-name{font-weight:600;font-size:12px;display:flex;align-items:center;gap:6px}
.hj-account-meta{color:var(--hj-text-3);font-size:11px;margin-top:2px}
.hj-account-row{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:12px}
.hj-section{margin-bottom:18px}
.hj-section-title{font-size:13px;font-weight:650;margin:0 0 8px;display:flex;align-items:center;gap:8px}
.hj-section-sub{color:var(--hj-text-3);font-size:11px;font-weight:400;margin-left:4px}
.hj-plan-alloc{margin:8px 0 0;width:100%;border-collapse:collapse;font-size:12px}
.hj-plan-alloc th{color:var(--hj-text-3);font-weight:500;text-align:left;padding:5px 8px;border-bottom:1px solid var(--hj-border)}
.hj-plan-alloc td{padding:5px 8px;border-bottom:1px solid var(--hj-border)}
.hj-plan-alloc tr:last-child td{border-bottom:none}
.hj-schedule-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--hj-border)}
.hj-schedule-row:last-child{border-bottom:none}
.hj-schedule-label{font-weight:600;font-size:12px;min-width:110px}
.hj-settings-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;align-items:start}
.hj-settings-grid .hj-card{margin-bottom:0}
.hj-settings-card--wide{grid-column:1 / -1}
.hj-actions-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:6px}
.hj-hint-inline{color:var(--hj-text-3);font-size:11px}
.hj-sidebar-icon{display:inline-flex;align-items:center;justify-content:center;width:100%;height:100%;cursor:pointer;color:currentColor;background:transparent;border:none;padding:0}
@media (max-width: 900px){
  .hj-grid--4,.hj-grid--6{grid-template-columns:repeat(3,minmax(0,1fr))}
  .hj-grid--2-1{grid-template-columns:minmax(0,1fr)}
  .hj-settings-grid{grid-template-columns:minmax(0,1fr)}
  .hj-two-col,.hj-three-col{grid-template-columns:minmax(0,1fr)}
}
@media (max-width: 640px){
  .hj-app{padding:14px 12px 22px}
  .hj-grid--2,.hj-grid--3,.hj-grid--4,.hj-grid--6{grid-template-columns:repeat(2,minmax(0,1fr))}
  .hj-title{font-size:19px}
  .hj-header-right{width:100%;justify-content:flex-start}
  .hj-range-row{grid-template-columns:80px minmax(60px,1fr) 44px}
  .hj-table{font-size:11px}
}
`

    function installStyle(ctx) {
      const doc = typeof document !== 'undefined' ? document : null
      if (!doc || !doc.head) return
      const style = doc.createElement('style')
      style.setAttribute('data-plugin-css', 'dsh-hajijin')
      style.textContent = CSS
      doc.head.appendChild(style)
      if (ctx && typeof ctx.effect === 'function') {
        ctx.effect(() => () => style.remove(), 'dsh-hajijin: 样式清理')
      }
    }

    // ------------------------------------------------------------------ 基础组件
    function Badge({ tone, children }) {
      return h('span', { className: 'hj-badge' + (tone ? ' hj-badge--' + tone : '') }, children)
    }

    function Pill({ tone, children }) {
      return h('span', { className: 'hj-pill' + (tone ? ' hj-pill--' + tone : '') }, h('span', { className: 'hj-pill-dot' }), children)
    }

    function Card({ title, sub, right, children, className }) {
      return h(
        'section',
        { className: 'hj-card' + (className ? ' ' + className : '') },
        title || sub || right
          ? h(
              'div',
              { className: 'hj-card-head' },
              h('div', null, title ? h('div', { className: 'hj-card-title' }, title) : null, sub ? h('div', { className: 'hj-card-sub' }, sub) : null),
              right ? h('div', { className: 'hj-card-right' }, right) : null
            )
          : null,
        children
      )
    }

    function Loading({ t }) {
      return h('div', { className: 'hj-loading' }, h('span', { className: 'hj-spinner' }), h('span', null, t ? t('loading') : '…'))
    }

    function ErrorBox({ t, error, onRetry }) {
      return h(
        'div',
        { className: 'hj-error' },
        h('span', null, requestErrorText(t, error)),
        onRetry ? h('button', { type: 'button', className: 'hj-btn hj-btn--small', onClick: onRetry }, t('retry')) : null
      )
    }

    function Empty({ t, title, hint, action }) {
      return h(
        'div',
        { className: 'hj-empty' },
        h('div', { className: 'hj-empty-title' }, title || t('noData')),
        hint ? h('div', { className: 'hj-empty-hint' }, hint) : null,
        action ? h('div', { className: 'hj-empty-actions' }, action) : null
      )
    }

    function StatCard({ label, value, tone, small }) {
      return h(
        'div',
        { className: 'hj-stat' },
        h('div', { className: 'hj-stat-label' }, label),
        h('div', { className: 'hj-stat-value' + (small ? ' hj-stat-value--sm' : '') + (tone ? ' hj-' + tone + '-text' : '') }, value)
      )
    }

    function Kv({ entries }) {
      const kids = []
      entries.forEach((entry, i) => {
        kids.push(h('dt', { key: 'k' + i }, entry[0]))
        kids.push(h('dd', { key: 'v' + i }, entry[1]))
      })
      return h('dl', { className: 'hj-kv' }, kids)
    }

    function Progress({ value, tone }) {
      const p = pctNorm(value)
      const width = p === null ? 0 : Math.max(0, Math.min(100, p))
      return h(
        'div',
        { className: 'hj-progress' },
        h('div', { className: 'hj-progress-fill' + (tone === 'warn' ? ' hj-progress-fill--warn' : tone === 'danger' ? ' hj-progress-fill--danger' : ''), style: { width: width + '%' } })
      )
    }

    function Stars({ value }) {
      const n = Math.round(numOrNull(value) || 0)
      const items = []
      for (let i = 1; i <= 5; i++) items.push(h('span', { key: i, className: i <= n ? '' : 'hj-stars-off' }, i <= n ? '★' : '☆'))
      return h('span', { className: 'hj-stars' }, items)
    }

    function SvgLine({ values, height, ariaLabel, stroke, fill }) {
      const nums = (values || []).map(numOrNull).filter((v) => v !== null)
      if (nums.length < 2) return null
      const width = 560
      const H = height || 132
      const pad = 8
      const min = Math.min.apply(null, nums)
      const max = Math.max.apply(null, nums)
      const span = max - min || 1
      const stepX = (width - pad * 2) / (nums.length - 1)
      const pts = nums.map((v, i) => [pad + i * stepX, H - pad - ((v - min) / span) * (H - pad * 2)])
      let d = ''
      pts.forEach((pt, i) => {
        d += (i ? 'L' : 'M') + pt[0].toFixed(1) + ' ' + pt[1].toFixed(1) + ' '
      })
      const area = d + 'L ' + pts[pts.length - 1][0].toFixed(1) + ' ' + (H - pad) + ' L ' + pad + ' ' + (H - pad) + ' Z'
      return h(
        'svg',
        { className: 'hj-chart', viewBox: '0 0 ' + width + ' ' + H, role: 'img', 'aria-label': ariaLabel || '' },
        fill === false ? null : h('path', { d: area, fill: 'var(--hj-brand-weak)', stroke: 'none' }),
        h('path', { d, fill: 'none', stroke: stroke || 'var(--hj-brand)', strokeWidth: 1.6, strokeLinejoin: 'round', strokeLinecap: 'round' })
      )
    }

    function ToastStack({ items, dismiss }) {
      if (!items || !items.length) return null
      return h(
        'div',
        { className: 'hj-toast-wrap' },
        items.map((item) =>
          h(
            'div',
            {
              key: item.id,
              className: 'hj-toast hj-toast--' + (item.kind === 'ok' ? 'ok' : item.kind === 'error' ? 'error' : item.kind === 'info' ? 'info' : 'warn'),
              onClick: () => dismiss(item.id),
            },
            item.message
          )
        )
      )
    }

    function MarkdownView({ text, emptyText }) {
      if (!text) return h('div', { className: 'hj-muted' }, emptyText || '')
      const lines = String(text).split(/\r?\n/)
      const blocks = []
      let list = null
      const flushList = () => {
        if (list) {
          blocks.push(h('ul', { key: 'l' + blocks.length, className: 'hj-md-list' }, list.map((li, i) => h('li', { key: i }, li))))
          list = null
        }
      }
      lines.forEach((line, idx) => {
        const s = line.trim()
        if (!s) {
          flushList()
          return
        }
        const head = /^(#{1,4})\s+(.*)$/.exec(s)
        if (head) {
          flushList()
          blocks.push(h('div', { key: 'h' + idx, className: 'hj-md-h hj-md-h' + head[1].length }, head[2].replace(/\*\*/g, '')))
          return
        }
        if (/^\|/.test(s)) {
          flushList()
          blocks.push(h('div', { key: 't' + idx, className: 'hj-md-table' }, s))
          return
        }
        if (/^([-*•])\s+/.test(s)) {
          if (!list) list = []
          list.push(s.replace(/^([-*•])\s+/, '').replace(/\*\*/g, ''))
          return
        }
        if (/^\d+[.)]\s+/.test(s)) {
          flushList()
          blocks.push(h('div', { key: 'o' + idx, className: 'hj-md-li' }, s.replace(/\*\*/g, '')))
          return
        }
        flushList()
        blocks.push(h('p', { key: 'p' + idx, className: 'hj-md-p' }, s.replace(/\*\*/g, '')))
      })
      flushList()
      return h('div', { className: 'hj-md' }, blocks)
    }

    function Field({ label, hint, children }) {
      return h('label', { className: 'hj-field' }, h('span', { className: 'hj-field-label' }, label), children, hint ? h('span', { className: 'hj-field-hint' }, hint) : null)
    }

    function DisclaimerBar({ t, className }) {
      return h(
        'div',
        { className: 'hj-disclaimer' + (className ? ' ' + className : '') },
        h('strong', null, t('disclaimerTitle') + '：'),
        DISCLAIMER,
        h('div', { className: 'hj-quote', style: { marginTop: '3px' } }, DATA_DISCLAIMER)
      )
    }

    // ------------------------------------------------------------------ 今日
    function scoreTotalOf(row) {
      if (!row) return null
      const s = row.score
      if (typeof s === 'number') return numOrNull(s)
      if (s && typeof s === 'object') return numOrNull(s.total)
      return numOrNull(row.total)
    }

    function partsOf(row) {
      if (!row) return null
      const s = row.score
      if (s && typeof s === 'object' && s.parts) return s.parts
      return row.parts || null
    }

    function categoryOf(row) {
      if (!row) return null
      return row.category || (row.entry && row.entry.category) || row.type || null
    }

    function actionTone(action) {
      if (action === 'buy') return 'buy'
      if (action === 'hold') return 'hold'
      if (action === 'reduce') return 'warn'
      if (action === 'avoid') return 'danger'
      return 'neutral'
    }

    function PartsCell({ t, parts }) {
      if (!parts) return h('span', { className: 'hj-muted' }, '—')
      return h(
        'span',
        { className: 'hj-parts' },
        SCORE_PARTS.map((k) => {
          const p = pctNorm(parts[k])
          const hgt = p === null ? 2 : Math.max(3, Math.min(18, (p / 100) * 18))
          return h('span', {
            key: k,
            className: 'hj-parts-bar' + (p === null ? ' hj-parts-bar--empty' : ''),
            style: { height: hgt + 'px' },
            title: t('part_' + k) + ' ' + (p === null ? '—' : p.toFixed(0) + '%'),
          })
        })
      )
    }

    function MacroCard({ t, macro }) {
      const ind = (macro && macro.indicators) || {}
      const state = macro && macro.state
      const stateTone = state === 'easing' ? 'success' : state === 'tightening' ? 'warn' : 'neutral'
      const cells = [
        [t('macroCpi'), ind.cpi && ind.cpi.yoy !== undefined ? fmtPct(ind.cpi.yoy) : '—'],
        [t('macroPpi'), ind.ppi && ind.ppi.yoy !== undefined ? fmtPct(ind.ppi.yoy) : '—'],
        [t('macroPmi'), ind.pmi && ind.pmi.value !== undefined ? fmtNum(ind.pmi.value) : '—'],
        [t('macroM2'), ind.m2 && ind.m2.yoy !== undefined ? fmtPct(ind.m2.yoy) : '—'],
        [t('macroBond10y'), ind.bond10y && ind.bond10y.value !== undefined ? fmtNum(ind.bond10y.value) : '—'],
      ]
      return h(
        Card,
        {
          title: t('macroTitle'),
          right: h(
            'div',
            { className: 'hj-card-right' },
            state
              ? h(Badge, { tone: stateTone === 'success' ? 'hold' : stateTone === 'warn' ? 'warn' : 'neutral' }, t('macroState') + '：' + t('macroState_' + state))
              : h(Badge, { tone: 'muted' }, t('macroNoData')),
            macro && macro.asOf ? h('span', { className: 'hj-hint-inline' }, t('macroAsOf', fmtDate(macro.asOf))) : null
          ),
        },
        h(
          'div',
          { className: 'hj-grid hj-grid--6' },
          cells.map((c, i) =>
            h('div', { key: i, className: 'hj-stat' }, h('div', { className: 'hj-stat-label' }, c[0]), h('div', { className: 'hj-stat-value hj-stat-value--sm' }, c[1]))
          )
        ),
        macro && macro.signals && macro.signals.length
          ? h('div', { className: 'hj-chips', style: { marginTop: '10px' } }, macro.signals.slice(0, 8).map((s, i) => h(Badge, { key: i, tone: 'neutral' }, s)))
          : null
      )
    }

    function AdviceDetail({ t, row }) {
      const steps = Array.isArray(row.steps) ? row.steps : []
      const risks = Array.isArray(row.risks) ? row.risks : []
      const plan = row.plan || {}
      const stop = row.stopLoss || null
      let stopText = '—'
      if (stop) {
        const v = numOrNull(stop.value)
        if (v !== null) stopText = Math.abs(v) <= 1 ? fmtCapPct(v * 100) : fmtNum(v) + (stop.type === 'pct' ? '%' : '')
        else if (stop.note) stopText = stop.note
      }
      return h(
        'div',
        { className: 'hj-detail' },
        h(
          'div',
          { className: 'hj-grid hj-grid--3' },
          h(StatCard, { label: t('adviceConfidence'), value: h(Stars, { value: row.confidence }), small: true }),
          h(StatCard, { label: t('adviceStopLoss'), value: stop ? stopText : '—', small: true }),
          h(StatCard, {
            label: t('advicePositionCap'),
            value: plan.positionCapPct !== undefined ? fmtCapPct(plan.positionCapPct) : '—',
            small: true,
          })
        ),
        steps.length
          ? h('div', null, h('div', { className: 'hj-card-sub' }, t('adviceSteps')), h('ol', { className: 'hj-steps' }, steps.map((s, i) => h('li', { key: i }, String(s)))))
          : null,
        h(
          'div',
          { className: 'hj-two-col' },
          h(
            'div',
            null,
            h('div', { className: 'hj-card-sub' }, t('adviceFees')),
            h('div', { className: 'hj-muted', style: { fontSize: '12px' } }, t('adviceFeeBuy'))
          ),
          h(
            'div',
            null,
            h('div', { className: 'hj-card-sub' }, t('adviceBatches') + ' · ' + t('adviceAmountPerBatch')),
            h(
              'div',
              { className: 'hj-muted', style: { fontSize: '12px' } },
              (plan.batches !== undefined ? plan.batches : '—') +
                ' × ' +
                (plan.amountPerBatchYuan !== undefined ? fmtMoney(plan.amountPerBatchYuan) : '—') +
                (plan.minBuyYuan !== undefined ? ' · ' + t('adviceMinBuy') + ' ' + fmtMoney(plan.minBuyYuan) : '')
            )
          )
        ),
        risks.length
          ? h(
              'div',
              null,
              h('div', { className: 'hj-card-sub' }, t('adviceRisks')),
              h('ul', { className: 'hj-list hj-warn-text' }, risks.map((r, i) => h('li', { key: i }, String(r))))
            )
          : null,
        Array.isArray(row.reasons) && row.reasons.length
          ? h('div', null, h('div', { className: 'hj-card-sub' }, t('reviewNotes')), h('ul', { className: 'hj-list' }, row.reasons.map((r, i) => h('li', { key: i }, String(r)))))
          : null
      )
    }

    function PlanCard({ t, tick, notify }) {
      const [version, setVersion] = React.useState(0)
      const r = useApi('/plan', tick + version)
      const [form, setForm] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState(null)
      React.useEffect(() => {
        if (!form && r.status === 'ok' && r.data && r.data.config) {
          setForm({
            amountYuan: r.data.config.amountYuan || 1000,
            frequency: r.data.config.frequency || 'weekly',
            holdCount: r.data.config.holdCount || 3,
          })
        }
      }, [form, r.status, r.data])
      const submit = async () => {
        if (busy || !form) return
        setBusy(true)
        setErr(null)
        try {
          await apiRequest('/plan/generate', {
            method: 'POST',
            body: {
              amountYuan: Number(form.amountYuan) || 1000,
              frequency: form.frequency,
              holdCount: Number(form.holdCount) || 3,
            },
          })
          notify('ok', t('toast_plan'))
          setVersion((v) => v + 1)
        } catch (error) {
          setErr(error)
          notify('error', requestErrorText(t, error))
        } finally {
          setBusy(false)
        }
      }
      const plan = (r.data && r.data.plan) || null
      const body = []
      if (r.status === 'loading' && !r.data) body.push(h(Loading, { key: 'l', t }))
      else if (r.status === 'error') body.push(h(ErrorBox, { key: 'e', t, error: r.error, onRetry: r.reload }))
      else if (!plan) {
        body.push(
          h(Empty, {
            key: 'empty',
            t,
            title: t('planEmpty'),
            hint: t('planEmptyHint'),
          })
        )
      } else {
        body.push(
          h(
            'div',
            { key: 'head', className: 'hj-grid hj-grid--3' },
            h(StatCard, { label: t('planFrequency'), value: t('planFreq_' + (plan.frequency || 'weekly')), small: true }),
            h(StatCard, { label: t('planNextDate'), value: fmtDate(r.data.nextDate || (plan.nextDates && plan.nextDates[0])), small: true }),
            h(StatCard, { label: t('planAmount'), value: fmtMoney(plan.amountYuan), small: true })
          )
        )
        if (Array.isArray(plan.allocations) && plan.allocations.length) {
          body.push(
            h(
              'table',
              { key: 'alloc', className: 'hj-plan-alloc' },
              h('thead', null, h('tr', null, h('th', null, t('recCode')), h('th', null, t('recName')), h('th', null, t('planWeight')), h('th', null, t('planAmount')))),
              h(
                'tbody',
                null,
                plan.allocations.map((a, i) =>
                  h(
                    'tr',
                    { key: i },
                    h('td', null, a.code || '—'),
                    h('td', null, a.name || '—'),
                    h('td', { className: 'hj-num' }, fmtNum(a.weightPct, 1) + '%'),
                    h('td', { className: 'hj-num' }, fmtMoney(a.amountYuan))
                  )
                )
              )
            )
          )
        }
        if (Array.isArray(plan.nextDates) && plan.nextDates.length) {
          body.push(h('div', { key: 'dates', className: 'hj-card-sub', style: { marginTop: '8px' } }, t('planNextDates')))
          body.push(h('div', { key: 'datechips', className: 'hj-chips' }, plan.nextDates.slice(0, 6).map((d, i) => h(Badge, { key: i, tone: 'muted' }, fmtDate(d)))))
        }
        if (Array.isArray(plan.steps) && plan.steps.length) {
          body.push(h('div', { key: 'st', className: 'hj-card-sub', style: { marginTop: '8px' } }, t('planSteps')))
          body.push(h('ol', { key: 'steps', className: 'hj-steps' }, plan.steps.map((s, i) => h('li', { key: i }, String(s)))))
        }
        if (plan.note) body.push(h('div', { key: 'note', className: 'hj-muted', style: { marginTop: '8px', fontSize: '12px' } }, plan.note))
        body.push(
          h(
            'div',
            { key: 'meta', className: 'hj-hint-inline', style: { marginTop: '8px' } },
            r.data.generatedAt ? t('planGeneratedAt', fmtDate(r.data.generatedAt)) : ''
          )
        )
      }
      return h(
        Card,
        {
          title: t('planTitle'),
          sub: t('planSub'),
          right: null,
        },
        err ? h('div', { className: 'hj-banner hj-banner--err' }, requestErrorText(t, err)) : null,
        body,
        form
          ? h(
              'div',
              { className: 'hj-form', style: { marginTop: '12px' } },
              h(
                'div',
                { className: 'hj-form-row' },
                h(Field, { label: t('planAmount') }, h('input', { className: 'hj-input', type: 'number', min: 100, step: 100, value: form.amountYuan, onChange: (e) => setForm(Object.assign({}, form, { amountYuan: e.target.value })) })),
                h(
                  Field,
                  { label: t('planFrequency') },
                  h(
                    'select',
                    { className: 'hj-select', value: form.frequency, onChange: (e) => setForm(Object.assign({}, form, { frequency: e.target.value })) },
                    FREQUENCIES.map((f) => h('option', { key: f, value: f }, t('planFreq_' + f)))
                  )
                ),
                h(Field, { label: t('planHoldCount') }, h('input', { className: 'hj-input', type: 'number', min: 1, max: 10, value: form.holdCount, onChange: (e) => setForm(Object.assign({}, form, { holdCount: e.target.value })) }))
              ),
              h(
                'div',
                { className: 'hj-actions-row' },
                h('button', { type: 'button', className: 'hj-btn hj-btn--primary', disabled: busy, onClick: submit }, busy ? t('generating') : plan ? t('planRegenerate') : t('planGenerate'))
              )
            )
          : null
      )
    }

    function TodayTab({ t, tick, notify, onRefresh }) {
      const rec = useApi('/recommend', tick)
      const macroR = useApi('/macro', tick)
      const [expanded, setExpanded] = React.useState(null)
      const rows = (rec.data && rec.data.rows) || []
      const macro = (rec.data && rec.data.macro) || macroR.data || null
      const needsRefresh = Boolean(rec.data && rec.data.needsRefresh)

      let recBody
      if (rec.status === 'loading' && !rec.data) recBody = h(Loading, { t })
      else if (rec.status === 'error') recBody = h(ErrorBox, { t, error: rec.error, onRetry: rec.reload })
      else if (needsRefresh) recBody = h(Empty, { t, title: t('recNeedsRefresh'), hint: t('recNeedsRefreshHint'), action: onRefresh ? h('button', { type: 'button', className: 'hj-btn hj-btn--primary', onClick: onRefresh }, t('refresh')) : null })
      else if (!rows.length) recBody = h(Empty, { t, title: t('recEmpty'), hint: t('recEmptyHint'), action: onRefresh ? h('button', { type: 'button', className: 'hj-btn', onClick: onRefresh }, t('refresh')) : null })
      else {
        const thead = h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', null, t('recRank')),
            h('th', null, t('recCode')),
            h('th', null, t('recName')),
            h('th', null, t('recCategory')),
            h('th', null, t('recScore')),
            h('th', null, t('recParts')),
            h('th', null, t('recAction')),
            h('th', null, t('recPosition')),
            h('th', null, t('recReason'))
          )
        )
        const tbody = h(
          'tbody',
          null,
          rows.map((row, i) => {
            const key = (row && row.code) || 'row' + i
            const isOpen = expanded === key
            const nodes = [
              h(
                'tr',
                { key: 'r' + key, className: 'hj-row--click', onClick: () => setExpanded(isOpen ? null : key) },
                h('td', { className: 'hj-num' }, String(i + 1)),
                h('td', { className: 'hj-num' }, row.code || '—'),
                h('td', null, row.name || '—'),
                h('td', null, categoryOf(row) ? t('cat_' + categoryOf(row)) : '—'),
                h('td', { className: 'hj-num' }, scoreTotalOf(row) !== null ? fmtNum(scoreTotalOf(row), 1) : '—'),
                h('td', null, h(PartsCell, { t, parts: partsOf(row) })),
                h('td', null, h(Badge, { tone: actionTone(row.action) }, t('action_' + (row.action || 'observe')))),
                h('td', { className: 'hj-num' }, row.plan && row.plan.positionCapPct !== undefined ? fmtCapPct(row.plan.positionCapPct) : '—'),
                h('td', { className: 'hj-muted' }, (row.reasons && row.reasons[0]) || row.reason || '—')
              ),
            ]
            if (isOpen) {
              nodes.push(h('tr', { key: 'd' + key, className: 'hj-detail-row' }, h('td', { colSpan: 9 }, h(AdviceDetail, { t, row }))))
            }
            return nodes
          })
        )
        recBody = h('div', { className: 'hj-table-wrap' }, h('table', { className: 'hj-table' }, thead, tbody))
      }

      return h(
        'div',
        null,
        h(MacroCard, { t, macro }),
        h(
          'div',
          { className: 'hj-grid hj-grid--2-1' },
          h(
            Card,
            {
              title: t('recTitle'),
              sub: t('recSub'),
              right: rec.data && rec.data.builtAt ? h('span', { className: 'hj-hint-inline' }, t('recBuiltAt', fmtDate(rec.data.builtAt))) : null,
            },
            recBody
          ),
          h(PlanCard, { t, tick, notify })
        ),
        h(DisclaimerBar, { t })
      )
    }

    // ------------------------------------------------------------------ 基金池
    function FundDrawer({ t, code, onClose }) {
      const r = useApi('/fund/' + code)
      React.useEffect(() => {
        const onKey = (e) => {
          if (e && e.key === 'Escape') onClose()
        }
        if (typeof document !== 'undefined' && document.addEventListener) {
          document.addEventListener('keydown', onKey)
          return () => document.removeEventListener('keydown', onKey)
        }
        return undefined
      }, [onClose])
      const fund = r.data || null
      const meta = (fund && fund.meta) || {}
      const entry = (fund && fund.entry) || null
      const navPoints = (fund && fund.nav) || []
      const navValues = navPoints.map((p) => numOrNull(p.nav)).filter((v) => v !== null)
      const lastNav = navPoints.length ? navPoints[navPoints.length - 1] : null
      const ind = (fund && fund.indicators) || (entry && entry.indicators) || null
      const score = (fund && fund.score) || (entry && entry.score) || null
      const advice = fund && fund.advice
      const fees = (meta && meta.fees) || (entry && entry.fees) || null

      const body = []
      if (r.status === 'loading' && !r.data) body.push(h(Loading, { key: 'l', t }))
      else if (r.status === 'error') body.push(h(ErrorBox, { key: 'e', t, error: r.error, onRetry: r.reload }))
      else {
        const kv = [
          [t('poolColCode'), meta.code || code],
          [t('recName'), meta.name || (entry && entry.name) || '—'],
          [t('recCategory'), (meta.category || (entry && entry.category)) ? t('cat_' + (meta.category || (entry && entry.category))) : '—'],
          [t('fundRiskLevel'), meta.riskLevel !== undefined && meta.riskLevel !== null ? String(meta.riskLevel) : '—'],
          [t('fundSize'), meta.scaleYi !== undefined ? fmtNum(meta.scaleYi, 2) + ' ' + t('unitYi') : entry && entry.scaleYi !== undefined ? fmtNum(entry.scaleYi, 2) + ' ' + t('unitYi') : '—'],
          [t('fundManager'), meta.manager || (entry && entry.manager) || '—'],
          [t('fundEstablish'), fmtDate(meta.establishDate || (entry && entry.establishDate))],
          [t('fundMinBuy'), meta.minBuyYuan !== undefined || (entry && entry.minBuyYuan !== undefined) ? fmtMoney(meta.minBuyYuan !== undefined ? meta.minBuyYuan : entry.minBuyYuan) : '—'],
          [t('fundFee'), fees && fees.buyRate !== undefined ? fmtPct(fees.buyRate) : '—'],
          [t('poolColStatus'), meta.buyable === false || (entry && entry.buyable === false) ? h(Badge, { tone: 'warn' }, t('fundPaused')) : h(Badge, { tone: 'hold' }, t('fundBuyable'))],
        ]
        body.push(h('div', { key: 'basic', className: 'hj-section' }, h('div', { className: 'hj-section-title' }, t('fundBasic')), h(Kv, { entries: kv })))
        if (navValues.length >= 2) {
          body.push(
            h(
              'div',
              { key: 'chart', className: 'hj-section' },
              h('div', { className: 'hj-section-title' }, t('fundNavChart')),
              h(
                'div',
                { className: 'hj-chart-wrap' },
                h(SvgLine, { values: navValues, height: 150, ariaLabel: t('fundNavChart') }),
                h(
                  'div',
                  { className: 'hj-chart-meta' },
                  h('span', null, fmtDate(navPoints[0].date)),
                  h('span', null, lastNav ? t('fundNavLabel', fmtNum(lastNav.nav, 4), fmtDate(lastNav.date)) : ''),
                  h('span', null, fmtDate(navPoints[navPoints.length - 1].date))
                )
              )
            )
          )
        } else {
          body.push(h('div', { key: 'nochart', className: 'hj-muted', style: { marginBottom: '12px' } }, t('fundNoChart')))
        }
        if (ind) {
          const ret = ind.returns || {}
          const risk = ind.risk || {}
          const dd = ind.drawdown || {}
          const entries = [
            [t('ind_r20'), fmtSignedPct(ret.r20)],
            [t('ind_r60'), fmtSignedPct(ret.r60)],
            [t('ind_r120'), fmtSignedPct(ret.r120)],
            [t('ind_r250'), fmtSignedPct(ret.r250)],
            [t('ind_vol'), fmtPct(risk.vol)],
            [t('ind_sharpe'), fmtNum(risk.sharpe, 2)],
            [t('ind_maxdd'), fmtPct(dd.max60)],
            [t('ind_rsi'), fmtNum(ind.rsi14, 1)],
          ]
          body.push(h('div', { key: 'ind', className: 'hj-section' }, h('div', { className: 'hj-section-title' }, t('fundIndicators')), h(Kv, { entries })))
        }
        if (score) {
          const total = typeof score === 'number' ? score : score.total
          const parts = typeof score === 'object' ? score.parts : null
          const partRows = parts
            ? SCORE_PARTS.map((k) => h('div', { key: k, className: 'hj-range-row' }, h('span', { className: 'hj-muted' }, t('part_' + k)), h(Progress, { value: parts[k] }), h('span', { className: 'hj-range-val' }, pctNorm(parts[k]) !== null ? pctNorm(parts[k]).toFixed(0) + '%' : '—')))
            : [h('div', { key: 'none', className: 'hj-muted' }, t('notAvailable'))]
          body.push(
            h(
              'div',
              { key: 'score', className: 'hj-section' },
              h('div', { className: 'hj-section-title' }, t('fundScore'), h('span', { className: 'hj-section-sub' }, fmtNum(total, 1))),
              partRows
            )
          )
        }
        if (advice) {
          body.push(
            h(
              'div',
              { key: 'advice', className: 'hj-section' },
              h(
                'div',
                { className: 'hj-section-title' },
                t('fundAdvice'),
                h(Badge, { tone: actionTone(advice.action) }, t('action_' + (advice.action || 'observe')))
              ),
              h(AdviceDetail, { t, row: advice })
            )
          )
        }
        const holdings = (fund && (fund.holdings || fund.topHoldings)) || null
        body.push(
          h(
            'div',
            { key: 'holdings', className: 'hj-section' },
            h('div', { className: 'hj-section-title' }, t('fundHoldings')),
            Array.isArray(holdings) && holdings.length
              ? h(
                  'table',
                  { className: 'hj-table' },
                  h('thead', null, h('tr', null, h('th', null, t('recName')), h('th', null, t('planWeight')))),
                  h(
                    'tbody',
                    null,
                    holdings.map((hd, i) =>
                      h('tr', { key: i }, h('td', null, hd.name || hd.code || '—'), h('td', { className: 'hj-num' }, hd.weight !== undefined ? fmtPct(hd.weight) : hd.weightPct !== undefined ? fmtPct(hd.weightPct) : '—'))
                    )
                  )
                )
              : h('div', { className: 'hj-muted' }, t('fundNoHoldings'))
          )
        )
        if (fund && Array.isArray(fund.warnings) && fund.warnings.length) {
          body.push(
            h(
              'div',
              { key: 'warn', className: 'hj-banner hj-banner--warn' },
              h('div', null, h('strong', null, t('fundWarnings') + '：'), h('ul', { className: 'hj-list' }, fund.warnings.map((w, i) => h('li', { key: i }, String(w)))))
            )
          )
        }
        body.push(h(DisclaimerBar, { key: 'dis', t }))
      }

      return h(
        'div',
        { className: 'hj-drawer-overlay', onClick: onClose },
        h(
          'div',
          { className: 'hj-drawer', onClick: (e) => e.stopPropagation() },
          h(
            'div',
            { className: 'hj-drawer-head' },
            h(
              'div',
              null,
              h('div', { className: 'hj-drawer-title' }, (meta && meta.name) || (entry && entry.name) || t('fundTitle')),
              h('div', { className: 'hj-drawer-sub' }, t('poolColCode') + ' ' + code + ' · ' + t('fundTitle'))
            ),
            h('button', { type: 'button', className: 'hj-btn hj-btn--ghost', onClick: onClose }, t('close'))
          ),
          body
        )
      )
    }

    function PoolTab({ t, tick }) {
      const [category, setCategory] = React.useState('all')
      const [qInput, setQInput] = React.useState('')
      const q = useDebounced(qInput, 320)
      const [sort, setSort] = React.useState('score')
      const [order, setOrder] = React.useState('desc')
      const [page, setPage] = React.useState(1)
      const [drawer, setDrawer] = React.useState(null)
      React.useEffect(() => {
        setPage(1)
      }, [category, q, sort, order])
      const params = []
      if (category !== 'all') params.push('category=' + encodeURIComponent(category))
      if (q) params.push('q=' + encodeURIComponent(q))
      params.push('sort=' + sort, 'order=' + order, 'page=' + page, 'pageSize=20')
      const r = useApi('/pool?' + params.join('&'), tick)
      const data = r.data || null
      const rows = (data && data.rows) || []
      const total = (data && data.total) || 0
      const pageSize = (data && data.pageSize) || 20
      const pages = Math.max(1, Math.ceil(total / pageSize))
      const needRefresh = Boolean(data && (data.needsRefresh || !data.builtAt))

      const sortHeader = (key, label) =>
        h(
          'th',
          {
            className: 'hj-sortable' + (sort === key ? ' hj-sort-active' : ''),
            onClick: () => {
              if (sort === key) setOrder(order === 'desc' ? 'asc' : 'desc')
              else {
                setSort(key)
                setOrder('desc')
              }
            },
          },
          label + (sort === key ? (order === 'desc' ? ' ↓' : ' ↑') : '')
        )

      let body
      if (r.status === 'loading' && !r.data) body = h(Loading, { t })
      else if (r.status === 'error') body = h(ErrorBox, { t, error: r.error, onRetry: r.reload })
      else if (needRefresh) body = h(Empty, { t, title: t('poolNeedsRefresh'), hint: t('poolNeedsRefreshHint') })
      else if (!rows.length) body = h(Empty, { t, title: t('poolEmpty'), hint: t('poolEmptyHint') })
      else {
        body = h(
          'div',
          { className: 'hj-table-wrap' },
          h(
            'table',
            { className: 'hj-table' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', null, t('poolColCode')),
                h('th', null, t('poolColName')),
                h('th', null, t('poolColCat')),
                sortHeader('scale', t('poolColScale')),
                h('th', null, t('poolColM3')),
                h('th', null, t('poolColY1')),
                sortHeader('mom60', t('poolColMom60')),
                sortHeader('drawdown', t('poolColMaxDD')),
                sortHeader('score', t('poolColScore')),
                h('th', null, t('poolColStatus'))
              )
            ),
            h(
              'tbody',
              null,
              rows.map((row, rowIndex) => {
                const entry = row || {}
                const parts = []
                if (Array.isArray(entry.tags)) parts.push.apply(parts, entry.tags.slice(0, 2).map((tag, i) => h(Badge, { key: 'tag' + i, tone: 'muted' }, String(tag))))
                parts.push(h(Badge, { key: 'buy', tone: entry.buyable === false ? 'warn' : 'hold' }, entry.buyable === false ? t('fundPaused') : t('fundBuyable')))
                return h(
                  'tr',
                  { key: entry.code || 'row-' + rowIndex, className: 'hj-row--click', onClick: () => setDrawer(entry.code) },
                  h('td', { className: 'hj-num' }, entry.code || '—'),
                  h('td', null, entry.name || '—'),
                  h('td', null, entry.category ? t('cat_' + entry.category) : '—'),
                  h('td', { className: 'hj-num' }, fmtNum(entry.scaleYi, 2)),
                  h('td', { className: 'hj-num' }, fmtSignedPct(entry.returns && entry.returns.m3)),
                  h('td', { className: 'hj-num' }, fmtSignedPct(entry.returns && entry.returns.y1)),
                  h('td', { className: 'hj-num' }, fmtSignedPct(entry.indicators && entry.indicators.returns && entry.indicators.returns.r60)),
                  h('td', { className: 'hj-num' }, fmtPct(entry.indicators && entry.indicators.drawdown && entry.indicators.drawdown.max60)),
                  h('td', { className: 'hj-num' }, scoreTotalOf(entry) !== null ? fmtNum(scoreTotalOf(entry), 1) : '—'),
                  h('td', null, h('span', { className: 'hj-chips' }, parts))
                )
              })
            )
          )
        )
        body = h(
          'div',
          null,
          body,
          h(
            'div',
            { className: 'hj-toolbar', style: { marginTop: '10px', marginBottom: 0 } },
            h('span', { className: 'hj-hint-inline' }, t('poolTotal', total)),
            h('span', { className: 'hj-spacer' }),
            h('button', { type: 'button', className: 'hj-btn hj-btn--small', disabled: page <= 1, onClick: () => setPage(Math.max(1, page - 1)) }, t('prevPage')),
            h('span', { className: 'hj-hint-inline' }, t('pageInfo', page, pages)),
            h('button', { type: 'button', className: 'hj-btn hj-btn--small', disabled: page >= pages, onClick: () => setPage(Math.min(pages, page + 1)) }, t('nextPage'))
          )
        )
      }

      return h(
        'div',
        null,
        h(
          Card,
          {
            title: t('poolTitle'),
            sub: (() => {
              const sel = data && data.stats && data.stats.selection;
              if (sel && sel.mode === 'legacy') return t('poolSubLegacy');
              const base = t('poolSubFull');
              const dropped = sel && sel.antiChase ? Number(sel.antiChase.dropped) : 0;
              let line = base + (dropped > 0 ? ' · ' + t('poolAntiChased', String(dropped)) : '');
              const alloc = sel && sel.allocation;
              if (alloc && alloc.enabled && alloc.targets) {
                line += ' · ' + t('poolAlloc', String(Math.round(alloc.targets.equity * 100)), String(Math.round(alloc.targets.bond * 100)));
              }
              return line;
            })(),
            right: data && data.builtAt ? h('span', { className: 'hj-hint-inline' }, t('poolBuiltAt', fmtDate(data.builtAt), fmtDate(data.tradeDate))) : null,
          },
          h(
            'div',
            { className: 'hj-toolbar' },
            h(
              'select',
              { className: 'hj-select', style: { width: 'auto' }, value: category, onChange: (e) => setCategory(e.target.value) },
              h('option', { value: 'all' }, t('catAll')),
              CATEGORIES.map((c) => h('option', { key: c, value: c }, t('cat_' + c)))
            ),
            h('input', { className: 'hj-input', placeholder: t('poolSearch'), value: qInput, onChange: (e) => setQInput(e.target.value) }),
            h(
              'select',
              { className: 'hj-select', style: { width: 'auto' }, value: sort, onChange: (e) => setSort(e.target.value) },
              h('option', { value: 'score' }, t('sort_score')),
              h('option', { value: 'mom60' }, t('sort_mom60')),
              h('option', { value: 'drawdown' }, t('sort_drawdown')),
              h('option', { value: 'scale' }, t('sort_scale'))
            ),
            h(
              'button',
              { type: 'button', className: 'hj-btn hj-btn--small', onClick: () => setOrder(order === 'desc' ? 'asc' : 'desc') },
              t('sortOrder') + '：' + (order === 'desc' ? '↓' : '↑')
            ),
            data && data.stats ? h('span', { className: 'hj-hint-inline' }, t('poolTotal', total)) : null
          ),
          body
        ),
        drawer ? h(FundDrawer, { t, code: drawer, onClose: () => setDrawer(null) }) : null,
        h(DisclaimerBar, { t })
      )
    }

    // ------------------------------------------------------------------ 模拟盘
    function txTone(type) {
      if (type === 'buy') return 'buy'
      if (type === 'sell') return 'warn'
      if (type === 'dividend') return 'hold'
      return 'neutral'
    }

    function TradeForm({ t, accountId, onDone, notify }) {
      const [form, setForm] = React.useState({ type: 'buy', code: '', amount: '', shares: '', nav: '', confidence: 3, note: '' })
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState(null)
      const set = (key, value) => setForm((prev) => Object.assign({}, prev, { [key]: value }))
      const needsCode = form.type === 'buy' || form.type === 'sell' || form.type === 'dividend'
      const needsAmount = form.type === 'buy' || form.type === 'dividend' || form.type === 'cashIn' || form.type === 'cashOut'
      const submit = async (e) => {
        if (e && e.preventDefault) e.preventDefault()
        if (busy) return
        setErr(null)
        if (needsCode && !/^\d{6}$/.test(String(form.code).trim())) {
          setErr(new Error(t('paperInvalidCode')))
          return
        }
        if (needsAmount && !(numOrNull(form.amount) > 0)) {
          setErr(new Error(t('paperRequiredAmount')))
          return
        }
        if (form.type === 'sell' && !(numOrNull(form.shares) > 0)) {
          setErr(new Error(t('paperRequiredAmount')))
          return
        }
        const body = { accountId: accountId, type: form.type, confidence: Number(form.confidence) || 3, note: String(form.note || '').trim() }
        if (needsCode) body.code = String(form.code).trim()
        if (needsAmount) body.amount = Number(form.amount)
        if (form.type === 'sell') body.shares = Number(form.shares)
        if (form.nav !== '' && form.nav !== null && numOrNull(form.nav) !== null) body.nav = Number(form.nav)
        setBusy(true)
        try {
          await apiRequest('/paper/transactions', { method: 'POST', body })
          notify('ok', t('toast_trade'))
          setForm((prev) => Object.assign({}, prev, { amount: '', shares: '', nav: '', note: '' }))
          if (onDone) onDone()
        } catch (error) {
          setErr(error)
        } finally {
          setBusy(false)
        }
      }
      return h(
        Card,
        { title: t('paperTradeTitle'), sub: t('paperBuyHint') },
        err ? h('div', { className: 'hj-banner hj-banner--err' }, requestErrorText(t, err)) : null,
        h(
          'form',
          { className: 'hj-form', onSubmit: submit },
          h(
            'div',
            { className: 'hj-form-row' },
            h(
              Field,
              { label: t('paperTradeType') },
              h(
                'select',
                { className: 'hj-select', value: form.type, onChange: (e) => set('type', e.target.value) },
                TRADE_TYPES.map((ty) => h('option', { key: ty, value: ty }, t('tx_' + ty)))
              )
            ),
            needsCode ? h(Field, { label: t('paperCode') }, h('input', { className: 'hj-input', inputMode: 'numeric', maxLength: 6, placeholder: '000001', value: form.code, onChange: (e) => set('code', e.target.value) })) : null,
            form.type === 'sell' ? h(Field, { label: t('paperShares') }, h('input', { className: 'hj-input', type: 'number', min: 0, step: 0.01, value: form.shares, onChange: (e) => set('shares', e.target.value) })) : null,
            needsAmount ? h(Field, { label: t('paperAmount') }, h('input', { className: 'hj-input', type: 'number', min: 0, step: 100, value: form.amount, onChange: (e) => set('amount', e.target.value) })) : null,
            form.type === 'buy' || form.type === 'sell' ? h(Field, { label: t('paperNav'), hint: t('paperNavOptional') }, h('input', { className: 'hj-input', type: 'number', min: 0, step: 0.0001, value: form.nav, onChange: (e) => set('nav', e.target.value) })) : null,
            needsCode
              ? h(
                  Field,
                  { label: t('paperConfidence') },
                  h(
                    'select',
                    { className: 'hj-select', value: form.confidence, onChange: (e) => set('confidence', e.target.value) },
                    [1, 2, 3, 4, 5].map((n) => h('option', { key: n, value: n }, new Array(n + 1).join('★') + ' ' + n))
                  )
                )
              : null
          ),
          h(Field, { label: t('paperNote') }, h('input', { className: 'hj-input', maxLength: 200, placeholder: t('paperNotePlaceholder'), value: form.note, onChange: (e) => set('note', e.target.value) })),
          h(
            'div',
            { className: 'hj-actions-row' },
            h('button', { type: 'submit', className: 'hj-btn hj-btn--primary', disabled: busy }, busy ? t('saving') : t('paperSubmit'))
          )
        )
      )
    }

    function PaperTab({ t, tick, notify }) {
      const [version, setVersion] = React.useState(0)
      const bump = React.useCallback(() => setVersion((v) => v + 1), [])
      const accountsR = useApi('/paper/accounts', tick + version)
      const accounts = (accountsR.data && accountsR.data.accounts) || []
      const [accountId, setAccountId] = React.useState(null)
      React.useEffect(() => {
        if (!accountId && accounts.length) setAccountId(accounts[0].id)
      }, [accountId, accounts])
      const activeId = accountId || (accounts[0] && accounts[0].id) || null
      const portfolioR = useApi(activeId ? '/paper/portfolio?accountId=' + encodeURIComponent(activeId) : null, tick + version)
      const txR = useApi(activeId ? '/paper/transactions?accountId=' + encodeURIComponent(activeId) + '&limit=100' : null, tick + version)
      const metricsR = useApi(activeId ? '/paper/metrics?accountId=' + encodeURIComponent(activeId) : null, tick + version)
      const snapsR = useApi(activeId ? '/paper/snapshots?accountId=' + encodeURIComponent(activeId) : null, tick + version)
      const [pendingDelete, setPendingDelete] = React.useState(null)
      const [createOpen, setCreateOpen] = React.useState(false)
      const [createForm, setCreateForm] = React.useState({ name: '', kind: 'virtual', initialCash: 100000 })
      const [createBusy, setCreateBusy] = React.useState(false)
      const [createErr, setCreateErr] = React.useState(null)

      const portfolio = portfolioR.data || null
      const txRows = (txR.data && txR.data.rows) || []
      const metrics = (metricsR.data && metricsR.data.metrics) || metricsR.data || null
      const snapRows = (snapsR.data && snapsR.data.rows) || []
      const snapshotValues = snapRows
        .map((row) => {
          if (!row) return null
          const t1 = numOrNull(row.total)
          if (t1 !== null) return t1
          const t2 = numOrNull(row.totalAsset)
          if (t2 !== null) return t2
          const cash = numOrNull(row.cash) || 0
          const mv = numOrNull(row.marketValue) || 0
          return cash + mv || null
        })
        .filter((v) => v !== null)

      const createAccount = async (e) => {
        if (e && e.preventDefault) e.preventDefault()
        if (createBusy) return
        setCreateBusy(true)
        setCreateErr(null)
        try {
          const data = await apiRequest('/paper/accounts', {
            method: 'POST',
            body: { name: String(createForm.name || '').trim(), kind: createForm.kind, initialCash: Number(createForm.initialCash) || 0 },
          })
          notify('ok', t('toast_account'))
          setCreateOpen(false)
          if (data && data.id) setAccountId(data.id)
          bump()
        } catch (error) {
          setCreateErr(error)
        } finally {
          setCreateBusy(false)
        }
      }

      const removeTx = async (id) => {
        try {
          await apiRequest('/paper/transactions/' + encodeURIComponent(id), { method: 'DELETE' })
          notify('ok', t('toast_deleted'))
          setPendingDelete(null)
          bump()
        } catch (error) {
          notify('error', requestErrorText(t, error))
        }
      }

      const accountCards = accounts.map((acc) =>
        h(
          'div',
          {
            key: acc.id,
            className: 'hj-account-card' + (acc.id === activeId ? ' hj-account-card--active' : ''),
            onClick: () => setAccountId(acc.id),
          },
          h('div', { className: 'hj-account-name' }, acc.name || acc.id, h(Badge, { tone: acc.kind === 'mirror' ? 'warn' : 'hold' }, t('kind_' + (acc.kind || 'virtual')))),
          h('div', { className: 'hj-account-meta' }, t('paperInitialCash') + ' ' + fmtMoney(acc.initialCash) + ' · ' + fmtDate(acc.createdAt))
        )
      )

      const createBlock = createOpen
        ? h(
            'form',
            { className: 'hj-banner hj-banner--info', style: { display: 'block' }, onSubmit: createAccount },
            createErr ? h('div', { className: 'hj-banner hj-banner--err' }, requestErrorText(t, createErr)) : null,
            h(
              'div',
              { className: 'hj-form-row' },
              h(Field, { label: t('paperName') }, h('input', { className: 'hj-input', value: createForm.name, onChange: (e) => setCreateForm(Object.assign({}, createForm, { name: e.target.value })) })),
              h(
                Field,
                { label: t('paperKind') },
                h(
                  'select',
                  { className: 'hj-select', value: createForm.kind, onChange: (e) => setCreateForm(Object.assign({}, createForm, { kind: e.target.value })) },
                  h('option', { value: 'virtual' }, t('kind_virtual')),
                  h('option', { value: 'mirror' }, t('kind_mirror'))
                )
              ),
              h(Field, { label: t('paperInitialCash') }, h('input', { className: 'hj-input', type: 'number', min: 0, step: 1000, value: createForm.initialCash, onChange: (e) => setCreateForm(Object.assign({}, createForm, { initialCash: e.target.value })) }))
            ),
            h(
              'div',
              { className: 'hj-actions-row' },
              h('button', { type: 'submit', className: 'hj-btn hj-btn--primary', disabled: createBusy }, createBusy ? t('saving') : t('paperCreateSubmit')),
              h('button', { type: 'button', className: 'hj-btn hj-btn--ghost', onClick: () => setCreateOpen(false) }, t('cancel'))
            )
          )
        : null

      const summary = portfolio
        ? h(
            'div',
            { className: 'hj-grid hj-grid--4', style: { marginBottom: '14px' } },
            h(StatCard, { label: t('paperCash'), value: fmtMoney(portfolio.cash) }),
            h(StatCard, { label: t('paperMarketValue'), value: fmtMoney(portfolio.marketValue) }),
            h(StatCard, { label: t('paperTotal'), value: fmtMoney(portfolio.total) }),
            h(StatCard, { label: t('paperPending'), value: String((portfolio.pending && portfolio.pending.length) || 0) })
          )
        : null

      const metricKeys = ['totalReturn', 'annualized', 'maxDrawdown', 'volatility', 'sharpe', 'winRate', 'benchmarkReturn', 'excess']
      const metricCards = metrics
        ? h(
            'div',
            { className: 'hj-grid hj-grid--4' },
            metricKeys.map((key) => {
              let value = '—'
              if (metrics[key] !== undefined && metrics[key] !== null) {
                if (key === 'sharpe') value = fmtNum(metrics[key], 2)
                else value = fmtSignedPct(metrics[key])
              }
              return h(StatCard, { key, label: t('metric_' + key), value, small: true })
            }).concat([h(StatCard, { key: 'days', label: t('metric_days'), value: fmtInt(metrics.days), small: true })])
          )
        : h('div', { className: 'hj-muted' }, t('metricEmpty'))

      const positions = (portfolio && portfolio.positions) || []
      const positionsBlock = positions.length
        ? h(
            'div',
            { className: 'hj-table-wrap' },
            h(
              'table',
              { className: 'hj-table' },
              h('thead', null, h('tr', null, h('th', null, t('recCode')), h('th', null, t('recName')), h('th', null, t('paperShares')), h('th', null, t('paperNav')), h('th', null, t('paperMarketValue')), h('th', null, 'PNL'), h('th', null, t('paperConfidence')))),
              h(
                'tbody',
                null,
                positions.map((p) =>
                  h(
                    'tr',
                    { key: p.code },
                    h('td', { className: 'hj-num' }, p.code || '—'),
                    h('td', null, p.name || '—'),
                    h('td', { className: 'hj-num' }, fmtNum(p.shares, 2)),
                    h('td', { className: 'hj-num' }, fmtNum(p.lastNav, 4)),
                    h('td', { className: 'hj-num' }, fmtMoney(p.marketValue)),
                    h('td', { className: 'hj-num ' + (numOrNull(p.pnl) > 0 ? 'hj-up' : numOrNull(p.pnl) < 0 ? 'hj-down' : '') }, fmtMoney(p.pnl) + ' / ' + fmtSignedPct(p.pnlPct)),
                    h('td', null, h(Stars, { value: p.confidenceAvg }))
                  )
                )
              )
            )
          )
        : h(Empty, { t, title: t('paperNoPositions') })

      const txBlock = txRows.length
        ? h(
            'div',
            { className: 'hj-table-wrap' },
            h(
              'table',
              { className: 'hj-table' },
              h(
                'thead',
                null,
                h('tr', null, h('th', null, t('reviewDate')), h('th', null, t('paperTradeType')), h('th', null, t('recCode')), h('th', null, t('paperAmount')), h('th', null, t('paperNav')), h('th', null, t('paperConfidence')), h('th', null, t('poolColStatus')), h('th', null, ''))
              ),
              h(
                'tbody',
                null,
                txRows.map((tx) => {
                  const canDelete = tx.status === 'pending'
                  return h(
                    'tr',
                    { key: tx.id },
                    h('td', { className: 'hj-num' }, fmtDate(tx.tradeDate || tx.ts)),
                    h('td', null, h(Badge, { tone: txTone(tx.type) }, t('tx_' + tx.type))),
                    h('td', null, (tx.code || '—') + (tx.name ? ' ' + tx.name : '')),
                    h('td', { className: 'hj-num' }, fmtMoney(tx.amount)),
                    h('td', { className: 'hj-num' }, tx.nav !== null && tx.nav !== undefined ? fmtNum(tx.nav, 4) : t('paperNavPending')),
                    h('td', null, h(Stars, { value: tx.confidence })),
                    h('td', null, h(Badge, { tone: tx.status === 'done' ? 'hold' : 'warn' }, t('status_' + (tx.status || 'pending')))),
                    h(
                      'td',
                      null,
                      canDelete
                        ? pendingDelete === tx.id
                          ? h(
                              'span',
                              { className: 'hj-chips' },
                              h('button', { type: 'button', className: 'hj-btn hj-btn--small hj-btn--danger', onClick: () => removeTx(tx.id) }, t('paperDeleteConfirm')),
                              h('button', { type: 'button', className: 'hj-btn hj-btn--small', onClick: () => setPendingDelete(null) }, t('cancel'))
                            )
                          : h('button', { type: 'button', className: 'hj-btn hj-btn--small', onClick: () => setPendingDelete(tx.id) }, t('paperDelete'))
                        : null
                    )
                  )
                })
              )
            )
          )
        : h(Empty, { t, title: t('paperNoTransactions') })

      const chartBlock = snapshotValues.length >= 2
        ? h(
            'div',
            { className: 'hj-chart-wrap' },
            h(SvgLine, { values: snapshotValues, height: 150, ariaLabel: t('paperSnapshots') }),
            h(
              'div',
              { className: 'hj-chart-meta' },
              h('span', null, fmtDate(snapRows[0] && (snapRows[0].date || snapRows[0].asOf))),
              h('span', null, fmtMoney(snapshotValues[snapshotValues.length - 1])),
              h('span', null, fmtDate(snapRows[snapRows.length - 1] && (snapRows[snapRows.length - 1].date || snapRows[snapRows.length - 1].asOf)))
            )
          )
        : h(Empty, { t, title: t('paperSnapshotEmpty') })

      let content
      if (accountsR.status === 'loading' && !accountsR.data) content = h(Loading, { t })
      else if (accountsR.status === 'error') content = h(ErrorBox, { t, error: accountsR.error, onRetry: accountsR.reload })
      else if (!accounts.length)
        content = h(
          'div',
          null,
          h(Empty, { t, title: t('paperNoAccounts'), hint: t('paperNoAccountsHint'), action: h('button', { type: 'button', className: 'hj-btn hj-btn--primary', onClick: () => setCreateOpen(true) }, t('paperCreate')) }),
          createBlock
        )
      else {
        content = h(
          'div',
          null,
          h('div', { className: 'hj-account-row' }, accountCards, h('button', { type: 'button', className: 'hj-btn', onClick: () => setCreateOpen(true) }, t('paperCreate'))),
          createBlock,
          portfolioR.status === 'error' ? h(ErrorBox, { t, error: portfolioR.error, onRetry: portfolioR.reload }) : null,
          summary,
          h(Card, { title: t('paperMetrics'), sub: t('paperTitle') }, metricCards),
          h(Card, { title: t('paperSnapshots') }, chartBlock),
          h(
            Card,
            { title: t('paperPositions') },
            positions.length ? positionsBlock : h(Empty, { t, title: t('paperNoPositions') })
          ),
          h('div', { className: 'hj-grid hj-grid--2-1' },
            h(Card, { title: t('paperTransactions') }, txBlock),
            h(TradeForm, { t, accountId: activeId, onDone: bump, notify })
          )
        )
      }

      return h('div', null, h(Card, { title: t('paperTitle'), sub: t('paperSub') }, content), h(DisclaimerBar, { t }))
    }

    // ------------------------------------------------------------------ 复盘
    function ReportDetail({ t, type, date }) {
      const r = useApi('/reports/' + type + '/' + date)
      if (r.status === 'loading' && !r.data) return h(Loading, { t })
      if (r.status === 'error') return h(ErrorBox, { t, error: r.error, onRetry: r.reload })
      const report = r.data || {}
      const json = report.json || {}
      const metrics = json.metrics || null
      const metricKeys = metrics ? Object.keys(metrics).slice(0, 8) : []
      const rows = []
      if (metricKeys.length) {
        rows.push(
          h(
            'div',
            { className: 'hj-grid hj-grid--4', key: 'm' },
            metricKeys.map((key) => {
              const v = metrics[key]
              let text = '—'
              if (typeof v === 'number') text = Math.abs(v) <= 1 ? fmtSignedPct(v) : fmtNum(v, 2)
              else if (v !== null && v !== undefined && typeof v !== 'object') text = String(v)
              return h(StatCard, { key, label: key, value: text, small: true })
            })
          )
        )
      }
      return h(
        'div',
        null,
        h('div', { className: 'hj-flex', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '8px' } },
          h('div', { className: 'hj-card-title' }, t('reviewDetail') + ' · ' + t('type_' + type) + ' ' + fmtDate(date)),
          report.markdown === null ? h(Badge, { tone: 'warn' }, t('reviewFileMissing')) : null
        ),
        report.markdown
          ? h(MarkdownView, { text: report.markdown, emptyText: t('reviewMarkdownEmpty') })
          : h('div', null, h('div', { className: 'hj-muted', style: { marginBottom: '8px' } }, t('reviewMarkdownEmpty')), rows)
      )
    }

    function ReviewTab({ t, tick, notify }) {
      const [version, setVersion] = React.useState(0)
      const [typeFilter, setTypeFilter] = React.useState('all')
      const [selected, setSelected] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const r = useApi('/reports', tick + version)
      const rows = (r.data && r.data.rows) || []
      const filtered = typeFilter === 'all' ? rows : rows.filter((row) => row.type === typeFilter)
      const generate = async () => {
        if (busy) return
        setBusy(true)
        try {
          const data = await apiRequest('/reports/generate', { method: 'POST', body: { type: 'daily' } })
          notify('ok', t('toast_report'))
          setVersion((v) => v + 1)
          if (data && data.date) setSelected({ type: data.type || 'daily', date: data.date })
        } catch (error) {
          notify('error', requestErrorText(t, error))
        } finally {
          setBusy(false)
        }
      }
      let listBody
      if (r.status === 'loading' && !r.data) listBody = h(Loading, { t })
      else if (r.status === 'error') listBody = h(ErrorBox, { t, error: r.error, onRetry: r.reload })
      else if (!filtered.length) listBody = h(Empty, { t, title: t('reviewEmpty'), hint: t('reviewEmptyHint'), action: h('button', { type: 'button', className: 'hj-btn hj-btn--primary', disabled: busy, onClick: generate }, busy ? t('reviewGenerating') : t('reviewGenerate')) })
      else {
        listBody = h(
          'div',
          { className: 'hj-table-wrap' },
          h(
            'table',
            { className: 'hj-table' },
            h('thead', null, h('tr', null, h('th', null, t('reviewDate')), h('th', null, t('reviewTypeCol')), h('th', null, ''))),
            h(
              'tbody',
              null,
              filtered.map((row) =>
                h(
                  'tr',
                  { key: row.type + '-' + row.date, className: 'hj-row--click', onClick: () => setSelected({ type: row.type, date: row.date }) },
                  h('td', { className: 'hj-num' }, row.date),
                  h('td', null, h(Badge, { tone: row.type === 'daily' ? 'hold' : row.type === 'weekly' ? 'neutral' : 'muted' }, t('type_' + row.type))),
                  h('td', null, h('span', { className: 'hj-hint-inline' }, t('reviewView') + ' →'))
                )
              )
            )
          )
        )
      }
      return h(
        'div',
        null,
        h(
          Card,
          {
            title: t('reviewTitle'),
            sub: t('reviewSub'),
            right: h(
              'div',
              { className: 'hj-card-right' },
              h(
                'select',
                { className: 'hj-select', style: { width: 'auto' }, value: typeFilter, onChange: (e) => setTypeFilter(e.target.value) },
                h('option', { value: 'all' }, t('reviewFilterAll')),
                h('option', { value: 'daily' }, t('type_daily')),
                h('option', { value: 'weekly' }, t('type_weekly')),
                h('option', { value: 'monthly' }, t('type_monthly'))
              ),
              h('button', { type: 'button', className: 'hj-btn hj-btn--primary', disabled: busy, onClick: generate }, busy ? t('reviewGenerating') : t('reviewGenerate'))
            ),
          },
          listBody
        ),
        h(Card, null, selected ? h(ReportDetail, { t, type: selected.type, date: selected.date }) : h(Empty, { t, title: t('reviewDetail'), hint: t('reviewSelectHint') })),
        h(DisclaimerBar, { t })
      )
    }

    // ------------------------------------------------------------------ 设置页
    function normalizeBenchmarks(meta) {
      const raw = meta && meta.benchmarks
      const list = []
      if (Array.isArray(raw)) {
        raw.forEach((b) => {
          if (b && b.code) list.push({ key: b.key || b.code, code: b.code, name: b.name || b.code })
        })
      } else if (raw && typeof raw === 'object') {
        Object.keys(raw).forEach((k) => {
          const b = raw[k] || {}
          const code = b.code || (typeof b === 'string' ? b : k)
          list.push({ key: k, code: code, name: b.name || b.label || code })
        })
      }
      return list.length ? list : BENCH_FALLBACK.slice()
    }

    function normalizeWeights(raw) {
      const out = {}
      let sum = 0
      SCORE_PARTS.forEach((k) => {
        const v = Math.max(0, Number(raw && raw[k]) || 0)
        out[k] = v
        sum += v
      })
      if (sum <= 0) return Object.assign({}, DEFAULT_WEIGHTS)
      const rounded = {}
      let total = 0
      SCORE_PARTS.forEach((k) => {
        rounded[k] = Math.round((out[k] / sum) * 1000) / 10
        total += rounded[k]
      })
      rounded[SCORE_PARTS[0]] = Math.round((rounded[SCORE_PARTS[0]] + (100 - total)) * 10) / 10
      return rounded
    }

    const toPctInput = (fraction) => {
      const n = numOrNull(fraction)
      if (n === null) return ''
      const v = n * 100
      return String(Math.round(v * 1000) / 1000)
    }
    const fromPctInput = (value) => {
      const n = numOrNull(value)
      return n === null ? 0 : n / 100
    }

    function fromConfig(cfg) {
      const c = cfg || {}
      const schedule = c.schedule || {}
      const selection = c.selection || {}
      return {
        riskTier: (c.risk && c.risk.tier) || 'mid',
        horizon: c.horizon || 'mid',
        recommendCount: (c.pool && c.pool.recommendCount) || 10,
        categories: Object.assign({ equity: true, index: true, bond: true, etf: true }, (c.pool && c.pool.categories) || {}),
        selection: {
          mode: selection.mode === 'legacy' ? 'legacy' : 'full',
          antiChase: {
            enabled: !(selection.antiChase && selection.antiChase.enabled === false),
            quantile: selection.antiChase && selection.antiChase.quantile !== undefined ? selection.antiChase.quantile : 0.9,
          },
          dedupe: {
            family: !(selection.dedupe && selection.dedupe.family === false),
            themeCap: selection.dedupe && selection.dedupe.themeCap !== undefined ? selection.dedupe.themeCap : 2,
          },
          allocation: {
            enabled: !!(selection.allocation && selection.allocation.enabled),
            equityTarget: selection.allocation && selection.allocation.equityTarget !== undefined ? selection.allocation.equityTarget : 0.65,
          },
        },
        weights: Object.assign({}, DEFAULT_WEIGHTS, c.weights || {}),
        schedule: {
          intraday: { enabled: !(schedule.intraday && schedule.intraday.enabled === false), time: (schedule.intraday && schedule.intraday.time) || '14:30' },
          close: { enabled: !(schedule.close && schedule.close.enabled === false), time: (schedule.close && schedule.close.time) || '21:30' },
          catchUpMinutes: schedule.catchUpMinutes !== undefined ? schedule.catchUpMinutes : 120,
        },
        benchmarkCode: (c.benchmark && c.benchmark.code) || BENCH_FALLBACK[0].code,
        paper: Object.assign(
          { buyFeeDiscount: 0.1, redeemLt7d: 0.015, redeemLt1y: 0.005, redeemGe1y: 0, etfRate: 0.00025, etfMin: 5 },
          c.paper || {}
        ),
        plan: Object.assign({ enabled: true, frequency: 'weekly', weekday: 1, monthDay: 1, amountYuan: 1000, holdCount: 3 }, c.plan || {}),
        meta: {
          dataDir: (c.meta && c.meta.dataDir) || '',
          benchmarks: normalizeBenchmarks(c.meta),
          disclaimer: (c.meta && c.meta.disclaimer) || DISCLAIMER,
          dataDisclaimer: (c.meta && c.meta.dataDisclaimer) || DATA_DISCLAIMER,
        },
      }
    }

    function SettingsPanel({ t }) {
      const cfgR = useApi('/config', 0)
      const statusR = useApi('/status', 0)
      const { items, notify, dismiss } = useToasts()
      const [form, setForm] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const [err, setErr] = React.useState(null)
      const [refreshBusy, setRefreshBusy] = React.useState(false)
      const [webUrl, setWebUrl] = React.useState('')

      React.useEffect(() => {
        let alive = true
        apiRequest('/webui')
          .then((data) => {
            if (alive && data && data.url) setWebUrl(String(data.url))
          })
          .catch(() => {
            /* 网页服务没起来时留空，点按钮仍会尝试打开默认地址 */
          })
        return () => {
          alive = false
        }
      }, [])

      React.useEffect(() => {
        if (!form && cfgR.status === 'ok' && cfgR.data) setForm(fromConfig(cfgR.data))
      }, [form, cfgR.status, cfgR.data])

      const openWebui = async () => {
        let url = webUrl || 'http://127.0.0.1:5391/'
        try {
          const data = await apiRequest('/webui')
          if (data && data.url) url = String(data.url)
        } catch {
          /* 用已知地址 */
        }
        window.open(url, '_blank', 'noopener')
      }

      const setTop = (key, value) => setForm((prev) => Object.assign({}, prev, { [key]: value }))
      const setSection = (section, patch) =>
        setForm((prev) => Object.assign({}, prev, { [section]: Object.assign({}, prev[section], patch) }))

      const save = async () => {
        if (saving || !form) return
        const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/
        if (!timeRe.test(form.schedule.intraday.time) || !timeRe.test(form.schedule.close.time)) {
          setErr(new Error(t('invalidTime')))
          return
        }
        const cats = CATEGORIES.filter((c) => form.categories[c])
        if (!cats.length) {
          setErr(new Error(t('atLeastOneCategory')))
          return
        }
        const bench = (form.meta.benchmarks || []).filter((b) => b.code === form.benchmarkCode)[0] || (form.meta.benchmarks || [])[0]
        const patch = {
          risk: { tier: form.riskTier },
          horizon: form.horizon,
          pool: { recommendCount: Math.max(1, Math.min(30, Number(form.recommendCount) || 10)), categories: Object.assign({}, form.categories) },
          selection: {
            mode: form.selection.mode === 'legacy' ? 'legacy' : 'full',
            antiChase: {
              enabled: Boolean(form.selection.antiChase.enabled),
              quantile: Math.max(0.5, Math.min(0.99, Number(form.selection.antiChase.quantile) || 0.9)),
            },
            dedupe: {
              family: Boolean(form.selection.dedupe.family),
              themeCap: Math.max(0, Math.min(10, Math.round(Number(form.selection.dedupe.themeCap) || 0))),
            },
            allocation: {
              enabled: Boolean(form.selection.allocation.enabled),
              equityTarget: Math.max(0.3, Math.min(0.9, Number(form.selection.allocation.equityTarget) || 0.65)),
            },
          },
          weights: normalizeWeights(form.weights),
          schedule: {
            intraday: { enabled: Boolean(form.schedule.intraday.enabled), time: form.schedule.intraday.time },
            close: { enabled: Boolean(form.schedule.close.enabled), time: form.schedule.close.time },
            catchUpMinutes: Math.max(0, Number(form.schedule.catchUpMinutes) || 0),
          },
          benchmark: bench ? { key: bench.key, code: bench.code, name: bench.name } : undefined,
          paper: {
            buyFeeDiscount: Math.max(0, Math.min(1, Number(form.paper.buyFeeDiscount) || 0)),
            redeemFee: {
              lt7d: fromPctInput(form.paper.redeemLt7d),
              lt1y: fromPctInput(form.paper.redeemLt1y),
              ge1y: fromPctInput(form.paper.redeemGe1y),
            },
            etfFee: { rate: fromPctInput(form.paper.etfRate), min: Math.max(0, Number(form.paper.etfMin) || 0) },
          },
          plan: {
            enabled: Boolean(form.plan.enabled),
            frequency: form.plan.frequency,
            weekday: Number(form.plan.weekday) || 1,
            monthDay: Number(form.plan.monthDay) || 1,
            amountYuan: Math.max(0, Number(form.plan.amountYuan) || 0),
            holdCount: Math.max(1, Math.min(10, Number(form.plan.holdCount) || 3)),
          },
        }
        if (!patch.benchmark) delete patch.benchmark
        setSaving(true)
        setErr(null)
        try {
          const data = await apiRequest('/config', { method: 'PUT', body: patch })
          setForm(fromConfig(data))
          notify('ok', t('toast_saved'))
        } catch (error) {
          setErr(error)
        } finally {
          setSaving(false)
        }
      }

      const resetForm = async () => {
        try {
          const data = await apiRequest('/config/reset', { method: 'POST', body: {} })
          setForm(fromConfig(data))
          notify('info', t('toast_reset'))
        } catch (error) {
          setErr(error)
        }
      }

      const refreshAll = async () => {
        if (refreshBusy) return
        setRefreshBusy(true)
        setErr(null)
        try {
          const data = await apiRequest('/refresh', { method: 'POST', body: { scope: 'all' } })
          const warnings = (data && data.warnings) || []
          notify(warnings.length ? 'warn' : 'ok', warnings.length ? t('toast_refreshWarn', warnings.length) : t('toast_refreshed'))
          statusR.reload()
        } catch (error) {
          setErr(error)
        } finally {
          setRefreshBusy(false)
        }
      }

      if (!form) {
        if (cfgR.status === 'error') return h('div', { className: 'hj-app', style: { padding: '0', background: 'transparent', minHeight: 0 } }, h(ErrorBox, { t, error: cfgR.error, onRetry: cfgR.reload }))
        return h('div', { className: 'hj-app', style: { padding: '0', background: 'transparent', minHeight: 0 } }, h(Loading, { t }))
      }

      const weightSum = SCORE_PARTS.reduce((acc, k) => acc + (Number(form.weights[k]) || 0), 0)
      const fresh = (statusR.data && statusR.data.dataFreshness) || null
      const macroFresh = fresh && fresh.macro
      const poolFresh = fresh && fresh.pool

      const riskRadios = h(
        'div',
        { className: 'hj-radio-list' },
        RISK_ORDER.map((tier) =>
          h(
            'div',
            {
              key: tier,
              className: 'hj-radio' + (form.riskTier === tier ? ' hj-radio--active' : ''),
              onClick: () =>
                setForm((prev) => Object.assign({}, prev, { riskTier: tier, weights: Object.assign({}, RISK_WEIGHTS[tier]) })),
            },
            h('span', null, t('riskTier_' + tier)),
            h('small', null, t('riskDrawdown', fmtPct(RISK_DD[tier], 0)))
          )
        )
      )

      const catChecks = h(
        'div',
        { className: 'hj-chips' },
        CATEGORIES.map((c) =>
          h(
            'label',
            { key: c, className: 'hj-check' },
            h('input', { type: 'checkbox', checked: Boolean(form.categories[c]), onChange: (e) => setSection('categories', { [c]: e.target.checked }) }),
            t('cat_' + c)
          )
        )
      )

      const weightRows = h(
        'div',
        { className: 'hj-grid', style: { gap: '4px' } },
        SCORE_PARTS.map((k) =>
          h(
            'div',
            { key: k, className: 'hj-range-row' },
            h('span', { className: 'hj-muted' }, t('weight_' + k)),
            h('input', {
              type: 'range',
              min: 0,
              max: 100,
              step: 1,
              value: Number(form.weights[k]) || 0,
              onChange: (e) => setSection('weights', { [k]: Number(e.target.value) }),
            }),
            h('span', { className: 'hj-range-val' }, String(Math.round(Number(form.weights[k]) || 0)))
          )
        ),
        h('div', { className: 'hj-hint-inline' }, t('weightsHint') + ' · ' + t('weightsSum', Math.round(weightSum)))
      )

      const schedRow = (key, label) => {
        const cur = form.schedule[key]
        return h(
          'div',
          { className: 'hj-schedule-row' },
          h(
            'label',
            { className: 'hj-check', style: { minWidth: '130px' } },
            h('input', { type: 'checkbox', checked: Boolean(cur.enabled), onChange: (e) => setSection('schedule', { [key]: Object.assign({}, cur, { enabled: e.target.checked }) }) }),
            label
          ),
          h('input', {
            className: 'hj-input',
            type: 'time',
            style: { width: '120px' },
            value: cur.time,
            onChange: (e) => setSection('schedule', { [key]: Object.assign({}, cur, { time: e.target.value }) }),
          }),
          h('span', { className: 'hj-hint-inline' }, t('scheduleSub'))
        )
      }

      const numInput = (value, onChange, extra) =>
        h('input', Object.assign({ className: 'hj-input', type: 'number', value: value, onChange: (e) => onChange(e.target.value) }, extra || {}))

      const benchmarkOptions = (form.meta.benchmarks || []).map((b) => h('option', { key: b.code, value: b.code }, b.name + '（' + b.code + '）'))

      const content = h(
        'div',
        null,
        h(
          'div',
          { className: 'hj-header', style: { marginBottom: '12px' } },
          h('div', null, h('h1', { className: 'hj-title' }, h('span', { className: 'hj-title-dot' }), t('setTitle')), h('div', { className: 'hj-sub' }, t('setSub'))),
          h('div', { className: 'hj-header-right' },
            h('button', { type: 'button', className: 'hj-btn hj-btn--primary', disabled: saving, onClick: save }, saving ? t('saving') : t('settingsSave')),
            h('button', { type: 'button', className: 'hj-btn', onClick: resetForm }, t('settingsReset'))
          )
        ),
        err ? h('div', { className: 'hj-banner hj-banner--err' }, requestErrorText(t, err)) : null,
        h(
          'div',
          { className: 'hj-settings-grid' },
          h(
            Card,
            { title: t('prefTitle'), sub: t('prefSub') },
            h('div', { className: 'hj-form' },
              h(Field, { label: t('riskTier'), hint: t('riskTierHint') }, riskRadios),
              h(Field, { label: t('horizon') },
                h('div', { className: 'hj-radio-list' },
                  HORIZONS.map((hz) => h('div', { key: hz, className: 'hj-radio' + (form.horizon === hz ? ' hj-radio--active' : ''), onClick: () => setTop('horizon', hz) }, t('horizon_' + hz)))
                )
              ),
              h(Field, { label: t('recommendCount') }, numInput(form.recommendCount, (v) => setTop('recommendCount', v), { min: 1, max: 30 })),
              h(Field, { label: t('categoriesTitle'), hint: t('categoryCheck') }, catChecks)
            )
          ),
          h(
            Card,
            { title: t('selTitle'), sub: t('selSub') },
            h('div', { className: 'hj-form' },
              h(
                Field,
                { label: t('selMode'), hint: form.selection.mode === 'full' ? t('selModeHint_full') : t('selModeHint_legacy') },
                h(
                  'select',
                  {
                    className: 'hj-select',
                    value: form.selection.mode,
                    onChange: (e) => setTop('selection', Object.assign({}, form.selection, { mode: e.target.value })),
                  },
                  h('option', { value: 'full' }, t('selMode_full')),
                  h('option', { value: 'legacy' }, t('selMode_legacy'))
                )
              ),
              h(
                'label',
                { className: 'hj-check', style: { marginTop: '10px', marginBottom: '4px' } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(form.selection.antiChase.enabled),
                  onChange: (e) =>
                    setTop(
                      'selection',
                      Object.assign({}, form.selection, {
                        antiChase: Object.assign({}, form.selection.antiChase, { enabled: e.target.checked }),
                      })
                    ),
                }),
                t('selAntiChase')
              ),
              h('div', { className: 'hj-hint-inline', style: { marginBottom: '10px' } }, t('selAntiChaseHint')),
              h(
                'label',
                { className: 'hj-check', style: { marginBottom: '4px' } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(form.selection.dedupe.family),
                  onChange: (e) =>
                    setTop(
                      'selection',
                      Object.assign({}, form.selection, {
                        dedupe: Object.assign({}, form.selection.dedupe, { family: e.target.checked }),
                      })
                    ),
                }),
                t('selDedupe')
              ),
              h('div', { className: 'hj-hint-inline', style: { marginBottom: '10px' } }, t('selDedupeHint')),
              h(
                Field,
                { label: t('selTheme'), hint: t('selThemeHint') },
                numInput(
                  form.selection.dedupe.themeCap,
                  (v) =>
                    setTop(
                      'selection',
                      Object.assign({}, form.selection, {
                        dedupe: Object.assign({}, form.selection.dedupe, { themeCap: v }),
                      })
                    ),
                  { min: 0, max: 10 }
                )
              ),
              h(
                'label',
                { className: 'hj-check', style: { marginBottom: '4px' } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(form.selection.allocation.enabled),
                  onChange: (e) =>
                    setTop(
                      'selection',
                      Object.assign({}, form.selection, {
                        allocation: Object.assign({}, form.selection.allocation, { enabled: e.target.checked }),
                      })
                    ),
                }),
                t('selAlloc')
              ),
              h('div', { className: 'hj-hint-inline', style: { marginBottom: '10px' } }, t('selAllocHint')),
              h(
                Field,
                { label: t('selEquityTarget'), hint: t('selEquityTargetHint') },
                numInput(
                  Math.round(Number(form.selection.allocation.equityTarget) * 100),
                  (v) =>
                    setTop(
                      'selection',
                      Object.assign({}, form.selection, {
                        allocation: Object.assign({}, form.selection.allocation, { equityTarget: Math.max(30, Math.min(90, v)) / 100 }),
                      })
                    ),
                  { min: 30, max: 90 }
                )
              )
            )
          ),
          h(Card, { title: t('weightsTitle'), sub: t('weightsHint') }, weightRows),
          h(
            Card,
            { title: t('scheduleTitle'), sub: t('scheduleSub') },
            schedRow('intraday', t('intraday')),
            schedRow('close', t('close')),
            h('div', { className: 'hj-schedule-row' },
              h('span', { className: 'hj-schedule-label' }, t('catchUp')),
              numInput(form.schedule.catchUpMinutes, (v) => setSection('schedule', { catchUpMinutes: v }), { min: 0, step: 30, style: { width: '110px' } }),
              h('span', { className: 'hj-hint-inline' }, t('minutes'))
            )
          ),
          h(
            Card,
            { title: t('benchmarkTitle') },
            h(Field, { label: t('benchmark') },
              h('select', { className: 'hj-select', value: form.benchmarkCode, onChange: (e) => setTop('benchmarkCode', e.target.value) }, benchmarkOptions)
            )
          ),
          h(
            Card,
            { title: t('paperFeesTitle'), sub: t('paperTitle') },
            h('div', { className: 'hj-form-row' },
              h(Field, { label: t('buyFeeDiscount') }, numInput(form.paper.buyFeeDiscount, (v) => setSection('paper', { buyFeeDiscount: v }), { min: 0, max: 1, step: 0.05 })),
              h(Field, { label: t('etfMin') }, numInput(form.paper.etfMin, (v) => setSection('paper', { etfMin: v }), { min: 0, step: 1 }))
            ),
            h('div', { className: 'hj-form-row', style: { marginTop: '8px' } },
              h(Field, { label: t('redeemLt7d') }, numInput(toPctInput(form.paper.redeemLt7d), (v) => setSection('paper', { redeemLt7d: fromPctInput(v) }), { min: 0, max: 100, step: 0.1 })),
              h(Field, { label: t('redeemLt1y') }, numInput(toPctInput(form.paper.redeemLt1y), (v) => setSection('paper', { redeemLt1y: fromPctInput(v) }), { min: 0, max: 100, step: 0.1 })),
              h(Field, { label: t('redeemGe1y') }, numInput(toPctInput(form.paper.redeemGe1y), (v) => setSection('paper', { redeemGe1y: fromPctInput(v) }), { min: 0, max: 100, step: 0.1 })),
              h(Field, { label: t('etfRate') }, numInput(toPctInput(form.paper.etfRate), (v) => setSection('paper', { etfRate: fromPctInput(v) }), { min: 0, max: 100, step: 0.001 }))
            )
          ),
          h(
            Card,
            { title: t('planTitle'), sub: t('planSub') },
            h('label', { className: 'hj-check', style: { marginBottom: '10px' } },
              h('input', { type: 'checkbox', checked: Boolean(form.plan.enabled), onChange: (e) => setSection('plan', { enabled: e.target.checked }) }),
              t('planEnabled')
            ),
            h('div', { className: 'hj-form-row' },
              h(Field, { label: t('planFrequency') },
                h('select', { className: 'hj-select', value: form.plan.frequency, onChange: (e) => setSection('plan', { frequency: e.target.value }) },
                  FREQUENCIES.map((f) => h('option', { key: f, value: f }, t('planFreq_' + f)))
                )
              ),
              form.plan.frequency !== 'monthly'
                ? h(Field, { label: t('planWeekday') },
                    h('select', { className: 'hj-select', value: form.plan.weekday, onChange: (e) => setSection('plan', { weekday: e.target.value }) },
                      [1, 2, 3, 4, 5].map((d) => h('option', { key: d, value: d }, t('weekday' + d)))
                    )
                  )
                : h(Field, { label: t('planMonthDay') }, numInput(form.plan.monthDay, (v) => setSection('plan', { monthDay: v }), { min: 1, max: 28, step: 1 })),
              h(Field, { label: t('planAmountYuan') }, numInput(form.plan.amountYuan, (v) => setSection('plan', { amountYuan: v }), { min: 0, step: 100 })),
              h(Field, { label: t('planHoldCount') }, numInput(form.plan.holdCount, (v) => setSection('plan', { holdCount: v }), { min: 1, max: 10, step: 1 }))
            )
          ),
          h(
            Card,
            { title: t('dataTitle'), sub: t('dataSub') },
            h('div', { className: 'hj-form' },
              h(Field, { label: t('dataDir') }, h('div', { className: 'hj-hint-inline', style: { overflowWrap: 'anywhere' } }, form.meta.dataDir || '—')),
              h(Field, { label: t('dataFresh') },
                h('div', { className: 'hj-form' },
                  h('div', null, t('statusFreshMacro') + ': ' + (macroFresh && macroFresh.fetchedAt ? fmtDate(macroFresh.fetchedAt) + (macroFresh.stale ? ' · ' + t('stale') : '') : '—')),
                  h('div', null, t('statusFreshPool') + ': ' + (poolFresh && poolFresh.builtAt ? fmtDate(poolFresh.builtAt) + (poolFresh.tradeDate ? ' · ' + fmtDate(poolFresh.tradeDate) : '') : '—'))
                )
              ),
              h('div', { className: 'hj-actions-row' },
                h('button', { type: 'button', className: 'hj-btn', disabled: refreshBusy, onClick: refreshAll }, refreshBusy ? t('refreshing') : t('refreshAll'))
              )
            )
          ),
          h(
            Card,
            { title: t('webuiTitle'), sub: t('webuiSub') },
            h('div', { className: 'hj-form' },
              h(Field, { label: t('webuiAddr') }, h('div', { className: 'hj-hint-inline', style: { overflowWrap: 'anywhere' } }, webUrl || 'http://127.0.0.1:5391/')),
              h('div', { className: 'hj-actions-row' },
                h('button', { type: 'button', className: 'hj-btn hj-btn--primary', onClick: openWebui }, t('webuiOpen')),
                h('button', {
                  type: 'button',
                  className: 'hj-btn',
                  onClick: async () => {
                    const url = webUrl || 'http://127.0.0.1:5391/'
                    try {
                      await navigator.clipboard.writeText(url)
                      notify('ok', t('webuiCopied'))
                    } catch {
                      notify('warn', url)
                    }
                  },
                }, t('webuiCopy'))
              )
            )
          ),
          h(
            Card,
            { title: t('disclaimerTitle'), className: 'hj-settings-card--wide' },
            h('div', { className: 'hj-banner hj-banner--warn', style: { marginBottom: '8px' } }, DISCLAIMER),
            h('div', { className: 'hj-muted', style: { fontSize: '11px' } }, form.meta.dataDisclaimer || DATA_DISCLAIMER)
          )
        ),
        h(
          'div',
          { className: 'hj-actions-row', style: { marginTop: '14px', justifyContent: 'flex-end' } },
          h('span', { className: 'hj-hint-inline', style: { marginRight: 'auto' } }, t('settingsResetHint')),
          h('button', { type: 'button', className: 'hj-btn hj-btn--primary', disabled: saving, onClick: save }, saving ? t('saving') : t('settingsSave')),
          h('button', { type: 'button', className: 'hj-btn', onClick: resetForm }, t('settingsReset'))
        ),
        items.length ? h(ToastStack, { items, dismiss, t }) : null
      )

      return h('div', { className: 'hj-app', style: { padding: '4px 0 8px', background: 'transparent', minHeight: 0 } }, h('div', { style: { maxWidth: '1180px', margin: '0 auto' } }, content))
    }

    // ------------------------------------------------------------------ 主面板
    function SidebarIcon({ size, onClick }) {
      const s = typeof size === 'number' && size > 0 ? size : 16
      return h(
        'span',
        { className: 'hj-sidebar-icon', title: '哈基金', onClick: onClick, role: 'img', 'aria-label': '哈基金' },
        h(
          'svg',
          { width: s, height: s, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', style: { display: 'block' } },
          h('path', { d: 'M2 12.6 L5.3 8.7 L7.9 10.7 L11.1 5.5 L14 7.6', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          h('circle', { cx: '11.1', cy: '5.5', r: 1.5, fill: 'currentColor' }),
          h('path', { d: 'M2 3 h12', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', opacity: 0.45 })
        )
      )
    }

    function Dashboard({ t }) {
      const [tab, setTab] = React.useState('today')
      const [tick, setTick] = React.useState(0)
      const [busy, setBusy] = React.useState(false)
      const { items, notify, dismiss } = useToasts()
      const health = useApi('/health', tick)
      const status = useApi('/status', tick)
      const healthData = health.data || null
      const statusData = status.data || null
      const online = health.status === 'ok'
      const offline = health.status === 'error'

      const doRefresh = async () => {
        if (busy) return
        setBusy(true)
        try {
          const data = await apiRequest('/refresh', { method: 'POST', body: { scope: 'all' } })
          const warnings = (data && data.warnings) || []
          notify(warnings.length ? 'warn' : 'ok', warnings.length ? t('refreshDoneWarn', warnings.length) : t('refreshDone'))
          setTick((v) => v + 1)
        } catch (error) {
          if (error && (error.code === 'busy' || error.status === 409)) notify('warn', t('refreshBusy'))
          else notify('error', requestErrorText(t, error))
        } finally {
          setBusy(false)
        }
      }

      const tabs = [
        { id: 'today', label: t('tabToday') },
        { id: 'pool', label: t('tabPool') },
        { id: 'paper', label: t('tabPaper') },
        { id: 'review', label: t('tabReview') },
      ]

      let content = null
      if (tab === 'today') content = h(TodayTab, { t, tick, notify })
      else if (tab === 'pool') content = h(PoolTab, { t, tick, notify })
      else if (tab === 'paper') content = h(PaperTab, { t, tick, notify })
      else content = h(ReviewTab, { t, tick, notify })

      const statusPills = []
      statusPills.push(h(Pill, { key: 'api', tone: online ? 'ok' : offline ? 'err' : '', dot: true }, online ? t('statusOk') : offline ? t('statusOffline') : t('statusChecking')))
      if (healthData && healthData.modules === false) statusPills.push(h(Pill, { key: 'mod', tone: 'warn' }, t('modulesPending')))
      if (healthData && healthData.scheduler === false) statusPills.push(h(Pill, { key: 'sch', tone: 'warn' }, t('schedulerOff')))
      if (healthData && healthData.version) statusPills.push(h(Pill, { key: 'ver' }, t('versionLabel') + ' ' + healthData.version))
      if (healthData && healthData.today) {
        statusPills.push(h(Pill, { key: 'day' }, String(healthData.today)))
      }

      return h(
        'div',
        { className: 'hj-app hj-app--main' },
        h(
          'div',
          { className: 'hj-wrap' },
          h(
            'div',
            { className: 'hj-header' },
            h(
              'div',
              null,
              h('h1', { className: 'hj-title' }, h('span', { className: 'hj-title-dot' }), t('title')),
              h('div', { className: 'hj-sub' }, t('subtitle'))
            ),
            h(
              'div',
              { className: 'hj-header-right' },
              statusPills,
              h('button', { type: 'button', className: 'hj-btn hj-btn--primary', disabled: busy, onClick: doRefresh }, busy ? t('refreshing') : t('refresh'))
            )
          ),
          offline
            ? h(
                'div',
                { className: 'hj-banner hj-banner--err' },
                h('span', null, t('statusOffline') + ' · ' + requestErrorText(t, health.error)),
                h('button', { type: 'button', className: 'hj-btn hj-btn--small', onClick: () => { health.reload(); status.reload() } }, t('retry'))
              )
            : null,
          h(
            'div',
            { className: 'hj-tabs', role: 'tablist', 'aria-label': t('tabsAria') },
            tabs.map((item) =>
              h(
                'button',
                { key: item.id, type: 'button', role: 'tab', 'aria-selected': tab === item.id ? 'true' : 'false', className: 'hj-tab' + (tab === item.id ? ' hj-tab--active' : ''), onClick: () => setTab(item.id) },
                item.label
              )
            )
          ),
          content,
          statusData && statusData.lastError
            ? h('div', { className: 'hj-banner hj-banner--warn' }, t('warnings') + '：' + String(statusData.lastError))
            : null,
          h(
            'div',
            { className: 'hj-disclaimer' },
            h('div', null, h('strong', null, t('disclaimerTitle') + '：'), DISCLAIMER),
            h('div', { style: { marginTop: '2px' } }, statusData && statusData.dataDisclaimer ? statusData.dataDisclaimer : DATA_DISCLAIMER)
          )
        ),
        items.length ? h(ToastStack, { items, dismiss, t }) : null
      )
    }

    // ------------------------------------------------------------------ 插件入口
    function getSlots(ctx) {
      if (!ctx) return null
      try {
        if (typeof ctx.get === 'function') {
          const slots = ctx.get('slots')
          if (slots) return slots
        }
      } catch {
        // ignore
      }
      return ctx.slots || null
    }

    function registerSlot(ctx, slotName, register) {
      const slots = getSlots(ctx)
      if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return null
      let unregister = null
      let disposeInject = null
      try {
        disposeInject = slots.inject(slotName, () => {
          try {
            unregister = register(slots)
          } catch (error) {
            if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-hajijin] register slot failed:', slotName, error)
          }
        })
      } catch (error) {
        if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-hajijin] inject slot failed:', slotName, error)
        return null
      }
      return () => {
        try {
          if (typeof unregister === 'function') unregister()
        } catch {
          // ignore
        }
        try {
          if (typeof disposeInject === 'function') disposeInject()
        } catch {
          // ignore
        }
      }
    }

    function installStyle(ctx) {
      const doc = typeof document !== 'undefined' ? document : null
      if (!doc || !doc.head) return
      const style = doc.createElement('style')
      style.setAttribute('data-plugin-css', 'dsh-hajijin')
      style.textContent = CSS
      doc.head.appendChild(style)
      if (ctx && typeof ctx.effect === 'function') {
        ctx.effect(() => () => style.remove(), 'dsh-hajijin: 样式清理')
      }
    }

    function apply(ctx) {
      const t = makeT(ctx)
      installStyle(ctx)

      if (ctx && ctx.locale && typeof ctx.locale.register === 'function') {
        try {
          ctx.effect(() => ctx.locale.register(NS, TEXT), 'dsh-hajijin: 文案注册')
        } catch {
          try {
            ctx.locale.register(NS, TEXT)
          } catch {
            // ignore
          }
        }
      }

      let layout = null
      if (ctx && typeof ctx.inject === 'function') {
        try {
          ctx.inject(['layout'], (scoped) => {
            layout = (scoped && scoped.layout) || (typeof scoped.get === 'function' ? scoped.get('layout') : null)
            if (typeof scoped.effect === 'function') scoped.effect(() => () => { layout = null }, 'dsh-hajijin: layout 释放')
          })
        } catch {
          layout = null
        }
      }

      const beforeUnmount = () => {
        try {
          if (layout && typeof layout.selectPanel === 'function' && layout.panelInfo && typeof layout.panelInfo.getSnapshot === 'function') {
            if (layout.panelInfo.getSnapshot().activePanelId === PANEL_ID) layout.selectPanel(null)
          }
        } catch {
          // ignore
        }
      }

      const disposers = []
      const mainDisposer = registerSlot(ctx, 'main', (slots) =>
        slots.register({ name: 'main', key: PANEL_ID, locale: NS }, () => h(LocaleContext.Provider, { value: t }, h(Dashboard, { t })))
      )
      if (mainDisposer) disposers.push(mainDisposer)

      const sidebarDisposer = registerSlot(ctx, 'sidebar.panellist', (slots) =>
        slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 12, label: () => t('title'), locale: NS },
          (owner) =>
            h(SidebarIcon, {
              size: owner && owner.size,
              onClick: () => {
                try {
                  if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(PANEL_ID)
                } catch {
                  // ignore
                }
              },
            })
        )
      )
      if (sidebarDisposer) disposers.push(sidebarDisposer)

      const settingsDisposer = registerSlot(ctx, 'settings.section', (slots) =>
        slots.register({ name: 'settings.section', id: PANEL_ID, order: 40, label: () => t('title'), locale: NS }, () => h(LocaleContext.Provider, { value: t }, h(SettingsPanel, { t })))
      )
      if (settingsDisposer) disposers.push(settingsDisposer)

      if (ctx && typeof ctx.effect === 'function') {
        ctx.effect(
          () => () => {
            beforeUnmount()
            for (let i = disposers.length - 1; i >= 0; i -= 1) {
              try {
                disposers[i]()
              } catch {
                // ignore
              }
            }
            disposers.length = 0
          },
          'dsh-hajijin: 页面清理'
        )
      }
    }

    return { inject: ['slots', 'locale'], apply }
  },
})
