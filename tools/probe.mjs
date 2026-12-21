#!/usr/bin/env node
/**
 * dsh-hajijin 数据源连通性探针
 *
 * 用法：
 *   node dsh-hajijin/tools/probe.mjs
 *
 * 约束：
 *   - 纯 Node >= 18（global fetch），零第三方依赖
 *   - 逐项打印 [OK]/[FAIL] + 名称 + HTTP 状态 + 耗时(ms) + 样例/错误
 *   - 同一主机请求间隔 >= 300ms，串行；失败重试最多 1 次
 *   - 核心 6 类（净值 / 排行 / 基本信息 / ETF / 宏观 CPI / 交易日历）任一失败 -> exit 1
 *
 * 数据源细节见 docs/data-sources.md。
 */

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const MIN_GAP_MS = 300;
const TIMEOUT_MS = 15000;
const RETRIES = 1;

// ---------------------------------------------------------------- http 基础

const lastByHost = new Map();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pace(host) {
  const last = lastByHost.get(host) ?? 0;
  const wait = last + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastByHost.set(host, Date.now());
}

let lastStatus = 0; // 供失败时打印 HTTP 状态

async function http(url, { referer, timeoutMs = TIMEOUT_MS } = {}) {
  const host = new URL(url).host;
  const headers = { 'User-Agent': UA, Accept: '*/*' };
  if (referer) headers.Referer = referer;

  let lastErr;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    await pace(host);
    try {
      const res = await fetch(url, {
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await res.text();
      lastStatus = res.status;
      return { status: res.status, body, url };
    } catch (err) {
      lastErr = err;
      if (attempt < RETRIES) await sleep(600);
    }
  }
  lastStatus = 0;
  throw new Error(`请求失败: ${errText(lastErr)}`);
}

function errText(err) {
  if (!err) return 'unknown';
  const code = err.cause?.code || err.code;
  const name = err.name || 'Error';
  const msg = err.message || String(err);
  return code ? `${name} ${code} (${msg})` : `${name}: ${msg}`;
}

function need(cond, message) {
  if (!cond) throw new Error(message);
}

function parseJson(body, label = '响应') {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${label}不是 JSON: ${String(body).slice(0, 100).replace(/\s+/g, ' ')}`);
  }
}

/** 从 JS 文本中提取 `var NAME = [...]` / `NAME=[...]` 的数组（括号配平，支持嵌套）。 */
function extractJsArray(text, name) {
  const re = new RegExp(`(?:var\\s+)?${name}\\s*=\\s*(\\[)`);
  const m = re.exec(text);
  need(m, `未找到变量 ${name}`);
  const start = m.index + m[0].length - 1;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      depth--;
      if (depth === 0) return JSON.parse(text.slice(start, i + 1));
    }
  }
  throw new Error(`变量 ${name} 括号未配平`);
}

// 净值时间戳是「北京时间当天 0 点」的 ms epoch（UTC 上一天 16:00），按 UTC 格式化会差一天
const fmtDay = (ms) => new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;

// ---------------------------------------------------------------- rankhandler 解析

/** 解析 rankhandler 的 JS 响应（键无引号，不能整体 JSON.parse）。 */
function parseRank(body) {
  const errCode = Number((/ErrCode\s*:\s*(-?\d+)/.exec(body) || [])[1] ?? NaN);
  const dataMatch = /datas\s*:\s*\[([\s\S]*?)\]\s*,\s*allRecords\s*:/.exec(body);
  if (!dataMatch) {
    const dataStr = (/Data\s*:\s*"([^"]*)"/.exec(body) || [])[1] || '';
    if (Number.isFinite(errCode)) {
      throw new Error(`rankData ErrCode=${errCode}${dataStr ? ` "${dataStr}"` : ''}（多半是缺 Referer）`);
    }
    throw new Error(`无法解析 rankData: ${body.slice(0, 120)}`);
  }
  const datas = JSON.parse(`[${dataMatch[1]}]`);
  const num = (key) => {
    const m = new RegExp(`${key}\\s*:\\s*(\\d+)`).exec(body);
    return m ? Number(m[1]) : NaN;
  };
  return {
    datas,
    allRecords: num('allRecords'),
    allPages: num('allPages'),
    pageIndex: num('pageIndex'),
  };
}

// ---------------------------------------------------------------- 探针注册

const probes = [];

/**
 * @param {string} name 展示名
 * @param {string} group 分类（净值/排行/基本信息/ETF/宏观/日历/扩展）
 * @param {boolean} core 是否属于核心 6 类
 * @param {() => Promise<string>} fn 返回样例描述；抛错即 FAIL
 */
function probe(name, group, core, fn) {
  probes.push({ name, group, core, fn });
}

const RANK_REFERER = 'https://fund.eastmoney.com/';

// 1) 基金净值 —— 核心
probe('基金净值 pingzhongdata', '净值', true, async () => {
  const code = '110011';
  const r = await http(`https://fund.eastmoney.com/pingzhongdata/${code}.js?v=${Date.now()}`, {
    referer: 'https://fund.eastmoney.com/',
  });
  need(r.status === 200, `HTTP ${r.status}`);
  need(r.body.includes('Data_netWorthTrend'), '响应中找不到 Data_netWorthTrend（疑似返回 HTML）');
  const trend = extractJsArray(r.body, 'Data_netWorthTrend');
  const acc = extractJsArray(r.body, 'Data_ACWorthTrend');
  need(Array.isArray(trend) && trend.length > 100, `净值点数异常: ${trend?.length}`);
  need(Array.isArray(acc) && acc.length === trend.length, 'Data_ACWorthTrend 长度与净值序列不一致');
  const last = trend[trend.length - 1];
  const lastAcc = acc[acc.length - 1];
  return `points=${trend.length} last=${fmtDay(last.x)} nav=${last.y} equityReturn=${last.equityReturn} accNav=${lastAcc[1]}`;
});

