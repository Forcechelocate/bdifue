// 哈基金 · HTTP 封装
// 统一 UA / Referer / 限速 / 超时 / 重试；解析 JSON 与 "var x = ...;" 形式的 JS 数据。

export const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export class HttpError extends Error {
  constructor(message, { status = 0, url = '', bodySnippet = '' } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
    this.bodySnippet = bodySnippet;
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 同域名最小请求间隔，防止把公共接口打挂 */
export class RateLimiter {
  constructor(minIntervalMs = 300) {
    this.minIntervalMs = minIntervalMs;
    this.last = new Map();
  }

  async wait(host) {
    const prev = this.last.get(host) || 0;
    const delta = this.minIntervalMs - (Date.now() - prev);
    if (delta > 0) await sleep(delta);
    this.last.set(host, Date.now());
  }
}

export const defaultLimiter = new RateLimiter(300);

async function timedFetch(url, { method = 'GET', headers = {}, body, timeoutMs = 8000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { method, headers, body, signal: controller.signal, redirect: 'follow' });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchText(url, opts = {}) {
  const {
    headers = {},
    timeoutMs = 8000,
    retries = 1,
    referer,
    limiter = defaultLimiter,
    method = 'GET',
    body,
  } = opts;

  await limiter.wait(new URL(url).host);

  const finalHeaders = {
    'User-Agent': UA,
    Accept: '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...(referer ? { Referer: referer } : {}),
    ...headers,
  };

  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await timedFetch(url, { method, headers: finalHeaders, body, timeoutMs });
      const text = await res.text();
      if (!res.ok) {
        throw new HttpError(`HTTP ${res.status}`, {
          status: res.status,
          url,
          bodySnippet: text.slice(0, 200),
        });
      }
      return text;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(400 * (attempt + 1));
    }
  }
  if (lastErr instanceof HttpError) throw lastErr;
  throw new HttpError(`请求失败：${lastErr?.message || 'unknown'}`, { url });
}

export async function fetchJson(url, opts = {}) {
  const text = await fetchText(url, opts);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError('返回内容不是合法 JSON', { url, bodySnippet: text.slice(0, 200) });
  }
}

/**
 * 从 "var NAME = <json-ish>;" 脚本里提取变量值（支持数组/对象，含嵌套括号）。
 * 东方财富的 pingzhongdata、rankhandler 都是这种形式。
 */
export function extractVar(text, name) {
  const marker = new RegExp(`(?:var\\s+)?${name}\\s*=\\s*`);
  const m = marker.exec(text);
  if (!m) return undefined;
  let i = m.index + m[0].length;
  while (i < text.length && /\s/.test(text[i])) i++;
  const open = text[i];
  const close = open === '[' ? ']' : open === '{' ? '}' : null;
  if (!close) {
    // 简单标量/字符串
    const end = text.indexOf(';', i);
    const raw = text.slice(i, end === -1 ? text.length : end).trim();
    try {
      return JSON.parse(raw);
    } catch {
      return raw.replace(/^['"]|['"]$/g, '');
    }
  }
  let depth = 0;
  let inStr = null;
  let esc = false;
  for (let j = i; j < text.length; j++) {
    const ch = text[j];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === open || ch === '{' || ch === '[') depth++;
    else if (ch === close || ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) {
        const raw = text.slice(i, j + 1);
        try {
          return JSON.parse(raw);
        } catch {
          const normalized = raw
            .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
            .replace(/'/g, '"');
          try {
            return JSON.parse(normalized);
          } catch {
            return undefined;
          }
        }
      }
    }
  }
  return undefined;
}

/** JSONP / 回调包装：cb({...}) 或 cb([...]) */
export function parseJsonp(text, allowAnyName = true) {
  const match = allowAnyName
    ? text.match(/^\s*(?:[\w$.]+)?\s*\(\s*([\s\S]*?)\s*\)\s*;?\s*$/)
    : null;
  const raw = match ? match[1] : text;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** 带缓存的取数助手：cacheRel 为 cache/ 下的相对路径 */
export async function cachedFetchJson({
  cacheRel,
  maxAgeMs,
  readCache,
  writeCache,
  url,
  opts = {},
  asOfOf = () => null,
  pick,
}) {
  const cached = await readCache(cacheRel, maxAgeMs);
  if (cached.hit) return { value: cached.value, asOf: cached.asOf, fetchedAt: cached.fetchedAt, stale: false };
  try {
    const json = await fetchJson(url, opts);
    const value = pick ? pick(json) : json;
    const asOf = asOfOf(json);
    await writeCache(cacheRel, value, asOf);
    return { value, asOf, fetchedAt: Date.now(), stale: false };
  } catch (err) {
    if (cached.value != null) {
      return { value: cached.value, asOf: cached.asOf, fetchedAt: cached.fetchedAt, stale: true, error: err.message };
    }
    throw err;
  }
}
