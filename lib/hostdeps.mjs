// dsh-hajijin · 宿主依赖解析（可选 peer 的降级加载器）
//
// 为什么需要它：
//   - @deepseek-ai/schemastery 与 @deepseek-ai/dsh-tools 是可选 peer。插件被
//     plugin_manager 以 link 方式装进 profile 时，模块实际位于工作区，
//     Node 从工作区向上找不到 profile 的 node_modules，裸 import 会直接失败。
//   - 一旦 index.js 顶层裸 import 失败，整条插件都不会激活（fishbot 的教训）。
//     所以这里只用动态 import + 多路径探测；拿不到就降级，插件照常激活。
//
// 探测顺序：
//   1. 环境变量 DSH_HOST_MODULES（若宿主提供）
//   2. 环境变量 DSH_PROFILE_DIR 下的 node_modules
//   3. $DSH_HOME/profiles/*/node_modules
//   4. 本包自带的 node_modules（本地开发兜底）
//   5. bare import（宿主解析器支持时）
//
// 全部失败 → z = null，defineTool = 本地校验版；loadHostDeps() 永不抛异常。

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.dirname(HERE)

const SCHEMASTERy_NAME = null // 占位，见下方常量
export const SCHEMASTERy_PACKAGE = '@deepseek-ai/schemastery'
export const TOOLS_PACKAGE = '@deepseek-ai/dsh-tools'

/** 本机 DSH 家目录（默认 ~/.dsh，可用 DSH_HOME 覆盖）。 */
export function dshHome() {
  return process.env.DSH_HOME || path.join(homedir(), '.dsh')
}

/** 候选 node_modules 根目录（去重、保持优先级）。 */
export function candidateRoots() {
  const roots = []
  const push = (p) => {
    if (!p) return
    const resolved = path.resolve(p)
    if (!roots.includes(resolved)) roots.push(resolved)
  }

  if (process.env.DSH_HOST_MODULES) push(process.env.DSH_HOST_MODULES)
  if (process.env.DSH_PROFILE_DIR) push(path.join(path.resolve(process.env.DSH_PROFILE_DIR), 'node_modules'))

  try {
    const profiles = path.join(dshHome(), 'profiles')
    for (const name of readdirSync(profiles)) push(path.join(profiles, name, 'node_modules'))
  } catch {
    // profiles 目录不存在时忽略
  }

  push(path.join(PACKAGE_ROOT, 'node_modules'))
  return roots
}

/**
 * 由 node_modules 根目录 + 包名推出包的 ESM 入口 file:// URL。
 * 只读 package.json 的 exports['.'] / module / main，不做完整 resolve。
 * @returns {string|null}
 */
export function entryUrlFor(root, packageName) {
  const packageDir = path.join(root, ...packageName.split('/'))
  const manifestPath = path.join(packageDir, 'package.json')
  if (!existsSync(manifestPath)) return null

  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return null
  }

  const dot = manifest.exports && manifest.exports['.']
  let relative = null
  if (typeof dot === 'string') relative = dot
  else if (dot && typeof dot === 'object') relative = dot.import || dot.default || dot.module || dot.require
  if (!relative) relative = manifest.module || manifest.main
  if (!relative) return null

  return pathToFileURL(path.join(packageDir, relative)).href
}

/** 动态 import 一个包：先多路径探测，最后裸 import 兜底；失败返回 null 并记 notes。 */
async function importPackage(packageName, notes) {
  for (const root of candidateRoots()) {
    const url = entryUrlFor(root, packageName)
    if (!url) continue
    try {
      return await import(url)
    } catch (error) {
      notes.push(`import ${packageName} from ${root} 失败: ${shortError(error)}`)
    }
  }

  try {
    return await import(packageName)
  } catch (error) {
    notes.push(`bare import ${packageName} 失败: ${shortError(error)}`)
  }
  return null
}

function shortError(error) {
  if (!error) return 'unknown'
  const message = String(error.message || error)
  return message.length > 200 ? `${message.slice(0, 197)}...` : message
}

/** @deepseek-ai/schemastery 的默认导出就是 Schema 工厂函数。 */
function normalizeSchema(module) {
  if (!module) return null
  const candidate = module.default ?? module.Schema
  return typeof candidate === 'function' ? candidate : null
}

/**
 * 本地 defineTool 兜底（与 dsh-tools 的约束保持一致：object schema 必须显式
 * 写 additionalProperties，避免参数被静默丢弃）。返回原 options，不做副作用。
 */
export function localDefineTool(options) {
  const parameters = options && typeof options === 'object' ? options.parameters : null
  if (
    parameters &&
    typeof parameters === 'object' &&
    parameters.type === 'object' &&
    parameters.properties &&
    typeof parameters.properties === 'object' &&
    parameters.additionalProperties === undefined
  ) {
    const name = options && options.name ? options.name : '(unnamed)'
    throw new Error(`defineTool: object schema for "${name}" must set additionalProperties`)
  }
  return options
}

/**
 * 载入宿主依赖。任何一项拿不到都只降级，不抛异常。
 * @param {(message: string) => void} [log] 可选的日志函数（宿主 logger / console）
 * @returns {Promise<{ z: any|null, defineTool: (options: any) => any, notes: string[] }>}
 */
export async function loadHostDeps(log) {
  const notes = []

  const schemaModule = await importPackage(SCHEMASTERy_PACKAGE, notes)
  const z = normalizeSchema(schemaModule)

  const toolsModule = await importPackage(TOOLS_PACKAGE, notes)
  const defineTool =
    toolsModule && typeof toolsModule.defineTool === 'function' ? toolsModule.defineTool : localDefineTool

  if (!z) notes.push('schemastery 不可用：不导出 Config，插件仍照常激活')
  if (defineTool === localDefineTool) notes.push('dsh-tools 不可用：defineTool 使用本地校验兜底')

  if (typeof log === 'function') {
    for (const note of notes) log(`dsh-hajijin hostdeps: ${note}`)
  }

  return { z, defineTool, notes }
}