// 2) 净值备用 f10（当日净值，非核心）
probe('净值备用 f10 lsjz', '扩展', false, async () => {
  const r = await http(
    'https://api.fund.eastmoney.com/f10/lsjz?fundCode=110011&pageIndex=1&pageSize=20',
    { referer: 'https://fundf10.eastmoney.com/' },
  );
  need(r.status === 200, `HTTP ${r.status}`);
  const j = parseJson(r.body);
  const list = j.Data?.LSJZList;
  need(Array.isArray(list) && list.length > 0, 'Data.LSJZList 为空');
  const row = list[0];
  return `rows=${list.length} total=${j.TotalCount} last=${row.FSRQ} nav=${row.DWJZ} accNav=${row.LJJZ} growth=${row.JZZZL}% SGZT=${row.SGZT}`;
});

// 3) 全市场排行 —— 核心
probe('排行 rankhandler ft=all', '排行', true, async () => {
  const url =
    'https://fund.eastmoney.com/data/rankhandler.aspx?op=ph&dt=kf&ft=all&rs=&gs=0' +
    `&sc=1nzf&st=desc&sd=&ed=&qdii=&tabSubtype=,,,,,&pi=1&pn=3&dx=1&v=${Date.now()}`;
  const r = await http(url, { referer: RANK_REFERER });
  need(r.status === 200, `HTTP ${r.status}`);
  const d = parseRank(r.body);
  need(d.datas.length > 0, `datas 为空（allRecords=${d.allRecords}）`);
  need(d.allRecords > 1000, `allRecords 异常: ${d.allRecords}`);
  const row = d.datas[0].split(',');
  return `total=${d.allRecords} allPages=${d.allPages} rows=${d.datas.length} first=${row[0]} ${row[1]} nav=${row[4]} 近1年=${row[11]}%`;
});

// 4) 排行分类过滤（扩展）
probe('排行分类 ft=gp', '扩展', false, async () => {
  const url =
    'https://fund.eastmoney.com/data/rankhandler.aspx?op=ph&dt=kf&ft=gp&rs=&gs=0' +
    `&sc=1nzf&st=desc&sd=&ed=&qdii=&tabSubtype=,,,,,&pi=1&pn=1&dx=1&v=${Date.now()}`;
  const r = await http(url, { referer: RANK_REFERER });
  need(r.status === 200, `HTTP ${r.status}`);
  const d = parseRank(r.body);
  need(d.allRecords > 100, `ft=gp allRecords 异常: ${d.allRecords}`);
  return `ft=gp total=${d.allRecords}`;
});

// 5) 排行缺 Referer 的守卫（扩展，负向用例）
probe('排行缺 Referer 守卫', '扩展', false, async () => {
  const url =
    'https://fund.eastmoney.com/data/rankhandler.aspx?op=ph&dt=kf&ft=all&rs=&gs=0' +
    `&sc=1nzf&st=desc&sd=&ed=&qdii=&tabSubtype=,,,,,&pi=1&pn=1&dx=1&v=${Date.now()}`;
  const r = await http(url, {}); // 故意不带 Referer
  need(r.status === 200, `HTTP ${r.status}`);
  const m = /ErrCode\s*:\s*(-?\d+)/.exec(r.body);
  need(m, '响应中没有 ErrCode');
  need(Number(m[1]) === -999, `期望 ErrCode=-999，实际 ${m[1]}`);
  return 'HTTP 200 + ErrCode=-999（符合预期：无 Referer 被拒）';
});

