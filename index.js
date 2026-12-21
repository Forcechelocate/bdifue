// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// dsh-hajijin · Host 半端入口
// ============================================================================
// 哈基金：散户场外基金助手。只给建议与操作步骤，不接触真实账户、不下单。
//
// 装配顺序：
//   1) 存储目录（$HAJIJIN_DATA_DIR 或 $DSH_HOME/hajijin）与默认 config.json
//   2) Scheduler（内置定时任务：14:30 盘中快照 / 21:30 收盘作业 / 启动补跑）
//   3) Service（数据源→引擎→模拟盘→复盘 的编排，见 lib/service.mjs）
//   4) HTTP API  /api/hajijin/*（lib/api.mjs，供 UI 用）
//   5) Agent 工具 hajijin_*（lib/tools.mjs，供对话用）
//   6) 独立网页 http://127.0.0.1:5391/（lib/webui.mjs，浏览器直开，不走 DSH 登录闸）
//
// optional peer（@deepseek-ai/schemastery）走 lib/hostdeps.mjs 多路径解析，
// 拿不到就不导出 Config，插件照常激活。
// ============================================================================

import { loadHostDeps } from './lib/hostdeps.mjs';
import { VERSION, DISCLAIMER } from './lib/constants.mjs';
import * as store from './lib/store.mjs';
import * as configApi from './lib/config.mjs';
import * as calendar from './lib/calendar.mjs';
import { createScheduler } from './lib/schedule.mjs';
import { createService } from './lib/service.mjs';
import { createApi } from './lib/api.mjs';
import { createWebUi, DEFAULT_PORT as DEFAULT_WEB_PORT } from './lib/webui.mjs';
import { createToolDefinitions } from './lib/tools.mjs';

export const name = 'hajijin';
export const inject = ['webServer', 'tools'];

export const DEFAULT_PLUGIN_CONFIG = {
  riskTier: 'mid',
  recommendCount: 10,
  scheduleOn: true,
  dataDir: '',
};

// 可选 peer 解析：失败只降级（Config 不导出 / 工具用本地 defineTool）
const hostDeps = await loadHostDeps((message) => {
  try {
    // eslint-disable-next-line no-console
    console.log(message);
  } catch {
    /* 忽略 */
  }
});

const z = hostDeps.z;

export const Config = z
  ? z
      .object({
        riskTier: z.string().default('mid').description('初始风险档位：veryLow / low / mid / midHigh / high'),
        recommendCount: z.number().default(10).description('今日推荐榜默认条数（3~30）'),
        scheduleOn: z.boolean().default(true).description('是否启用插件内置定时任务'),
        dataDir: z.string().default('').description('数据目录（空 = $DSH_HOME/hajijin）'),
      })
      .description('哈基金启动选项（一次性）；用户长期偏好保存在数据目录 config.json，由设置页维护')
  : undefined;

/** 解开 volatile 引用 */
function plain(value) {
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') {
    if (typeof value.get === 'function') return plain(value.get());
    if (value.value !== undefined && Object.keys(value).length <= 3) return plain(value.value);
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = plain(v);
    return out;
  }
  return value;
}

/** 首次运行时把插件启动选项落进用户 config.json（之后以设置页为准） */
async function seedUserConfig(pluginCfg) {
  const existing = await store.readJson('config.json', null);
  if (existing) return;
  const patch = {};
  if (pluginCfg.riskTier) patch.risk = { tier: pluginCfg.riskTier };
  if (pluginCfg.recommendCount) patch.pool = { recommendCount: pluginCfg.recommendCount };
  const cfg = await configApi.loadConfig();
  const next = { ...cfg, ...(patch.risk ? { risk: { ...cfg.risk, ...patch.risk } } : {}) };
  if (patch.pool) next.pool = { ...cfg.pool, ...patch.pool };
  await configApi.saveConfig(next);
}

/**
 * 插件入口。
 * @param {any} ctx Cordis plugin context
 * @param {any} config volatile 配置引用
 */
