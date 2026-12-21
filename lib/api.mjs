// 哈基金 · HTTP API 路由层
// 前缀 /api/hajijin。本文件只做 HTTP 解析/校验/信封，业务全部委托给 service。
// service 契约见 docs/contracts.md §13.5（lib/service.mjs 实现）。
//
// 成功：{ ok:true, data, meta? }；失败：{ ok:false, error:{ code, message, detail? } }

import { VERSION, DISCLAIMER } from './constants.mjs';

const PREFIX = '/api/hajijin';
const MAX_BODY = 1024 * 1024;

export class ApiError extends Error {
  constructor(status, code, message, detail) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export function badRequest(message, detail) {
  return new ApiError(400, 'bad_request', message, detail);
}

export function notFound(message = '接口不存在') {
  return new ApiError(404, 'not_found', message);
}

export function unavailable(message = '数据层尚未就绪') {
  return new ApiError(503, 'unavailable', message);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res, status, code, message, detail) {
  sendJson(res, status, { ok: false, error: { code, message, ...(detail ? { detail } : {}) } });
}

export async function readBody(req, limit = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw badRequest('请求体过大');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw badRequest('请求体不是合法 JSON');
  }
}

function intParam(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function strParam(value, maxLen = 64) {
  if (typeof value !== 'string') return undefined;
  const s = value.trim();
  if (!s) return undefined;
  return s.slice(0, maxLen);
}

function boolParam(value) {
  return value === '1' || value === 'true' || value === true;
}

function requireObject(body) {
  return body && typeof body === 'object' ? body : {};
}

/**
 * @param {{
 *   getHealth: () => Promise<object>,
 *   getStatus: () => Promise<object>,
 *   getConfig: () => Promise<object>,
 *   patchConfig: (patch: object) => Promise<object>,
 *   resetConfig: () => Promise<object>,
 *   refresh: (scope: string, codes?: string[]) => Promise<object>,
 *   getMacro: (opts: {refresh?: boolean}) => Promise<object>,
 *   getPool: (opts: object) => Promise<object>,
 *   getFund: (code: string) => Promise<object>,
 *   getRecommend: (opts: object) => Promise<object>,
 *   getPlan: () => Promise<object>,
 *   generatePlan: (params: object) => Promise<object>,
 *   paperListAccounts: () => Promise<object>,
 *   paperCreateAccount: (input: object) => Promise<object>,
 *   paperListTransactions: (opts: object) => Promise<object>,
 *   paperAddTransaction: (input: object) => Promise<object>,
 *   paperDeleteTransaction: (id: string) => Promise<object>,
 *   paperPortfolio: (opts: object) => Promise<object>,
 *   paperSnapshots: (opts: object) => Promise<object>,
 *   paperMetrics: (opts: object) => Promise<object>,
 *   listReports: (opts: object) => Promise<object>,
 *   generateReport: (opts: object) => Promise<object>,
 *   getReport: (type: string, date: string) => Promise<object>,
 *   getSchedule: () => Promise<object>,
 *   runSchedule: (jobId: string) => Promise<object>,
 *   toggleSchedule: (jobId: string, enabled: boolean) => Promise<object>,
 *   log?: (level: string, event: string, extra?: object) => Promise<void>,
 * }} service
 */
export function createApi(service) {
  const log = service.log || (async () => {});
  let inflightRefresh = null;

  async function refreshOnce(scope, codes) {
    if (inflightRefresh) throw new ApiError(409, 'busy', '已有刷新任务在运行，请稍后再试');
    inflightRefresh = (async () => {
      const started = Date.now();
      const result = await service.refresh(scope, codes);
      return { ...result, scope, ms: result?.ms ?? Date.now() - started };
    })();
    try {
      return await inflightRefresh;
    } finally {
      inflightRefresh = null;
    }
  }

  return async function handler(req, res) {
    const started = Date.now();
    const method = (req.method || 'GET').toUpperCase();
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendError(res, 400, 'bad_request', '无法解析请求 URL');
      return;
    }
    const pathname = url.pathname;
    if (pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`)) {
      sendError(res, 404, 'not_found', '未知 API 前缀');
      return;
    }
    const route = pathname.slice(PREFIX.length) || '/';
    const q = url.searchParams;

    try {
      const match = (pattern) => {
        const m = pattern.exec(route);
        return m ? m.slice(1) : null;
      };

      // --- 基础 ---
      if ((method === 'GET' || method === 'HEAD') && (route === '/' || route === '/health')) {
        const data = await service.getHealth();
        sendJson(res, 200, { ok: true, data: { ...data, disclaimer: DISCLAIMER, apiVersion: VERSION } });
        return;
      }
      if (method === 'GET' && route === '/status') {
        sendJson(res, 200, { ok: true, data: await service.getStatus() });
        return;
      }
      if (method === 'GET' && route === '/config') {
        sendJson(res, 200, { ok: true, data: await service.getConfig() });
        return;
      }
      if (method === 'PUT' || method === 'POST') {
        if (route === '/config') {
          const body = requireObject(await readBody(req));
          sendJson(res, 200, { ok: true, data: await service.patchConfig(body) });
          return;
        }
        if (route === '/config/reset') {
          sendJson(res, 200, { ok: true, data: await service.resetConfig() });
          return;
        }
      }

      // --- 数据刷新 ---
      if (method === 'POST' && route === '/refresh') {
        const body = requireObject(await readBody(req));
        const scope = strParam(body.scope, 16) || 'all';
        const codes = Array.isArray(body.codes) ? body.codes.map((c) => String(c).slice(0, 12)).slice(0, 200) : undefined;
        sendJson(res, 200, { ok: true, data: await refreshOnce(scope, codes) });
        return;
      }
      if (method === 'GET' && route === '/macro') {
        sendJson(res, 200, { ok: true, data: await service.getMacro({ refresh: boolParam(q.get('refresh')) }) });
        return;
      }
      if (method === 'GET' && route === '/pool') {
        const opts = {
          category: strParam(q.get('category')),
          q: strParam(q.get('q'), 40),
          sort: strParam(q.get('sort'), 16),
          order: q.get('order') === 'asc' ? 'asc' : 'desc',
          page: intParam(q.get('page'), 1, { min: 1, max: 1000 }),
          pageSize: intParam(q.get('pageSize'), 50, { min: 1, max: 300 }),
        };
        sendJson(res, 200, { ok: true, data: await service.getPool(opts) });
        return;
      }
      if (method === 'GET' && route === '/recommend') {
        const opts = { refresh: boolParam(q.get('refresh')), count: intParam(q.get('count'), 0, { min: 0, max: 30 }) };
        sendJson(res, 200, { ok: true, data: await service.getRecommend(opts) });
        return;
      }
      {
        const m = match(/^\/fund\/([0-9]{6})$/);
        if (m && method === 'GET') {
          sendJson(res, 200, { ok: true, data: await service.getFund(m[0]) });
          return;
        }
      }

      // --- 定投计划 ---
      if (method === 'GET' && route === '/plan') {
        sendJson(res, 200, { ok: true, data: await service.getPlan() });
        return;
      }
      if (method === 'POST' && route === '/plan/generate') {
        const body = requireObject(await readBody(req));
        sendJson(res, 200, { ok: true, data: await service.generatePlan(body) });
        return;
      }

      // --- 自选跟踪 ---
      if (method === 'GET' && route === '/watchlist') {
        sendJson(res, 200, { ok: true, data: await service.listWatchlist({ refresh: url.searchParams.get('refresh') === '1' }) });
        return;
      }
      if (method === 'POST' && route === '/watchlist') {
        const body = requireObject(await readBody(req));
        sendJson(res, 200, { ok: true, data: await service.addWatchlist(body) });
        return;
      }
      {
        const m = match(/^\/watchlist\/([0-9]{6})$/);
        if (m && method === 'DELETE') {
          sendJson(res, 200, { ok: true, data: await service.removeWatchlist(m[0]) });
          return;
        }
      }

      // --- 独立网页地址（设置页「打开网页」用） ---
      if (method === 'GET' && route === '/webui') {
        sendJson(res, 200, {
          ok: true,
          data: {
            url: process.env.HAJIJIN_WEBUI_URL || 'http://127.0.0.1:5391/',
            port: Number(process.env.HAJIJIN_WEBUI_PORT || 5391) || 5391,
          },
        });
        return;
      }

      // --- 模拟盘 ---
      if (route.startsWith('/paper/')) {
        const sub = route.slice('/paper/'.length);
        if (sub === 'accounts' && method === 'GET') {
          sendJson(res, 200, { ok: true, data: await service.paperListAccounts() });
          return;
        }
        if (sub === 'accounts' && method === 'POST') {
          const body = requireObject(await readBody(req));
          sendJson(res, 200, { ok: true, data: await service.paperCreateAccount(body) });
          return;
        }
        if (sub === 'transactions' && method === 'GET') {
          const opts = {
            accountId: strParam(q.get('accountId'), 40),
            from: strParam(q.get('from'), 10),
            to: strParam(q.get('to'), 10),
            limit: intParam(q.get('limit'), 200, { min: 1, max: 1000 }),
          };
          sendJson(res, 200, { ok: true, data: await service.paperListTransactions(opts) });
          return;
        }
        if (sub === 'transactions' && method === 'POST') {
          const body = requireObject(await readBody(req));
          sendJson(res, 200, { ok: true, data: await service.paperAddTransaction(body) });
          return;
        }
        const tm = /^transactions\/([^/]+)$/.exec(sub);
        if (tm && method === 'DELETE') {
          sendJson(res, 200, { ok: true, data: await service.paperDeleteTransaction(decodeURIComponent(tm[1])) });
          return;
        }
        if (sub === 'portfolio' && method === 'GET') {
          const opts = { accountId: strParam(q.get('accountId'), 40) };
          sendJson(res, 200, { ok: true, data: await service.paperPortfolio(opts) });
          return;
        }
        if (sub === 'snapshots' && method === 'GET') {
          const opts = {
            accountId: strParam(q.get('accountId'), 40),
            from: strParam(q.get('from'), 10),
            to: strParam(q.get('to'), 10),
          };
          sendJson(res, 200, { ok: true, data: await service.paperSnapshots(opts) });
          return;
        }
        if (sub === 'metrics' && method === 'GET') {
          const opts = {
            accountId: strParam(q.get('accountId'), 40),
            from: strParam(q.get('from'), 10),
            to: strParam(q.get('to'), 10),
          };
          sendJson(res, 200, { ok: true, data: await service.paperMetrics(opts) });
          return;
        }
      }

      // --- 复盘报告 ---
      if (route === '/reports' && method === 'GET') {
        const opts = { type: strParam(q.get('type'), 10), date: strParam(q.get('date'), 10) };
        sendJson(res, 200, { ok: true, data: await service.listReports(opts) });
        return;
      }
      if (route === '/reports/generate' && method === 'POST') {
        const body = requireObject(await readBody(req));
        sendJson(res, 200, { ok: true, data: await service.generateReport(body) });
        return;
      }
      {
        const m = match(/^\/reports\/(daily|weekly|monthly)\/([0-9]{4}-[0-9]{2}-[0-9]{2})$/);
        if (m && method === 'GET') {
          sendJson(res, 200, { ok: true, data: await service.getReport(m[0], m[1]) });
          return;
        }
      }

      // --- 调度 ---
      if (route === '/schedule' && method === 'GET') {
        sendJson(res, 200, { ok: true, data: await service.getSchedule() });
        return;
      }
      if (route === '/schedule/run' && method === 'POST') {
        const body = requireObject(await readBody(req));
        const jobId = strParam(body.jobId, 20);
        if (!jobId) throw badRequest('缺少 jobId');
        sendJson(res, 200, { ok: true, data: await service.runSchedule(jobId) });
        return;
      }
      if (route === '/schedule/toggle' && method === 'POST') {
        const body = requireObject(await readBody(req));
        const jobId = strParam(body.jobId, 20);
        if (!jobId) throw badRequest('缺少 jobId');
        sendJson(res, 200, { ok: true, data: await service.toggleSchedule(jobId, body.enabled !== false) });
        return;
      }

      throw notFound(`未知接口 ${method} ${route}`);
    } catch (err) {
      if (err instanceof ApiError) {
        sendError(res, err.status, err.code, err.message, err.detail);
        return;
      }
      const message = err && err.message ? err.message : String(err);
      await log('error', 'api:error', { method, route, error: message, ms: Date.now() - started });
      sendError(res, 500, 'internal_error', message);
    }
  };
}