// 6) 基金基本信息 —— 核心
probe('基本信息 fundmobapi', '基本信息', true, async () => {
  const r = await http(
    'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNNBasicInformation' +
      '?FCODE=110011&deviceid=Wap&plat=Wap&product=EFund&version=2.0.0',
  );
  need(r.status === 200, `HTTP ${r.status}`);
  const j = parseJson(r.body);
  need(j.ErrCode === 0, `ErrCode=${j.ErrCode}`);
  const d = j.Datas;
  need(d && typeof d === 'object', 'Datas 为 null（代码不存在？）');
  const scaleYi = (Number(d.ENDNAV) / 1e8).toFixed(2);
  return `name=${d.SHORTNAME} type=${d.FTYPE} risk=${d.RISKLEVEL} scale=${scaleYi}亿 FSRQ=${d.FSRQ} SGZT=${d.SGZT}`;
});

// 7) 阶段涨幅（扩展）
probe('阶段涨幅 PeriodIncrease', '扩展', false, async () => {
  const r = await http(
    'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNPeriodIncrease' +
      '?FCODE=110011&deviceid=Wap&plat=Wap&product=EFund&version=2.0.0',
  );
  need(r.status === 200, `HTTP ${r.status}`);
  const j = parseJson(r.body);
  const list = j.Datas;
  need(Array.isArray(list) && list.length > 0, 'Datas 为空');
  const y1 = list.find((x) => x.title === '1N');
  return `items=${list.length} 近1年=${y1 ? `${y1.syl}% rank=${y1.rank}/${y1.sc}` : '-'}`;
});

// 8) ETF 清单 —— 核心
const CLIST_FIELDS = 'f1,f2,f3,f5,f6,f12,f13,f14,f15,f16,f17,f18';
probe('ETF 清单 clist', 'ETF', true, async () => {
  const url =
    'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=5&po=1&np=1' +
    '&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f3&fs=b:MK0021' +
    `&fields=${CLIST_FIELDS}`;
  const r = await http(url);
  need(r.status === 200, `HTTP ${r.status}`);
  const j = parseJson(r.body);
  need(j.rc === 0, `rc=${j.rc}`);
  need(j.data && j.data.total > 1000, `data.total 异常: ${j.data?.total}`);
  const rows = Array.isArray(j.data.diff) ? j.data.diff : Object.values(j.data.diff || {});
  need(rows.length > 0, 'data.diff 为空');
  const x = rows[0];
  return `total=${j.data.total} sample=${x.f12} ${x.f14} price=${x.f2} pct=${x.f3}% market=${x.f13}`;
});

// 9) ETF 实时行情 —— 核心
probe('ETF 行情 stock/get', 'ETF', true, async () => {
  const url =
    'https://push2.eastmoney.com/api/qt/stock/get?secid=1.510300&fltt=2&invt=2' +
    '&fields=f43,f44,f45,f46,f47,f48,f57,f58,f59,f60,f168,f169,f170,f171';
  const r = await http(url);
  need(r.status === 200, `HTTP ${r.status}`);
  const j = parseJson(r.body);
  need(j.rc === 0 && j.data, `rc=${j.rc} data=${j.data}`);
  const d = j.data;
  need(typeof d.f43 === 'number', `f43 非数值: ${d.f43}`);
  return `name=${d.f58} price=${d.f43} pct=${d.f170}% 换手=${d.f168}% amount=${d.f48}`;
});

// 10) 指数行情（indexGate，扩展）
probe('指数行情 stock/get', '扩展', false, async () => {
  const url =
    'https://push2.eastmoney.com/api/qt/stock/get?secid=1.000300&fltt=2&invt=2' +
    '&fields=f43,f57,f58,f59,f162,f167,f168,f169,f170,f171';
  const r = await http(url);
  need(r.status === 200, `HTTP ${r.status}`);
  const j = parseJson(r.body);
  need(j.rc === 0 && j.data, `rc=${j.rc} data=${j.data}`);
  return `name=${j.data.f58} price=${j.data.f43} pct=${j.data.f170}% PE=${j.data.f162}`;
});