export async function apply(ctx, config) {
  const pluginCfg = plain(config) || {};
  const log = (level, event, extra = {}) => store.appendLog(level, event, extra).catch(() => {});

  // 数据目录：插件启动选项可以覆盖（环境变量优先级更高）
  if (pluginCfg.dataDir && !process.env.HAJIJIN_DATA_DIR) {
    process.env.HAJIJIN_DATA_DIR = String(pluginCfg.dataDir);
  }
  await store.ensureDirs();
  try {
    await seedUserConfig(pluginCfg);
  } catch (err) {
    await log('warn', 'plugin:seed-config-failed', { error: err.message });
  }

  const scheduler = createScheduler({
    getConfig: () => configApi.loadConfig(),
    isTradingDay: calendar.isTradingDay,
    nextTradingDay: calendar.nextTradingDay,
    runIntraday: () => service.runIntraday(),
    runClose: () => service.runClose(),
    log,
  });

  const service = createService({ scheduler, log });
  const api = createApi(service);

  // --- HTTP API（UI 用） ---
  ctx.effect(
    () => {
      try {
        return ctx.webServer.register({ kind: 'prefix', path: '/api/hajijin', handler: api });
      } catch (err) {
        log('error', 'plugin:api-register-failed', { error: err.message });
        return () => {};
      }
    },
    'hajijin: /api/hajijin'
  );

  // --- Agent 工具（对话用） ---
  ctx.effect(
    () => {
      const disposers = [];
      try {
        for (const definition of createToolDefinitions({ service })) {
          disposers.push(ctx.tools.register(definition));
        }
      } catch (err) {
        log('error', 'plugin:tools-register-failed', { error: err.message });
      }
      return () => {
        for (const dispose of disposers.splice(0)) {
          try {
            dispose();
          } catch {
            /* 忽略单个注销失败 */
          }
        }
      };
    },
    'hajijin: agent tools'
  );

  // --- 独立网页（浏览器直开；端口被占用时自动顺延） ---
  const webPort = Number(process.env.HAJIJIN_WEBUI_PORT || DEFAULT_WEB_PORT) || DEFAULT_WEB_PORT;
  if (process.env.HAJIJIN_WEBUI !== '0') {
    const webui = createWebUi({ service, port: webPort, log });
    ctx.effect(
      () => {
        webui
          .start({ port: webPort })
          .then((used) => {
            const url = webui.url();
            process.env.HAJIJIN_WEBUI_URL = url || '';
            process.env.HAJIJIN_WEBUI_PORT = String(used || webPort);
            log('info', 'webui:ready', { url, port: used }).catch(() => {});
            try {
              ctx.logger?.info?.(`[hajijin] 网页已启动：${url}`);
            } catch {
              /* 忽略 */
            }
          })
          .catch((err) => {
            log('error', 'webui:start-failed', { error: err.message }).catch(() => {});
          });
        return () => {
          webui.stop().catch(() => {});
        };
      },
      'hajijin: standalone web ui'
    );
  }

  // --- 调度器（启动补跑在后台跑，不阻塞插件激活） ---
  if (pluginCfg.scheduleOn !== false) {
    ctx.effect(
      () => {
        try {
          scheduler.start().catch((err) => {
            log('error', 'plugin:scheduler-start-failed', { error: err.message }).catch(() => {});
          });
        } catch (err) {
          log('error', 'plugin:scheduler-start-threw', { error: err.message });
        }
        return () => scheduler.stop();
      },
      'hajijin: scheduler'
    );
  }

  const summary = `[hajijin] v${VERSION} 已激活｜数据目录 ${store.dataDir()}｜schemastery=${Boolean(hostDeps.z)}｜scheduler=${pluginCfg.scheduleOn !== false}`;
  try {
    ctx.logger?.info?.(summary);
  } catch {
    /* 宿主 logger 不可用时忽略 */
  }
  await log('info', 'plugin:activated', {
    version: VERSION,
    dataDir: store.dataDir(),
    hostDeps: { schemastery: Boolean(hostDeps.z), notes: hostDeps.notes },
    scheduleOn: pluginCfg.scheduleOn !== false,
    disclaimer: DISCLAIMER,
  });

  ctx.logger?.info?.(`[hajijin] API: /api/hajijin/health · 工具: hajijin_status/refresh/recommend/fund/pool/plan/paper/review/config`);
}
