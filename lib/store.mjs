// 哈基金 · 本地存储
// 数据目录：$HAJIJIN_DATA_DIR 优先，否则 $DSH_HOME/hajijin（默认 ~/.dsh/hajijin）。
// 所有写入走「临时文件 + rename」原子替换；缓存条目自带 fetchedAt/asOf。

import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export function dataDir() {
  if (process.env.HAJIJIN_DATA_DIR) return path.resolve(process.env.HAJIJIN_DATA_DIR);
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'hajijin');
}

const SUBDIRS = ['cache', 'pool', 'paper', 'paper/snapshots', 'reports', 'logs'];

export async function ensureDirs() {
  await fsp.mkdir(dataDir(), { recursive: true });
  for (const sub of SUBDIRS) {
    await fsp.mkdir(path.join(dataDir(), sub), { recursive: true });
  }
}

function resolveInside(relOrAbs) {
  if (path.isAbsolute(relOrAbs)) return relOrAbs;
  const base = dataDir();
  const abs = path.resolve(base, relOrAbs);
  const normalizedBase = base.endsWith(path.sep) ? base : base + path.sep;
  if (abs !== base && !abs.startsWith(normalizedBase)) {
    throw new Error(`非法路径（越出数据目录）：${relOrAbs}`);
  }
  return abs;
}

export async function readJson(relOrAbs, fallback = null) {
  try {
    const text = await fsp.readFile(resolveInside(relOrAbs), 'utf8');
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export async function writeJson(relOrAbs, value) {
  const abs = resolveInside(relOrAbs);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  await fsp.rename(tmp, abs);
  return abs;
}

export async function removeFile(relOrAbs) {
  try {
    await fsp.rm(resolveInside(relOrAbs), { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取缓存。返回 { hit, stale, value, fetchedAt, asOf }。
 * - maxAgeMs <= 0：不判新鲜度，hit=false，但 value 仍可用于降级。
 * - 文件不存在时 value=null。
 */
export async function readCache(rel, maxAgeMs = 0) {
  const entry = await readJson(path.join('cache', rel), null);
  if (!entry) return { hit: false, stale: true, value: null, fetchedAt: null, asOf: null };
  const age = Date.now() - (entry.fetchedAt || 0);
  const fresh = maxAgeMs > 0 && age <= maxAgeMs;
  return {
    hit: fresh,
    stale: !fresh,
    value: entry.payload ?? null,
    fetchedAt: entry.fetchedAt || null,
    asOf: entry.asOf || null,
  };
}

export async function writeCache(rel, payload, asOf = null) {
  return writeJson(path.join('cache', rel), { fetchedAt: Date.now(), asOf: asOf || null, payload });
}

function dateStamp() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

export async function appendLog(level, event, extra = {}) {
  try {
    const file = path.join('logs', `${dateStamp()}.jsonl`);
    const abs = resolveInside(file);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    const line = JSON.stringify({ ts: Date.now(), level, event, ...extra }) + '\n';
    await fsp.appendFile(abs, line, 'utf8');
  } catch {
    // 日志失败不影响主流程
  }
}

export async function readLogs(date, limit = 200) {
  const day = date || dateStamp();
  try {
    const text = await fsp.readFile(resolveInside(path.join('logs', `${day}.jsonl`)), 'utf8');
    const rows = text.trim().split('\n').filter(Boolean).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { raw: l };
      }
    });
    return rows.slice(-limit);
  } catch {
    return [];
  }
}

/** 目录信息（设置页展示用） */
export async function dirInfo() {
  const dir = dataDir();
  let exists = true;
  try {
    await fsp.access(dir);
  } catch {
    exists = false;
  }
  return { dir, exists };
}