// 11) 宏观 CPI —— 核心
async function fetchMacroRow(reportName, pageSize = 5) {
  const url =
    'https://datacenter-web.eastmoney.com/api/data/v1/get' +
    `?columns=ALL&pageNumber=1&pageSize=${pageSize}` +
    '&sortColumns=REPORT_DATE&sortTypes=-1&source=WEB&client=WEB' +
    `&reportName=${reportName}`;
  const r = await http(url);
  need(r.status === 200, `HTTP ${r.status}`);
  const j = parseJson(r.body);
  need(j.code === 0, `code=${j.code} ${j.message || ''}`);
  const rows = j.result?.data;
  need(Array.isArray(rows) && rows.length > 0, 'result.data 为空');
  return rows[0];
}

probe('宏观 CPI RPT_ECONOMY_CPI', '宏观', true, async () => {
  const d = await fetchMacroRow('RPT_ECONOMY_CPI');
  need(d.NATIONAL_SAME != null, 'NATIONAL_SAME 缺失');
  return `${d.TIME} 同比=${d.NATIONAL_SAME}% 环比=${d.NATIONAL_SEQUENTIAL}% 累计指数=${d.NATIONAL_ACCUMULATE}`;
});

probe('宏观 PPI RPT_ECONOMY_PPI', '扩展', false, async () => {
  const d = await fetchMacroRow('RPT_ECONOMY_PPI');
  return `${d.TIME} BASE=${d.BASE} 同比=${d.BASE_SAME}% 累计同比=${d.BASE_ACCUMULATE}`;
});

probe('宏观 PMI RPT_ECONOMY_PMI', '扩展', false, async () => {
  const d = await fetchMacroRow('RPT_ECONOMY_PMI');
  return `${d.TIME} 制造业=${d.MAKE_INDEX} 非制造业=${d.NMAKE_INDEX}`;
});

probe('宏观 GDP RPT_ECONOMY_GDP', '扩展', false, async () => {
  const d = await fetchMacroRow('RPT_ECONOMY_GDP');
  return `${d.TIME} GDP=${d.DOMESTICL_PRODUCT_BASE}亿 同比=${d.SUM_SAME}%`;
});

probe('宏观 M2 RPT_ECONOMY_CURRENCY_SUPPLY', '扩展', false, async () => {
  const d = await fetchMacroRow('RPT_ECONOMY_CURRENCY_SUPPLY');
  return `${d.TIME} M2=${d.BASIC_CURRENCY}亿 同比=${d.BASIC_CURRENCY_SAME}% M1=${d.CURRENCY}亿`;
});

probe('宏观 10Y 国债 RPTA_WEB_TREASURYYIELD', '扩展', false, async () => {
  const url =
    'https://datacenter.eastmoney.com/api/data/get?type=RPTA_WEB_TREASURYYIELD' +
    '&sty=ALL&st=SOLAR_DATE&sr=-1' +
    '&token=894050c76af8597a853f5b408b759f5d&p=1&ps=3&pageNo=1&pageNum=1';
  const r = await http(url);
  need(r.status === 200, `HTTP ${r.status}`);
  const j = parseJson(r.body);
  need(j.code === 0, `code=${j.code} ${j.message || ''}`);
  const d = j.result?.data?.[0];
  need(d, 'result.data 为空');
  return `${d.SOLAR_DATE} 10Y=${d.EMM00166466}% 30Y=${d.EMM00166469}% 10Y-2Y=${d.EMM01276014}`;
});

// 12) 交易日历（K 线日期推导）—— 核心
const KLINE_FIELDS =
  '&fields1=f1,f2,f3,f4,f5,f6' +
  '&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61';

async function fetchKlines(secid, { fqt = 0, beg, end, lmt = 200 } = {}) {
  const url =
    'https://push2his.eastmoney.com/api/qt/stock/kline/get' +
    `?secid=${secid}${KLINE_FIELDS}` +
    `&klt=101&fqt=${fqt}&beg=${beg}&end=${end}&lmt=${lmt}`;
  const r = await http(url);
  need(r.status === 200, `HTTP ${r.status}`);
  const j = parseJson(r.body);
  need(j.rc === 0, `rc=${j.rc}（常见原因：缺 fields1/fields2 或 secid 错误）`);
  const klines = j.data?.klines;
  need(Array.isArray(klines) && klines.length > 0, 'data.klines 为空');
  return klines;
}

probe('交易日历 kline(HS300)', '日历', true, async () => {
  const end = new Date();
  const beg = new Date(Date.now() - 90 * 86400000);
  const klines = await fetchKlines('1.000300', { beg: ymd(beg), end: ymd(end), lmt: 200 });
  const dates = klines.map((line) => line.split(',')[0]);
  need(dates.length > 30, `90 天内日线过少: ${dates.length}`);
  return `bars=${dates.length} first=${dates[0]} last=${dates[dates.length - 1]}`;
});

