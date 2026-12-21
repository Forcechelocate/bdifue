// 哈基金 · 独立网页（不依赖 DSH 面板槽位）
// ============================================================================
// 一个只绑定 127.0.0.1 的小 HTTP 服务：
//   GET  /                → webui/index.html（单页，无构建、无第三方依赖）
//   ANY  /api/hajijin/*   → 直接复用 lib/api.mjs 的处理器（和 DSH 面板同一套接口）
//   GET  /healthz         → 存活探针
//
// 意图：给「今日信息 + 实盘镜像」一个能在浏览器里直接打开的页面，
// 不经过 DSH Web GUI 的登录闸，也不影响 DSH 自己的面板。
// ============================================================================

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createApi } from './api.mjs';
import { VERSION } from './constants.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE_FILE = path.join(HERE, '..', 'webui', 'index.html');
const PREFIX = '/api/hajijin';
export const DEFAULT_PORT = 5391;

function sendText(res, status, text) {
  const body = Buffer.from(String(text), 'utf8');
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
  });
  res.end(body);
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
  });
  res.end(body);
}

/**
 * @param {{
 *   service: any,
 *   host?: string,
 *   port?: number,
 *   log?: (level: string, event: string, extra?: object) => any,
 * }} opts
 */
export function createWebUi(opts = {}) {
  const { service, host = '127.0.0.1', port = DEFAULT_PORT } = opts;
  if (!service) throw new Error('createWebUi 需要 service');
  const log = typeof opts.log === 'function' ? opts.log : async () => {};

  const api = createApi(service);
  let server = null;
  let boundPort = 0;
  let external = false;
  let pageCache = null;

  async function page() {
    if (!pageCache) pageCache = await readFile(PAGE_FILE);
    return pageCache;
  }

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', `http://${host}`);
    } catch {
      sendText(res, 400, 'Bad Request');
      return;
    }
    const p = url.pathname;

    if (p === PREFIX || p.startsWith(`${PREFIX}/`)) {
      try {
        await api(req, res);
      } catch (err) {
        if (!res.headersSent) sendText(res, 500, `API 错误：${err && err.message ? err.message : err}`);
      }
      return;
    }

    if (p === '/' || p === '/index.html' || p === '/webui' || p === '/webui/') {
      try {
        const buf = await page();
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': buf.length,
        });
        res.end(buf);
      } catch (err) {
        sendText(res, 500, `页面读取失败：${err.message}`);
      }
      return;
    }

    if (p === '/favicon.ico') {
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
      return;
    }

    if (p === '/healthz') {
      sendJson(res, 200, { ok: true, version: VERSION, port: boundPort });
      return;
    }

    sendText(res, 404, 'Not Found');
  }

  function listen(p) {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        handle(req, res).catch(() => {
          try {
            if (!res.headersSent) sendText(res, 500, 'Internal Error');
          } catch {
            /* 忽略 */
          }
        });
      });
      const onError = (err) => {
        srv.removeListener('listening', onListening);
        try {
          srv.close();
        } catch {
          /* 忽略 */
        }
        reject(err);
      };
      const onListening = () => {
        srv.removeListener('error', onError);
        srv.on('error', (err) => log('error', 'webui:server-error', { error: err.message }));
        server = srv;
        boundPort = p;
        resolve(p);
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(p, host);
    });
  }

  // 已经有一个哈基金网页在跑？（比如用户双击过启动器）→ 直接复用，避免同端口双开、双写账本
  async function probeExisting(base) {
    for (let i = 0; i < 20; i += 1) {
      const p = base + i;
      try {
        const res = await fetch(`http://${host}:${p}/healthz`, { signal: AbortSignal.timeout(600) });
        if (!res.ok) continue;
        const body = await res.json();
        if (body && body.ok === true && body.port === p && typeof body.version === 'string') return p;
      } catch {
        /* 端口没人 */
      }
    }
    return 0;
  }

  /**
   * 启动服务；已有实例则复用；端口被占用时自动向后找（最多 20 个）。
   * @param {{port?: number}} [startOpts]
   * @returns {Promise<number>} 实际端口
   */
  async function start(startOpts = {}) {
    if (server) return boundPort;
    if (external) return boundPort;
    const base = Number(startOpts.port || port) || DEFAULT_PORT;
    const existing = await probeExisting(base);
    if (existing) {
      external = true;
      boundPort = existing;
      await log('info', 'webui:reuse-existing', { url: url(), port: existing });
      return existing;
    }
    let lastErr = null;
    for (let i = 0; i < 20; i += 1) {
      const candidate = base + i;
      try {
        const used = await listen(candidate);
        await log('info', 'webui:listening', { url: url(), port: used });
        return used;
      } catch (err) {
        lastErr = err;
        if (err && err.code === 'EADDRINUSE') continue;
        throw err;
      }
    }
    throw lastErr || new Error('没有可用端口');
  }

  async function stop() {
    if (external) {
      // 复用别人的实例，不负责关
      external = false;
      boundPort = 0;
      return;
    }
    const srv = server;
    server = null;
    boundPort = 0;
    if (!srv) return;
    await new Promise((resolve) => {
      try {
        srv.close(() => resolve());
      } catch {
        resolve();
      }
      setTimeout(resolve, 800).unref?.();
    });
  }

  function url() {
    return boundPort ? `http://${host}:${boundPort}/` : null;
  }

  return { start, stop, url, get port() { return boundPort; }, pageFile: PAGE_FILE };
}
