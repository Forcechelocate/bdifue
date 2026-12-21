// 哈基金 · Agent 工具定义
// 契约：docs/contracts.md §14。工具只读/写本地模拟盘与配置，不接触真实账户、不下单。
// 本文件不依赖 @deepseek-ai/dsh-tools：直接产出宿主 ToolDefinition 形状
// （{name, description, parameters(JSON Schema), output:{schema,render}, execute}）。

import { DISCLAIMER, VERSION } from './constants.mjs';

const textOutput = {
  schema: { type: 'object', additionalProperties: true },
  render(_args, value) {
    const text = value && typeof value.text === 'string' ? value.text : JSON.stringify(value, null, 2);
    return [{ type: 'text', text }];
  },
};

function fmtPct(x, digits = 2) {
  const n = Number(x);
  if (!Number.isFinite(n)) return '—';
  return `${(n * 100).toFixed(digits)}%`;
}

function fmtMoney(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return '—';
  return `¥${n.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`;
}

function fmtScore(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n.toFixed(1) : '—';
}

function footer() {
  return `\n---\n${DISCLAIMER}\n数据来自第三方公开接口，可能有延迟或错误；不构成投资建议。`;
}

function okText(text, extra = {}) {
  return { ok: true, text: `${text}${footer()}`, ...extra };
}

function errText(err) {
  const message = err && err.message ? err.message : String(err);
  return { ok: false, text: `❌ ${message}${footer()}`, error: message };
}

function adviceLine(advice, index) {
  const rows = [];
  rows.push(
    `${index + 1}. ${advice.code} ${advice.name || ''}｜评分 ${fmtScore(advice.score?.total ?? advice.score)}｜建议：${actionLabel(advice.action)}｜参考仓位 ${fmtScore(advice.plan?.positionCapPct ?? advice.positionCapPct)}%`
  );
  if (advice.stopLoss) rows.push(`   止损参考：${advice.stopLoss.note || `${fmtPct(advice.stopLoss.value)} 回撤`}`);
  if (advice.summary) rows.push(`   ${advice.summary}`);
  if (Array.isArray(advice.steps) && advice.steps.length) {
    rows.push(`   操作步骤：`);
    for (const step of advice.steps.slice(0, 6)) rows.push(`   - ${step}`);
  }
  if (Array.isArray(advice.risks) && advice.risks.length) rows.push(`   风险：${advice.risks.slice(0, 3).join('；')}`);
  return rows.join('\n');
}

const ACTION_LABELS = {
  buy: '分批买入',
  hold: '继续持有',
  observe: '观察等待',
  reduce: '减仓',
  avoid: '回避',
};

function actionLabel(action) {
  return ACTION_LABELS[action] || action || '—';
}

/**
 * @param {{ service: ReturnType<import('./service.mjs').createService> }} deps
 * @returns {Array<object>} ToolDefinition 列表（宿主 ctx.tools.register 可直注册）
 */