// 13) ETF 历史日线（扩展）
probe('ETF 历史 kline(510300)', '扩展', false, async () => {
  const end = new Date();
  const beg = new Date(Date.now() - 45 * 86400000);
  const klines = await fetchKlines('1.510300', {
    fqt: 1,
    beg: ymd(beg),
    end: ymd(end),
    lmt: 60,
  });
  const row = klines[klines.length - 1].split(',');
  return `bars=${klines.length} last=${row[0]} close=${row[2]} pct=${row[8]}%`;
});

// 14) 指数估值分位（蛋卷，扩展）
const DANJUAN_REFERER = 'https://danjuanfunds.com/';
probe('指数估值 蛋卷 list', '扩展', false, async () => {
  const r = await http('https://danjuanfunds.com/djapi/index_eva/dj', {
    referer: DANJUAN_REFERER,
  });
  need(r.status === 200, `HTTP ${r.status}`);
  const j = parseJson(r.body);
  need(j.result_code === 0, `result_code=${j.result_code}`);
  const items = j.data?.items;
  need(Array.isArray(items) && items.length > 0, 'data.items 为空');
  const hs300 = items.find((x) => x.index_code === 'SH000300');
  return `items=${items.length} 沪深300 pe=${hs300?.pe} pe分位=${hs300?.pe_percentile} pb分位=${hs300?.pb_percentile}`;
});

probe('指数估值 蛋卷 detail', '扩展', false, async () => {
  const r = await http('https://danjuanfunds.com/djapi/index_eva/detail/SH000300', {
    referer: DANJUAN_REFERER,
  });
  need(r.status === 200, `HTTP ${r.status}`);
  const j = parseJson(r.body);
  need(j.result_code === 0, `result_code=${j.result_code}`);
  const d = j.data;
  need(d && d.name, 'data 为空（指数代码不存在？）');
  return `name=${d.name} pe=${d.pe} pe分位=${d.pe_percentile} pb分位=${d.pb_percentile} eva=${d.eva_type}`;
});

// ---------------------------------------------------------------- 执行

const GROUP_WIDTH = 6;
const NAME_WIDTH = 26;

function fmtLine(ok, group, name, status, ms, detail) {
  const tag = ok ? '[OK]  ' : '[FAIL]';
  return (
    `${tag} ${String(group).padEnd(GROUP_WIDTH)} ${String(name).padEnd(NAME_WIDTH)}` +
    ` HTTP ${String(status || '-').padStart(3)} ${String(ms).padStart(5)}ms  ${detail}`
  );
}

async function main() {
  const startedAt = new Date();
  console.log(`dsh-hajijin 数据源探针 · ${startedAt.toISOString()} · node ${process.version}`);
  console.log(`核心 6 类：净值 / 排行 / 基本信息 / ETF / 宏观CPI / 交易日历（任一失败 exit 1）`);
  console.log('-'.repeat(120));

  const results = [];
  for (const p of probes) {
    const t0 = Date.now();
    try {
      const sample = await p.fn();
      const ms = Date.now() - t0;
      results.push({ ...p, ok: true, status: lastStatus, ms, sample });
      console.log(fmtLine(true, p.group, p.name, lastStatus, ms, sample));
    } catch (err) {
      const ms = Date.now() - t0;
      const msg = errText(err);
      results.push({ ...p, ok: false, status: lastStatus, ms, error: msg });
      console.log(fmtLine(false, p.group, p.name, lastStatus, ms, `错误: ${msg}`));
    }
  }

  const core = results.filter((r) => r.core);
  const extra = results.filter((r) => !r.core);
  const coreFail = core.filter((r) => !r.ok);
  const extraFail = extra.filter((r) => !r.ok);

  console.log('-'.repeat(120));
  console.log(
    `核心 ${core.length - coreFail.length}/${core.length} 通过 · ` +
      `扩展 ${extra.length - extraFail.length}/${extra.length} 通过 · 共 ${results.length} 项`,
  );
  for (const f of coreFail) console.log(`  [核心失败] ${f.group} / ${f.name}: ${f.error}`);
  for (const f of extraFail) console.log(`  [扩展失败] ${f.group} / ${f.name}: ${f.error}`);

  if (coreFail.length > 0) {
    console.log(`\n结果: FAIL（核心数据源不可用，exit 1）`);
    process.exitCode = 1;
  } else {
    console.log(`\n结果: PASS（核心数据源全部可用）`);
  }
}

main().catch((err) => {
  console.error('探针自身异常:', errText(err));
  process.exitCode = 1;
});
