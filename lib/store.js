// 本地持久化：替代上游依赖的宿主 storageDomain 服务。
//
// 上游把任务记录交给 宿主的 `storageDomain` 服务（独立的 npm 包）做
// 按记录落盘。社区插件没有那个服务，所以这里用同一套表 API 在本地实现：
//   table('jobs')  -> { entries(), get(key), put(key, record), delete(key) }
//   global         -> { get(), set(value) }
//
// 布局与上游一致：per-record，一条坏记录不会让整个队列读不出来
// （解析失败的文档改名为 *.corrupt 后跳过）。根目录用 AGH_DL_DATA_DIR 覆盖，
// 默认在 AGH_HOME（或 ~/.agh）下的 dl-jobs/。

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const KEY_RE = /^[a-zA-Z0-9_-]+$/

function defaultRoot() {
  const base = process.env.AGH_DL_DATA_DIR?.trim()
  if (base) return path.resolve(base)
  const home = process.env.AGH_HOME?.trim() || path.join(os.homedir(), '.agh')
  return path.join(home, 'dl-jobs')
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    try {
      fs.renameSync(file, `${file}.corrupt`)
    } catch {
      /* 备份失败不该让启动失败 */
    }
    return undefined
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value))
  fs.renameSync(tmp, file)
}

class FileTable {
  constructor(dir) {
    this.dir = dir
    fs.mkdirSync(dir, { recursive: true })
  }

  #file(key) {
    if (!KEY_RE.test(String(key))) throw new Error(`invalid record key "${key}"`)
    return path.join(this.dir, `${key}.json`)
  }

  entries() {
    const out = new Map()
    let names = []
    try {
      names = fs.readdirSync(this.dir)
    } catch {
      return out
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const key = name.slice(0, -'.json'.length)
      const record = readJson(path.join(this.dir, name))
      if (record && typeof record === 'object') out.set(key, record)
    }
    return out
  }

  get(key) {
    return readJson(this.#file(key))
  }

  async put(key, record) {
    writeJson(this.#file(key), record)
    return record
  }

  async delete(key) {
    try {
      fs.rmSync(this.#file(key))
      return true
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw error
    }
  }

  keys() {
    return [...this.entries().keys()]
  }
}

class FileGlobal {
  constructor(file, initial) {
    this.file = file
    this.initial = initial
  }

  get() {
    const value = readJson(this.file)
    return value && typeof value === 'object' ? value : { ...this.initial }
  }

  async set(value) {
    writeJson(this.file, value)
    return value
  }
}

/** 上游的 domain 定义函数：本地实现只保留元数据，落盘位置统一由 open 决定。 */
export const defineDomain = (definition) => definition
export const domainTable = (schema) => schema

export class LocalDomain {
  constructor(definition, root) {
    this.definition = definition
    this.root = root
    this.closed = false
    this.tables = new Map()
    this.globalStore = new FileGlobal(path.join(root, 'global.json'), definition?.global?.initial ?? {})
  }

  table(name) {
    if (!this.tables.has(name)) this.tables.set(name, new FileTable(path.join(this.root, name)))
    return this.tables.get(name)
  }

  get global() {
    return this.globalStore
  }

  async close() {
    this.closed = true
  }
}

/**
 * 打开一个本地域。签名与宿主服务一致，便于 `hostCtx.storageDomain.open(...)`
 * 直接转进来。
 * @param {any} definition
 * @param {{ root?: string }} [options]
 */
export async function openDomain(definition, options = {}) {
  const root = options.root ? path.resolve(options.root) : defaultRoot()
  fs.mkdirSync(root, { recursive: true })
  return new LocalDomain(definition, root)
}
