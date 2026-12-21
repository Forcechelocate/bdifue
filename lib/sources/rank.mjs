/**
 * 数据源：全市场基金排行（rank.mjs）
 *
 * 接口：https://fund.eastmoney.com/data/rankhandler.aspx
 *   - 必填 Referer: https://fund.eastmoney.com/（缺了会返回 ErrCode=-999 "无访问权限"）
 *   - 响应是 JS 而不是 JSON：`var rankData = {datas:["..."],allRecords:20703,...};`（键无引号）
 *   - ft=all 全市场 20703 只；gp 1103 / hh 8618 / zs 4645 / zq 5069 / qdii 227 / fof 1036
 *   - pi=页码（从 1 起），pn=每页条数；实测 pn 可给到几万，一次就能取完一个子类
 *   - datas 每项 25 列 CSV，列序见 docs/data-sources.md §3.3：
 *       0 代码 1 名称 2 拼音 3 净值日期 4 单位净值 5 累计净值 6 日增长率%
 *       7 近1周 8 近1月 9 近3月 10 近6月 11 近1年 12 近2年 13 近3年
 *       14 今年来 15 成立来 16 成立日期 17 申购状态码 18 区间收益%
 *       19 原费率% 20 现费率% 21 折扣 22 银行卡现费率% 23/24 含义未确认（忽略）
 *   - 17 申购状态码：1/3/8/9 = 可申购；2 = 场内/特殊（不可场外申购）
 *
 * 契约（docs/contracts.md §6）：
 *   fetchRanking({ ft = 'all', force }) -> { rows, total, fetchedAt, asOf, stale, source }
 *   rows: [{ code,name,pinyin,date,nav,accNav,returns:{d1,w1,m1,m3,m6,y1,y2,y3},fee,sourceRate,buyable }]
 *
 * 全市场取数策略：rankhandler 不带基金类型，必须按 ft 分组抓取才能标注 category。
 * 因此 ft='all' 时先取 counts，再对 6 个子类各发一次大 pn 请求并合并（约 20–35s、3.5MB），
 * 结果整体缓存（TTL rank）。单类请求也缓存为 sources/rank-<ft>.json 以复用。
 */
import { fetchText, HttpError } from '../http.mjs';
import { readCache, writeCache } from '../store.mjs';
import { normalizeDate, parsePercent, SOURCE, toNum, todayCN, ttlFor } from './nav.mjs';

const RANK_REFERER = 'https://fund.eastmoney.com/';
const RANK_BASE = 'https://fund.eastmoney.com/data/rankhandler.aspx';

/** ft -> 元信息。category 只给 v0.1 的四个池子类别；QDII/FOF 留 null（不进池）。 */
export const FT_META = {
  all: { label: '全市场', category: null, type: '全部' },
  gp: { label: '股票型', category: 'equity', type: '股票型' },
  hh: { label: '混合型', category: 'equity', type: '混合型' },
  zs: { label: '指数型', category: 'index', type: '指数型' },
  zq: { label: '债券型', category: 'bond', type: '债券型' },
  qdii: { label: 'QDII', category: null, type: 'QDII' },
  fof: { label: 'FOF', category: null, type: 'FOF' },
};

export const SUB_FTS = ['gp', 'hh', 'zs', 'zq', 'qdii', 'fof'];
export const VALID_FTS = Object.keys(FT_META);

/** 申购状态码：1/3/8/9 = 可申购 */
const BUYABLE_SALE_CODES = new Set([1, 3, 8, 9]);

/** 单类最大请求条数（rankhandler 实测支持一次返回上万行） */
const MAX_PN = 30000;
const FULL_TIMEOUT_MS = 90000;
const PROBE_TIMEOUT_MS = 15000;

function rankUrl(ft, { pi = 1, pn = 5 } = {}) {
  const params = new URLSearchParams({
    op: 'ph',
    dt: 'kf',
    ft,
    rs: '',
    gs: '0',
    sc: '1nzf',
    st: 'desc',
    sd: '',
    ed: '',
    qdii: '',
    tabSubtype: ',,,,,',
    pi: String(pi),
    pn: String(pn),
    dx: '1',
  });
  return `${RANK_BASE}?${params.toString()}`;
}

/** 解析 rankhandler 的 JS 响应（纯函数）。被拒绝时抛 HttpError。 */
export function parseRankData(text) {
  const raw = String(text ?? '');
  if (/ErrCode\s*:\s*-?\d+/.test(raw) || /无访问权限/.test(raw)) {
    const m = /Data\s*:\s*"([^"]*)"/.exec(raw);
    throw new HttpError(`rankhandler 拒绝访问：${m ? m[1] : '未知原因'}（检查 Referer/UA）`);
  }
  const datasMatch = /datas\s*:\s*\[([\s\S]*?)\]\s*,\s*allRecords\s*:/.exec(raw);
  if (!datasMatch) throw new HttpError('rankhandler 响应解析失败：缺少 datas/allRecords');
  let datas;
  try {
    datas = JSON.parse(`[${datasMatch[1]}]`);
  } catch {
    throw new HttpError('rankhandler datas 不是合法 JSON 字符串数组');
  }
  const num = (key) => {
    const m = new RegExp(`${key}\\s*:\\s*(\\d+)`).exec(raw);
    return m ? Number(m[1]) : null;
  };
  return {
    datas: Array.isArray(datas) ? datas : [],
    allRecords: num('allRecords'),
    allPages: num('allPages'),
    pageIndex: num('pageIndex'),
    pageNum: num('pageNum'),
    counts: {
      gp: num('gp_count'),
      hh: num('hh_count'),
      zs: num('zs_count'),
      zq: num('zq_count'),
      qdii: num('qdii_count'),
      fof: num('fof_count'),
    },
  };
}