export function createToolDefinitions({ service }) {
  function wrap(fn) {
    return async (args = {}, exec) => {
      try {
        return await fn(args || {}, exec || {});
      } catch (err) {
        return errText(err);
      }
    };
  }

  const tools = [];

  // ------------------------------------------------------------------ status
  tools.push({
    name: 'hajijin_status',
    description:
      '哈基金状态总览：版本、数据目录、风险偏好、基金池/宏观数据新鲜度、模拟盘账户、定时任务下次运行时间。只读。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textOutput,
    execute: wrap(async () => {
      const status = await service.getStatus();
      const lines = [];
      lines.push(`## 哈基金 v${status.version}（${status.today}）`);
      lines.push(`- 风险偏好：${status.configSummary?.riskTier || '—'}｜期限：${status.configSummary?.horizon || '—'}`);
      lines.push(
        `- 基金池：${status.pool?.counts?.shortList ?? 0} 只短名单 / ${status.pool?.counts?.topList ?? 0} 只推荐（构建于 ${status.pool?.builtAt || '尚未构建'}）`
      );
      const macroFresh = status.dataFreshness?.macro || {};
      lines.push(`- 宏观数据：${macroFresh.fetchedAt ? new Date(macroFresh.fetchedAt).toLocaleString('zh-CN') : '尚未抓取'}${macroFresh.stale ? '（缓存已过期）' : ''}`);
      const accounts = status.paper?.accounts || [];
      lines.push(`- 模拟盘账户：${accounts.length ? accounts.map((a) => `${a.name}(${a.kind === 'mirror' ? '实盘镜像' : '策略模拟'})`).join('、') : '尚未创建'}`);
      const jobs = status.schedule?.jobs || [];
      lines.push(
        `- 定时任务：${jobs.length ? jobs.map((j) => `${j.label || j.id} 下次 ${j.nextRun?.date || '—'} ${j.nextRun?.time || ''}`).join('；') : '未启动'}`
      );
      if (status.lastError) lines.push(`- 最近错误：${status.lastError}`);
      lines.push(`- 数据目录：${status.dataDir || ''}`);
      return okText(lines.join('\n'), { status });
    }),
  });

  // ------------------------------------------------------------------ refresh
  tools.push({
    name: 'hajijin_refresh',
    description:
      '刷新哈基金数据。scope=all（宏观+基金池+净值）/macro/pool/nav。会联网抓取第三方公开数据，耗时可能数十秒到数分钟；基金池重建只在 scope=pool 或 all 时发生。',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'macro', 'pool', 'nav'], description: '刷新范围，默认 all' },
        codes: { type: 'array', items: { type: 'string' }, description: 'scope=nav 时指定基金代码；缺省取推荐池与短名单' },
      },
      additionalProperties: false,
    },
    output: textOutput,
    execute: wrap(async (args) => {
      const scope = args.scope || 'all';
      const result = await service.refresh(scope, args.codes);
      const lines = [`## 刷新完成（${scope}）`, `- 耗时：${(result.ms / 1000).toFixed(1)}s`];
      if (result.poolBuiltAt) lines.push(`- 基金池重建于：${result.poolBuiltAt}`);
      if (result.warnings?.length) lines.push(`- 警告：\n${result.warnings.map((w) => `  - ${w}`).join('\n')}`);
      return okText(lines.join('\n'), { result });
    }),
  });

  // ------------------------------------------------------------------ recommend
  tools.push({
    name: 'hajijin_recommend',
    description:
      '按用户风险偏好返回今日基金推荐榜（评分、建议动作、参考仓位、支付宝操作步骤、风险提示）。refresh=true 会先重建基金池（联网，慢）。',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'number', description: '返回条数，默认用配置（10）' },
        refresh: { type: 'boolean', description: '是否先刷新基金池' },
        category: { type: 'string', enum: ['equity', 'index', 'bond', 'etf'], description: '只看某一类' },
      },
      additionalProperties: false,
    },
    output: textOutput,
    execute: wrap(async (args) => {
      const data = await service.getRecommend({ refresh: Boolean(args.refresh), count: Number(args.count) || 0 });
      if (!data.rows?.length) {
        return okText('还没有推荐数据。先运行 hajijin_refresh（scope=all）或 hajijin_refresh（scope=pool）重建基金池。');
      }
      let rows = data.rows;
      if (args.category) rows = rows.filter((r) => r.category === args.category);
      const macro = data.macro || {};
      const lines = [`## 今日推荐（${data.tradeDate || ''} 数据）`];
      if (macro.state) lines.push(`宏观状态：${macro.state}${macro.signals?.length ? `（${macro.signals.slice(0, 3).join('；')}）` : ''}`);
      lines.push('');
      rows.forEach((advice, i) => lines.push(adviceLine(advice, i)));
      lines.push('');
      lines.push('以上为程序化参考，请结合自身情况分批操作，不要一次性满仓。');
      return okText(lines.join('\n'), { data });
    }),
  });

  // ------------------------------------------------------------------ fund
  tools.push({
    name: 'hajijin_fund',
    description: '查单只基金的详情：基本信息、近 250 日净值、技术指标、评分（若在池中）与操作建议。只读。',
    parameters: {
      type: 'object',
      properties: { code: { type: 'string', description: '6 位基金代码，如 161005' } },
      required: ['code'],
      additionalProperties: false,
    },
    output: textOutput,
    execute: wrap(async (args) => {
      if (!args.code) throw new Error('缺少 code');
      const data = await service.getFund(String(args.code));
      const meta = data.meta || {};
      const ind = data.indicators || {};
      const lines = [`## ${meta.code} ${meta.name || ''}`];
      lines.push(`- 类型：${meta.type || '—'}｜风险等级：${meta.riskLevel ?? '—'}｜规模：${meta.scaleYi ? `${meta.scaleYi} 亿` : '—'}`);
      if (ind.returns) {
        lines.push(`- 中期动量：近20日 ${fmtPct(ind.returns.r20)}｜近40日 ${fmtPct(ind.returns.r40)}｜近60日 ${fmtPct(ind.returns.r60)}`);
      }
      if (ind.drawdown) lines.push(`- 回撤：当前 ${fmtPct(ind.drawdown.max60)}（60日）`);
      if (ind.risk) lines.push(`- 风险：年化波动 ${fmtPct(ind.risk.vol)}｜夏普 ${ind.risk.sharpe ?? '—'}`);
      if (data.score) {
        lines.push(`- 综合评分：${fmtScore(data.score.total)}`);
        const parts = data.score.parts || {};
        lines.push(`  分项：${Object.entries(parts).map(([k, v]) => `${k}=${fmtScore(v)}`).join(' ')}`);
      }
      if (data.advice) lines.push('', adviceLine(data.advice, 0));
      if (data.warnings?.length) lines.push('', `提示：${data.warnings.join('；')}`);
      return okText(lines.join('\n'), { data });
    }),
  });

  // ------------------------------------------------------------------ pool
  tools.push({
    name: 'hajijin_pool',
    description: '查看基金池（默认短名单，按评分排序）：代码、名称、类别、评分、中期动量、回撤、规模。只读。',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['equity', 'index', 'bond', 'etf', 'all'], description: '类别过滤' },
        q: { type: 'string', description: '代码/名称/拼音关键词' },
        limit: { type: 'number', description: '返回条数，默认 20' },
      },
      additionalProperties: false,
    },
    output: textOutput,
    execute: wrap(async (args) => {
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
      const data = await service.getPool({ category: args.category, q: args.q, page: 1, pageSize: limit });
      if (data.needsRefresh) return okText('基金池还没构建。先运行 hajijin_refresh（scope=pool）。');
      const lines = [`## 基金池（${data.tradeDate || ''}）`, `共 ${data.total} 只${args.category && args.category !== 'all' ? `，类别 ${args.category}` : ''}（显示前 ${data.rows.length} 只）`, ''];
      for (const row of data.rows) {
        const ind = row.indicators || {};
        lines.push(
          `- ${row.code} ${row.name}｜${row.category || '—'}｜评分 ${fmtScore(row.score?.total)}｜60日动量 ${fmtPct(ind.returns?.r60)}｜60日回撤 ${fmtPct(ind.drawdown?.max60)}｜规模 ${row.scaleYi ? `${row.scaleYi}亿` : '—'}`
        );
      }
      return okText(lines.join('\n'), { data });
    }),
  });

  // ------------------------------------------------------------------ plan
  tools.push({
    name: 'hajijin_plan',
    description:
      '查看或生成定投计划：频率、每期金额、持有标的与金额分配、未来几期交易日、支付宝设置步骤。regenerate=true 会按当前推荐池重新生成并保存。',
    parameters: {
      type: 'object',
      properties: {
        regenerate: { type: 'boolean', description: '是否重新生成计划' },
        amountYuan: { type: 'number', description: '每期总金额（元）' },
        frequency: { type: 'string', enum: ['weekly', 'biweekly', 'monthly'], description: '频率' },
        holdCount: { type: 'number', description: '持有标的数量（1~10）' },
      },
      additionalProperties: false,
    },
    output: textOutput,
    execute: wrap(async (args) => {
      const data = args.regenerate ? await service.generatePlan(args) : await service.getPlan();
      const plan = data.plan || null;
      const lines = ['## 定投计划'];
      if (!plan) {
        lines.push('还没有生成定投计划。运行 hajijin_plan（regenerate=true）生成一份。');
        if (data.config) lines.push(`配置：${JSON.stringify(data.config)}`);
        return okText(lines.join('\n'), { data });
      }
      lines.push(`- 频率：${plan.frequency || data.config?.frequency || '—'}｜每期金额：${fmtMoney(plan.amountYuan ?? data.config?.amountYuan)}`);
      if (plan.nextDates?.length) lines.push(`- 接下来的交易日：${plan.nextDates.slice(0, 8).join('、')}`);
      if (Array.isArray(plan.allocations)) {
        lines.push('- 金额分配：');
        for (const item of plan.allocations) {
          lines.push(`  - ${item.code} ${item.name || ''}｜${fmtMoney(item.amountYuan)}（${item.weightPct ? `${item.weightPct.toFixed(1)}%` : ''}）${item.reason ? `：${item.reason}` : ''}`);
        }
      }
      if (Array.isArray(plan.steps) && plan.steps.length) {
        lines.push('- 操作步骤：');
        for (const step of plan.steps.slice(0, 8)) lines.push(`  - ${step}`);
      }
      if (plan.note) lines.push(`- 说明：${plan.note}`);
      return okText(lines.join('\n'), { data });
    }),
  });

  // ------------------------------------------------------------------ watchlist
  tools.push({
    name: 'hajijin_watchlist',
    description:
      '自选跟踪：查看自选基金（现净值、加入至今收益率、近 20/60 日表现），或加入/移出自选。自选随每天收盘作业刷新净值。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove'], description: 'list 查看 / add 加入 / remove 移出（默认 list）' },
        code: { type: 'string', description: '6 位基金代码（add/remove 必填）' },
        name: { type: 'string', description: 'add 时可指定名称，留空自动取' },
        refresh: { type: 'boolean', description: 'list 时强制刷新净值（默认用缓存）' },
      },
      additionalProperties: false,
    },
    output: textOutput,
    execute: wrap(async (args) => {
      const action = args.action || 'list';
      if (action === 'add' || action === 'remove') {
        if (!/^\d{6}$/.test(String(args.code || ''))) throw new Error('请提供 6 位基金代码');
        const data =
          action === 'add'
            ? await service.addWatchlist({ code: args.code, name: args.name })
            : await service.removeWatchlist(args.code);
        const lines = [action === 'add' ? (data.added ? `已加入自选：${args.code}` : `${args.code} 已在自选里`) : `已移出自选：${args.code}`];
        return okText(lines.join('\n'), { data });
      }
      const data = await service.listWatchlist({ refresh: Boolean(args.refresh) });
      const rows = data.rows || [];
      const lines = ['## 自选跟踪', `共 ${rows.length} 只｜数据日 ${data.asOf || '—'}`];
      if (!rows.length) {
        lines.push('自选还是空的。用 hajijin_watchlist(action=add, code=xxxxxx) 加入。');
        return okText(lines.join('\n'), { data });
      }
      for (const r of rows) {
        const bits = [`${r.code} ${r.name || ''}`.trim()];
        bits.push(`现净值 ${r.navAdj == null ? '—' : Number(r.navAdj).toFixed(4)}`);
        bits.push(`加入至今 ${fmtPct(r.sinceAdd)}`);
        bits.push(`20日 ${fmtPct(r.r20)}`);
        bits.push(`60日 ${fmtPct(r.r60)}`);
        if (r.navDate) bits.push(`净值日 ${r.navDate}`);
        if (r.error) bits.push(`取数失败：${r.error}`);
        lines.push('- ' + bits.join('｜'));
      }
      return okText(lines.join('\n'), { data });
    }),
  });

  // ------------------------------------------------------------------ paper
  tools.push({
    name: 'hajijin_paper',
    description:
      '模拟盘记账（纯本地模拟，不接触真实账户）。action=status 总览 / accounts 账户 / portfolio 持仓 / transactions 流水 / createAccount 建账户 / buy 买入 / sell 卖出 / dividend 分红 / cashIn 入金 / cashOut 出金 / delete 删除待确认流水。买入卖出会自动按 T 日 15:00 规则等待净值确认。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'status/accounts/portfolio/transactions/createAccount/buy/sell/dividend/cashIn/cashOut/delete' },
        accountId: { type: 'string', description: '账户 id（不填用第一个账户）' },
        kind: { type: 'string', enum: ['mirror', 'virtual'], description: 'createAccount 用' },
        name: { type: 'string', description: '账户名/基金名' },
        initialCash: { type: 'number', description: 'createAccount 初始资金' },
        code: { type: 'string', description: '6 位基金代码' },
        type: { type: 'string', description: '流水类型（一般由 action 推断，可显式指定）' },
        amount: { type: 'number', description: '买入/入金金额（元）' },
        nav: { type: 'number', description: '净值（不填则等晚上净值确认）' },
        shares: { type: 'number', description: '卖出份额' },
        confidence: { type: 'number', description: '投资信心 1~5 星' },
        note: { type: 'string', description: '备注' },
        date: { type: 'string', description: '交易日期 YYYY-MM-DD（默认今天）' },
        id: { type: 'string', description: 'delete 用：流水 id' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: textOutput,
    execute: wrap(async (args) => {
      const action = String(args.action || 'status');
      const lines = [];
      if (action === 'status' || action === 'accounts') {
        const { accounts } = await service.paperListAccounts();
        lines.push(`## 模拟盘账户（${accounts.length}）`);
        for (const acc of accounts) {
          let extra = '';
          try {
            const pf = await service.paperPortfolio({ accountId: acc.id });
            extra = `｜总资产 ${fmtMoney(pf.total)}｜现金 ${fmtMoney(pf.cash)}｜持仓市值 ${fmtMoney(pf.marketValue)}｜待确认 ${pf.pending?.length || 0} 笔`;
          } catch {
            extra = '';
          }
          lines.push(`- ${acc.name}（${acc.type || acc.kind}，id=${acc.id}）${extra}`);
        }
        if (!accounts.length) lines.push('还没有账户。用 action=createAccount 建一个（virtual 默认 ¥100,000）。');
        return okText(lines.join('\n'), { accounts });
      }
      if (action === 'portfolio') {
        const pf = await service.paperPortfolio({ accountId: args.accountId });
        lines.push(`## ${pf.account?.name || '账户'} 持仓`);
        lines.push(`- 总资产：${fmtMoney(pf.total)}｜现金：${fmtMoney(pf.cash)}｜持仓市值：${fmtMoney(pf.marketValue)}`);
        if (pf.positions?.length) {
          for (const p of pf.positions) {
            lines.push(`- ${p.code} ${p.name || ''}｜份额 ${p.shares}｜成本 ${fmtMoney(p.costAmount)}｜市值 ${fmtMoney(p.marketValue)}｜盈亏 ${fmtMoney(p.pnl)}（${fmtPct(p.pnlPct)}）`);
          }
        } else lines.push('（暂无持仓）');
        if (pf.pending?.length) lines.push(`待确认流水：${pf.pending.length} 笔（晚上净值公布后自动确认）`);
        return okText(lines.join('\n'), { portfolio: pf });
      }
      if (action === 'transactions') {
        const data = await service.paperListTransactions({ accountId: args.accountId });
        lines.push(`## 流水（${data.account?.name || ''}）`);
        for (const t of data.rows?.slice(0, 50) || []) {
          lines.push(`- ${t.tradeDate || t.ts} ${t.type} ${t.code || ''} ${t.name || ''}｜${fmtMoney(t.amount)}｜${t.status}${t.nav ? `｜净值 ${t.nav}` : ''}`);
        }
        if (!data.rows?.length) lines.push('（暂无流水）');
        return okText(lines.join('\n'), { data });
      }
      if (action === 'createAccount') {
        const acc = await service.paperCreateAccount(args);
        return okText(`已创建账户：${acc.name}（${acc.kind}，id=${acc.id}，初始资金 ${fmtMoney(acc.initialCash)}）`, { account: acc });
      }
      if (action === 'delete') {
        if (!args.id) throw new Error('缺少 id');
        await service.paperDeleteTransaction(String(args.id));
        return okText(`已删除待确认流水 ${args.id}`);
      }
      const typeMap = {
        buy: 'buy',
        sell: 'sell',
        dividend: 'dividend',
        cashIn: 'cashIn',
        cashOut: 'cashOut',
      };
      const type = typeMap[action] || (args.type && ['buy', 'sell', 'dividend', 'cashIn', 'cashOut'].includes(args.type) ? args.type : null);
      if (!type) throw new Error(`不支持的 action：${action}`);
      const input = {
        accountId: args.accountId,
        type,
        code: args.code,
        name: args.name,
        amount: args.amount,
        nav: args.nav,
        shares: args.shares,
        confidence: args.confidence,
        note: args.note,
        tradeDate: args.date,
      };
      const tx = await service.paperAddTransaction(input);
      const pending = tx.status === 'pending' ? '（等待净值确认：15:00 前按今日净值，之后按下一交易日）' : '';
      return okText(`已记录 ${type}：${tx.code || ''} ${tx.name || ''} ${fmtMoney(tx.amount)}，状态 ${tx.status}${pending}`, { transaction: tx });
    }),
  });

  // ------------------------------------------------------------------ review
  tools.push({
    name: 'hajijin_review',
    description:
      '生成或读取复盘报告（daily/weekly/monthly）。不传 date 则立即生成今天的复盘；传 date 则读取已有报告（找不到会报错，可加 generate=true 强制生成）。',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['daily', 'weekly', 'monthly'], description: '复盘类型，默认 daily' },
        date: { type: 'string', description: '日期 YYYY-MM-DD' },
        generate: { type: 'boolean', description: '读取失败时是否生成' },
      },
      additionalProperties: false,
    },
    output: textOutput,
    execute: wrap(async (args) => {
      const type = args.type || 'daily';
      if (args.date) {
        try {
          const got = await service.getReport(type, args.date);
          return okText(got.markdown || JSON.stringify(got.json, null, 2), { report: got.json });
        } catch (err) {
          if (!args.generate) throw err;
        }
      }
      const review = await service.generateReport({ type, date: args.date });
      const md = review?.markdown || JSON.stringify(review, null, 2);
      return okText(md, { review });
    }),
  });

  // ------------------------------------------------------------------ config
  tools.push({
    name: 'hajijin_config',
    description:
      '查看/修改哈基金配置。action=get 返回完整配置；set 用 patch 深合并（可改 risk.tier、pool.categories、horizon、weights、selection.mode/antiChase/dedupe/allocation、schedule、plan 等）；reset 恢复默认。写操作会落盘到数据目录 config.json。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set', 'reset'], description: '默认 get' },
        patch: { type: 'object', description: 'set 用：要修改的字段（深合并）', additionalProperties: true },
      },
      additionalProperties: false,
    },
    output: textOutput,
    execute: wrap(async (args) => {
      const action = args.action || 'get';
      if (action === 'get') {
        const cfg = await service.getConfig();
        return okText(`## 当前配置\n\`\`\`json\n${JSON.stringify(cfg, null, 2)}\n\`\`\``, { config: cfg });
      }
      if (action === 'reset') {
        const cfg = await service.resetConfig();
        return okText(`已恢复默认配置（风险档位 ${cfg.risk?.tier}）。`, { config: cfg });
      }
      if (!args.patch || typeof args.patch !== 'object') throw new Error('set 需要 patch 对象');
      const cfg = await service.patchConfig(args.patch);
      return okText(`配置已更新。风险档位 ${cfg.risk?.tier}，类别 ${JSON.stringify(cfg.pool?.categories)}。`, { config: cfg });
    }),
  });

  return tools;
}
