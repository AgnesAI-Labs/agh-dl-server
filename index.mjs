// AGH 社区插件：下载队列（上游 download-server 的 AGH 转换）。
//
// 上游是一个宿主插件：把分段 HTTP 下载、断点续传、aria2 逃生舱与 BT 引擎
// 包成七个 `download_*` 工具，任务记录交给宿主的 storageDomain 服务、
// 写盘授权交给宿主的 sandboxPolicy 服务、系统提示播报交给 systemPrompt。
//
// 社区插件面（ctx.tools）能表达工具本身，但拿不到那三个宿主服务，因此这里
// 在插件内补齐等价的本地实现：
//   - storageDomain -> lib/store.js（per-record JSON，AGH_DL_DATA_DIR / AGH_HOME）
//   - sandboxPolicy -> 本文件的 localPolicy（AGH_DL_ACCESS_MODE / AGH_DL_WRITABLE_ROOTS）
//   - systemPrompt  -> 无对应面，跳过播报（工具描述里自带使用说明）
//
// 工具定义（参数、描述、行为）保持上游原样；只为 AGH 契约换外层形状：
// TypeBox 参数、四条 meta 布尔、以及 { content: [{ type: 'text', text }] } 结果。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply as upstreamApply } from './lib/index.js'
import { openDomain } from './lib/store.js'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const here = path.dirname(fileURLToPath(import.meta.url))

/** 参数类型映射：上游用普通 JSON Schema，AGH 需要 TypeBox 形状。 */
const KIND_BY_TYPE = {
  object: 'Object',
  array: 'Array',
  string: 'String',
  integer: 'Integer',
  number: 'Number',
  boolean: 'Boolean',
}

function toTypeBox(schema) {
  if (!schema || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) return schema.map(toTypeBox)
  const out = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = {}
      for (const [name, sub] of Object.entries(value)) out.properties[name] = toTypeBox(sub)
    } else if (key === 'items') {
      out.items = toTypeBox(value)
    } else if (key === 'additionalProperties' && value && typeof value === 'object') {
      out.additionalProperties = toTypeBox(value)
    } else if (key === 'enum' || key === 'required' || key === 'description' || key === 'minimum' ||
      key === 'maximum' || key === 'minItems' || key === 'default') {
      out[key] = Array.isArray(value) ? [...value] : value
    }
  }
  const kind = KIND_BY_TYPE[schema.type]
  if (kind) {
    out[Kind] = kind
    out.type = schema.type
  }
  return out
}

/** 跨系统读写：下载既读远端也写本地，队列状态对所有会话可见。 */
const QUEUE_META = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true }
const STATUS_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
/** 只有 scope "all" 会删掉已下载的文件，因此标记为破坏性。 */
const CLEANUP_META = { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false }

const META_BY_TOOL = {
  download_status: STATUS_META,
  download_cleanup: CLEANUP_META,
}

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true }
}

function logToStderr(level, message) {
  if (process.env.AGH_DL_DEBUG === '1' || level === 'warn' || level === 'error') {
    console.error(`[agh-dl-server] ${message}`)
  }
}

/**
 * 写盘授权：上游读宿主 sandboxPolicy，这里按插件配置/环境变量判定。
 *
 * 默认 `danger-full-access`，因为插件进程本身已经以宿主用户的权限运行，
 * 下载目标由调用方显式给出。设 AGH_DL_ACCESS_MODE=workspace-write 可把写入
 * 限制在 AGH_DL_WRITABLE_ROOTS（逗号分隔，默认进程工作目录）之内。
 */
function localPolicy() {
  const mode = process.env.AGH_DL_ACCESS_MODE?.trim() || 'danger-full-access'
  const extra = (process.env.AGH_DL_WRITABLE_ROOTS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  return {
    mode,
    workspaceRoot: process.env.AGH_DL_WORKSPACE_ROOT?.trim() || process.cwd(),
    additionalWritableRoots: extra,
    resolve() {
      return {
        mode,
        workspaceRoot: process.env.AGH_DL_WORKSPACE_ROOT?.trim() || process.cwd(),
        additionalWritableRoots: extra,
      }
    },
  }
}

/**
 * 一次工具调用看到的会话身份。AGH 的工具 execute 不承诺 agent 对象，所以
 * 用一个稳定的本地会话 id，避免每个调用都算作不同 owner 而互相拒绝操作。
 */
function localSession() {
  const id = process.env.AGH_DL_SESSION_ID?.trim() || 'agh-local'
  return { id, sessionId: id, workspaceId: process.env.AGH_DL_WORKSPACE_ROOT?.trim() || process.cwd() }
}

async function apply(ctx) {
  const disposers = []
  const session = localSession()
  const policy = localPolicy()
  const tools = []

  const registry = {
    register(definition) {
      const meta = { ...(META_BY_TOOL[definition.name] ?? QUEUE_META) }
      const dispose = ctx.tools.register({
        name: definition.name,
        description: definition.description,
        parameters: toTypeBox(definition.parameters),
        meta,
        async execute(args) {
          const input = args !== null && typeof args === 'object' ? args : {}
          const exec = { agent: { sessionId: session.id, workspaceId: session.workspaceId, session } }
          try {
            const result = await definition.execute(input, exec)
            const body = JSON.stringify(result ?? null, null, 2)
            return result && result.ok === false ? failure(body) : text(body)
          } catch (error) {
            return failure(
              JSON.stringify(
                { ok: false, code: error?.code ?? 'internal', message: String(error?.message ?? error) },
                null,
                2,
              ),
            )
          }
        },
      })
      tools.push(definition.name)
      return dispose
    },
  }

  // 宿主上下文的最小替身：上游 apply 只需要这几个面。
  const hostCtx = {
    storageDomain: {
      open: (definition) => openDomain(definition),
    },
    sessions: {
      get: (id) => ({ id, sessionId: id, workspaceId: session.workspaceId }),
    },
    sandboxPolicy: policy,
    tools: registry,
    inject(deps, callback) {
      const list = Array.isArray(deps) ? deps : [deps]
      for (const dep of list) {
        if (dep === 'tools') callback({ tools: registry, sandboxPolicy: policy })
      }
    },
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
  }

  try {
    const outer = await upstreamApply(hostCtx, readConfig(ctx))
    if (typeof outer === 'function') disposers.push(outer)
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try {
        await dispose()
      } catch {
        /* 卸载失败不掩盖原始错误 */
      }
    }
    throw error
  }

  logToStderr('info', `ready (tools: ${tools.join(', ')})`)

  return async () => {
    for (const dispose of disposers.reverse()) {
      try {
        await dispose()
      } catch {
        /* 单个清理失败不影响其余 */
      }
    }
  }
}

/**
 * 插件配置来自 `agh plugins config set` 的第二个参数；上游的 zod 校验会拒绝
 * 未知键，所以只透传真属于上游的键，其余忽略（宿主自己的元数据不属于配置）。
 */
function readConfig(ctx) {
  let raw = {}
  try {
    raw = ctx?.config ?? {}
  } catch {
    raw = {}
  }
  if (!raw || typeof raw !== 'object') return {}
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'name' || key === 'enabled' || key === 'version' || key === 'package') continue
    out[key] = value
  }
  return out
}

export const main = {
  name: 'agh-dl-server',
  inject: ['tools'],
  apply,
}

export default main

// 供本地检查使用，确保包内文件路径在打包后仍然可解析。
export const packageRoot = here

export { apply }

// 保持 fs 引用，避免 tree-shaking 后的空 import 让打包工具误删路径依赖。
void fs