/** datas 里的一行 CSV -> 契约行对象；无法识别返回 null */
export function mapRankRow(csv, ft = 'all') {
  if (typeof csv !== 'string') return null;
  const cols = csv.split(',');
  if (cols.length < 17) return null;
  const code = (cols[0] || '').trim();
  if (!/^\d{6}$/.test(code)) return null;
  const meta = FT_META[ft] || FT_META.all;
  const saleCode = toNum(cols[17]);
  return {
    code,
    name: (cols[1] || '').trim(),
    pinyin: (cols[2] || '').trim(),
    date: normalizeDate(cols[3]),
    nav: toNum(cols[4]),
    accNav: toNum(cols[5]),
    returns: {
      d1: parsePercent(cols[6]),
      w1: parsePercent(cols[7]),
      m1: parsePercent(cols[8]),
      m3: parsePercent(cols[9]),
      m6: parsePercent(cols[10]),
      y1: parsePercent(cols[11]),
      y2: parsePercent(cols[12]),
      y3: parsePercent(cols[13]),
    },
    sinceInception: parsePercent(cols[15]),
    ytd: parsePercent(cols[14]),
    establishDate: normalizeDate(cols[16]),
    buyable: saleCode != null && BUYABLE_SALE_CODES.has(saleCode),
    saleStatus: saleCode,
    fee: parsePercent(cols[20]),
    sourceRate: parsePercent(cols[19]),
    discount: toNum(cols[21]),
    cardFee: parsePercent(cols[22]),
    intervalReturn: parsePercent(cols[18]),
    type: meta.type,
    category: meta.category,
    ft,
  };
}

/** 抓一个 ft 子类并解析（内部） */
async function fetchFtPage(ft, pn, timeoutMs) {
  const text = await fetchText(rankUrl(ft, { pi: 1, pn }), {
    referer: RANK_REFERER,
    timeoutMs,
    retries: 1,
  });
  const parsed = parseRankData(text);
  const rows = parsed.datas.map((csv) => mapRankRow(csv, ft)).filter(Boolean);
  return { ...parsed, rows };
}

/**
 * 全市场/单类排行。
 * 契约：docs/contracts.md §6 fetchRanking({ ft='all', force=false })。
 */
export async function fetchRanking({ ft = 'all', force = false } = {}) {
  const ftKey = String(ft || 'all').toLowerCase();
  if (!VALID_FTS.includes(ftKey)) throw new HttpError(`非法 ft：${ft}（可选 ${VALID_FTS.join('/')}）`);

  const cacheRel = `sources/rank-${ftKey}.json`;
  const ttl = await ttlFor('rank');
  if (!force) {
    const cached = await readCache(cacheRel, ttl);
    if (cached.hit) return { ...cached.value, stale: false, source: SOURCE };
  }

  try {
    let rows;
    let total;
    let available;
    const warnings = [];

    if (ftKey !== 'all') {
      const page = await fetchFtPage(ftKey, MAX_PN, FULL_TIMEOUT_MS);
      rows = page.rows;
      total = page.allRecords ?? rows.length;
      available = page.allRecords ?? rows.length;
    } else {
      // 1) 小请求拿 counts（响应里带全部子类的数量）
      const probe = await fetchFtPage('all', 1, PROBE_TIMEOUT_MS);
      const counts = probe.counts || {};
      available = probe.allRecords ?? null;

      // 2) 按子类各抓一次全量并合并去重
      const merged = new Map();
      for (const sub of SUB_FTS) {
        const count = counts[sub];
        if (!count) {
          warnings.push(`${sub}: counts 缺失，跳过`);
          continue;
        }
        try {
          const page = await fetchFtPage(sub, Math.min(count + 100, MAX_PN), FULL_TIMEOUT_MS);
          for (const row of page.rows) if (!merged.has(row.code)) merged.set(row.code, row);
        } catch (err) {
          warnings.push(`${sub}: ${err.message}`);
        }
      }
      rows = [...merged.values()];
      total = rows.length;
      if (rows.length === 0) throw new HttpError('rankhandler 全市场子类全部抓取失败');
    }

    const asOf =
      rows.reduce((max, r) => (r.date && (!max || r.date > max) ? r.date : max), null) || todayCN();
    const result = {
      rows,
      total,
      available,
      ft: ftKey,
      source: SOURCE,
      fetchedAt: Date.now(),
      asOf,
      stale: false,
      ...(warnings.length ? { warnings } : {}),
    };
    await writeCache(cacheRel, result, result.asOf);
    return result;
  } catch (err) {
    const cached = await readCache(cacheRel, 0);
    if (cached.value != null) {
      return { ...cached.value, stale: true, fetchedAt: cached.fetchedAt, source: SOURCE, error: err.message };
    }
    throw err;
  }
}
