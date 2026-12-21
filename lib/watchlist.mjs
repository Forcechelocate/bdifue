// 哈基金 · 自选跟踪
// ============================================================================
// 用户手动加入的基金（不参与推荐评分），每天随收盘作业刷新净值，
// 页面展示「加入至今」收益率与近 20/60 日表现。
//
// 文件：<dataDir>/watchlist.json
//   [{ code, name, note, addedAt, addNav, addNavDate }]
//   addNav 存的是加入时的复权净值（adjNav），分红再投口径与收益计算一致。
// ============================================================================

import { readJson, writeJson } from './store.mjs';

const REL = 'watchlist.json';
const MAX_ITEMS = 200;

export function isValidCode(code) {
  return /^\d{6}$/.test(String(code == null ? '' : code).trim());
}

function normalize(row) {
  const code = String(row.code).trim();
  return {
    code,
    name: row.name ? String(row.name).slice(0, 80) : '',
    note: row.note ? String(row.note).slice(0, 120) : '',
    addedAt: Number(row.addedAt) || Date.now(),
    addNav: row.addNav == null || !Number.isFinite(Number(row.addNav)) ? null : Number(row.addNav),
    addNavDate: row.addNavDate ? String(row.addNavDate) : null,
  };
}

export async function load() {
  const rows = await readJson(REL, []);
  if (!Array.isArray(rows)) return [];
  return rows.filter((r) => r && isValidCode(r.code)).map(normalize);
}

export async function save(rows) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && isValidCode(r.code)).map(normalize) : [];
  await writeJson(REL, list);
  return list;
}

/**
 * 加入自选（重复加入不报错，返回 added:false）。
 * @param {{code:string, name?:string, note?:string, nav?:number|null, navDate?:string|null, now?:number}} input
 */
export async function add(input = {}) {
  const code = String(input.code == null ? '' : input.code).trim();
  if (!isValidCode(code)) {
    const err = new Error('基金代码必须是 6 位数字');
    err.code = 'WATCHLIST_INVALID_CODE';
    err.status = 400;
    throw err;
  }
  const rows = await load();
  const existing = rows.find((r) => r.code === code);
  if (existing) return { added: false, item: existing, rows };

  if (rows.length >= MAX_ITEMS) {
    const err = new Error(`自选最多 ${MAX_ITEMS} 只`);
    err.code = 'WATCHLIST_FULL';
    err.status = 400;
    throw err;
  }

  const nav = input.nav == null ? null : Number(input.nav);
  const item = normalize({
    code,
    name: input.name,
    note: input.note,
    addedAt: input.now || Date.now(),
    addNav: Number.isFinite(nav) && nav > 0 ? nav : null,
    addNavDate: input.navDate || null,
  });
  rows.unshift(item);
  await save(rows);
  return { added: true, item, rows };
}

export async function remove(code) {
  const target = String(code == null ? '' : code).trim();
  const rows = await load();
  const next = rows.filter((r) => r.code !== target);
  if (next.length === rows.length) return { removed: false, rows };
  await save(next);
  return { removed: true, rows: next };
}

/** 回填缺失的加入净值（老数据或当时取数失败） */
export async function backfill(updates = {}) {
  const rows = await load();
  let changed = false;
  for (const row of rows) {
    const nav = updates[row.code];
    if (row.addNav == null && Number.isFinite(nav) && nav > 0) {
      row.addNav = nav;
      changed = true;
    }
  }
  if (changed) await save(rows);
  return rows;
}

export default { load, save, add, remove, backfill, isValidCode };
