#!/usr/bin/env node
// 哈基金 · 独立网页启动器（不依赖 DSH 进程）
//
//   node tools/serve-webui.mjs                 # 默认 127.0.0.1:5391
//   node tools/serve-webui.mjs --port 5391 --open
//   HAJIJIN_WEBUI_PORT=5395 node tools/serve-webui.mjs
//
// 页面读到的是插件同一份数据目录（$DSH_HOME/hajijin），
// 和 DSH 里的哈基金面板、hajijin_* 工具共享数据，不会各存一份。

import { execFile } from 'node:child_process';
import { createService } from '../lib/service.mjs';
import { createScheduler } from '../lib/schedule.mjs';
import { createWebUi, DEFAULT_PORT } from '../lib/webui.mjs';
import * as configApi from '../lib/config.mjs';
import * as calendar from '../lib/calendar.mjs';
import * as store from '../lib/store.mjs';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return fallback;
}

const hasFlag = (name) => process.argv.includes(`--${name}`);
const port = Number(arg('port', process.env.HAJIJIN_WEBUI_PORT || DEFAULT_PORT)) || DEFAULT_PORT;
const log = (level, event, extra = {}) => store.appendLog(level, event, extra).catch(() => {});

// 本脚本不启动调度器：它只提供读接口 + 记账，定时任务仍归 DSH 里的插件进程。
let service = null;
const scheduler = createScheduler({
  getConfig: () => configApi.loadConfig(),
  isTradingDay: calendar.isTradingDay,
  nextTradingDay: calendar.nextTradingDay,
  runIntraday: () => service.runIntraday(),
  runClose: () => service.runClose(),
  log,
});

service = createService({ scheduler, log });

const webui = createWebUi({ service, port, log });

function openUrl(url) {
  execFile('open', [url], () => {});
}

// 已经有实例在跑？直接打开它，避免重复起服务（插件进程里可能已经起了一个）
async function findRunning(base) {
  for (let i = 0; i < 10; i += 1) {
    const p = base + i;
    try {
      const res = await fetch(`http://127.0.0.1:${p}/healthz`, { signal: AbortSignal.timeout(700) });
      if (!res.ok) continue;
      const body = await res.json();
      if (body && body.ok === true && typeof body.version === 'string') return `http://127.0.0.1:${p}/`;
    } catch {
      /* 端口没人 */
    }
  }
  return null;
}

if (!hasFlag('force')) {
  const running = await findRunning(port);
  if (running) {
    console.log(`[hajijin] 已有实例在跑：${running}`);
    if (hasFlag('open')) openUrl(running + '#mirror');
    process.exit(0);
  }
}

await store.ensureDirs().catch(() => {});
const used = await webui.start({ port });
const url = webui.url();
process.env.HAJIJIN_WEBUI_URL = url;
process.env.HAJIJIN_WEBUI_PORT = String(webui.port);

console.log(`[hajijin] 哈基金网页已启动：${url}`);
console.log(`[hajijin] 数据目录：${store.dataDir()}`);
console.log('[hajijin] 按 Ctrl+C 停止');

if (hasFlag('open')) openUrl(url + '#mirror');

const shutdown = async () => {
  await webui.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
