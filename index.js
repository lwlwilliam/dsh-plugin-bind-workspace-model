/**
 * 工作区默认模型 —— 宿主半侧。
 *
 * 为每个已注册工作区（Workspace）记录一份默认模型选择
 * （provider + model + 可选 reasoningEffort）。当该工作区里新建会话时，
 * 在 Agent 创建完成、首次请求之前把这份选择写入该会话的
 * `model/selection`，于是新会话默认使用它。
 *
 * 语义边界：
 * - 创建时只影响“新建的、还没有任何模型选择的、未开始的会话”；
 *   已有历史或用户已主动切换过模型的会话一律不动。
 * - 在会话里切换模型或推理强度会回写当前工作区的默认值，
 *   之后该工作区的新会话沿用这份选择。
 *
 * 本模块必须保持自包含：从已安装的 bundle 位置只能解析 Node 内置模块，
 * 因此这里不得出现任何 `@deepseek-ai/*` 导入；宿主服务一律通过
 * `ctx.get('...')` 按名字取得并做防御式校验。
 *
 * 路由（全部经过宿主连接层的身份校验，仅属主浏览器可达）：
 *   GET  /api/dsh-plugin-bind-workspace-model/state?workspaceId=<id> （或旧版 ?path=<abs dir>）
 *   POST /api/dsh-plugin-bind-workspace-model/binding  { workspaceId?, path?, selection|null }
 *
 * @module @local/dsh-plugin-bind-workspace-model
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path'

/* -------------------------------------------------------------------------- */
/* 常量                                                                       */
/* -------------------------------------------------------------------------- */

/** 插件包名；客户端模块加载器 id 与 `dsh.client` 条目名一致。 */
const PLUGIN_ID = '@local/dsh-plugin-bind-workspace-model'
/** 默认数据目录名。保持稳定，不随插件改名迁移，避免已有绑定丢失。 */
const DATA_DIR_NAME = 'workspace-default-model'
/** 绑定文件名。 */
const DATA_FILE_NAME = 'bindings.json'
/** 绑定文件格式版本。 */
const FILE_VERSION = 2
/** 客户端读取/写入的精确 fetch 路由。 */
const ROUTE_STATE = '/api/dsh-plugin-bind-workspace-model/state'
const ROUTE_BINDING = '/api/dsh-plugin-bind-workspace-model/binding'
/** POST 请求体上限：一份选择只有几十字节，64 KiB 足够。 */
const MAX_BODY_BYTES = 64 * 1024

/* -------------------------------------------------------------------------- */
/* 插件入口                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 安装“工作区默认模型”的会话钩子与两条浏览器路由。
 *
 * `connection` 不是必需注入：没有 Web 连接的组合（例如纯 CLI）里
 * 会话创建钩子依然生效，只是浏览器路由不注册。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主插件上下文。
 * @param {object} [config] - patch 行配置，按防御式读取。
 */
export function apply(ctx, config = {}) {
  const runtime = createRuntime(ctx, resolveConfig(config))
  ctx.effect(() => runtime.installHooks(), `${PLUGIN_ID}: workspace default model`)
  ctx.inject(['connection'], (child) => {
    for (const route of runtime.routes) {
      child.effect(() => runtime.registerRoute(route), `${PLUGIN_ID}: ${route.path}`)
    }
  })
  // 数据目录说明文件是尽力而为的副产物：失败只记日志，绝不影响激活。
  runtime.writeDirectoryMarker()
}

/* -------------------------------------------------------------------------- */
/* 配置                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * 规范化 patch 行配置，补全默认值且不抛异常。
 * @param {unknown} raw - Loader 提供的配置值。
 * @returns {{ dataDir: string }}
 */
function resolveConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const dataDir = typeof input.dataDir === 'string' ? input.dataDir.trim() : ''
  return { dataDir: dataDir !== '' ? dataDir : defaultDataDir() }
}

/**
 * 默认数据目录：`$DSH_HOME/workspace-default-model`，其次 `~/.dsh/...`。
 * @returns {string}
 */
function defaultDataDir() {
  const dshHome = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  if (dshHome !== '') return join(dshHome, DATA_DIR_NAME)
  try {
    return join(homedir(), '.dsh', DATA_DIR_NAME)
  } catch {
    return join(process.cwd(), DATA_DIR_NAME)
  }
}

/* -------------------------------------------------------------------------- */
/* 运行时                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * 构造运行时：绑定表读写、工作区解析、模型目录、会话应用和路由。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主插件上下文。
 * @param {{ dataDir: string }} config - 规范化后的配置。
 */
function createRuntime(ctx, config) {
  /** 规范化工作区路径 → 选择。null 表示尚未从磁盘加载。 */
  let bindings = null
  let loadPromise = null
  /** 串行化“改内存 + 落盘”的写链。 */
  let writeChain = Promise.resolve()
  /** 同一类内部错误只告警一次，避免刷屏。 */
  const reported = new Set()

  /** 记录一次被包含的内部失败。 */
  function report(key, error) {
    if (reported.has(key)) return
    reported.add(key)
    try {
      console.warn(`[${PLUGIN_ID}] ${key}: ${errorMessage(error)}`)
    } catch {
      /* 日志失败不影响宿主 */
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 绑定表                                                                 */
  /* ---------------------------------------------------------------------- */

  /** 绑定文件绝对路径。 */
  function dataFile() {
    return join(config.dataDir, DATA_FILE_NAME)
  }

  /**
   * 在数据目录放一份说明文件，告诉用户这个目录是什么、能不能删。
   * 只是尽力而为的副产物：失败只告警，不阻断插件。
   */
  function writeDirectoryMarker() {
    const file = join(config.dataDir, 'README.txt')
    const text = [
      '这是 DeepSeek Harness 插件 @local/dsh-plugin-bind-workspace-model 的数据目录。',
      '',
      `bindings.json 按工作区 id 保存默认模型选择：provider、model、可选 reasoningEffort。`,
      '共享同一目录的多个工作区各自保存默认模型，互不影响。',
      '工作区被删除后，它的绑定会在下一次写入时清理；重新创建的工作区（即使目录相同）需要重新选一次默认模型。',
      '删除 bindings.json 等于清空所有工作区的默认模型；之后新建的会话回到全局默认模型。',
      '卸载插件不会删除本目录，如需彻底清理请手动删除。',
      '',
    ].join('\n')
    Promise.resolve()
      .then(async () => {
        await mkdir(config.dataDir, { recursive: true })
        await writeFile(file, text, 'utf8')
      })
      .catch((error) => report('marker', error))
  }

  /** 懒加载绑定表，首次读取后常驻内存。 */
  async function ensureLoaded() {
    if (bindings !== null) return bindings
    if (loadPromise === null) loadPromise = loadBindings()
    bindings = await loadPromise
    return bindings
  }

  /**
   * 从磁盘读取并校验绑定表；坏文件只告警，不阻断插件。
   *
   * 文件格式 v2 以工作区 id 为键（未注册目录退化为 `path:<规范化路径>`），
   * 这样“删除工作区后再创建同一目录”会得到新的 id，旧的默认模型不会
   * 自动沿用，而是需要重新选择。v1 的“路径 → 选择”记录在读取时迁移。
   * @returns {Promise<Map<string, object>>} 键 → { path, provider, model, reasoningEffort? }
   */
  async function loadBindings() {
    let text
    try {
      text = await readFile(dataFile(), 'utf8')
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return new Map()
      report('load', error)
      return new Map()
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      report('parse', error)
      return new Map()
    }
    const version = typeof parsed?.version === 'number' ? parsed.version : 1
    const raw =
      parsed !== null && typeof parsed === 'object' && parsed.bindings !== null && typeof parsed.bindings === 'object'
        ? parsed.bindings
        : {}
    const map = new Map()
    for (const [key, value] of Object.entries(raw)) {
      if (typeof key !== 'string' || key === '') continue
      const selection = normalizeSelection(value)
      if (selection === null) continue
      if (version >= 2) {
        const path = recordPath(value)
        if (path === null) continue
        map.set(key, bindingRecord(path, selection))
        continue
      }
      // v1：键是规范化绝对路径，迁移到当前注册工作区的 id。
      if (!isAbsolute(key)) continue
      const workspace = await resolveWorkspace(key)
      const path = workspaceDirectory(workspace) ?? resolvePath(key)
      map.set(bindingKey(workspace, path), bindingRecord(path, selection))
    }
    return map
  }

  /**
   * 原子写入整张绑定表：先写临时文件再 rename，避免半截 JSON。
   * @param {Map<string, object>} next - 写入后的完整绑定表。
   */
  async function writeBindings(next) {
    const payload = {
      version: FILE_VERSION,
      bindings: Object.fromEntries([...next.entries()].sort(([a], [b]) => a.localeCompare(b))),
    }
    const file = dataFile()
    const text = `${JSON.stringify(payload, null, 2)}\n`
    await mkdir(dirname(file), { recursive: true })
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temporary, text, 'utf8')
    await rename(temporary, file)
  }

  /** 一条绑定记录：规范化路径 + 选择。 */
  function bindingRecord(path, selection) {
    const record = { path, provider: selection.provider, model: selection.model }
    if (selection.reasoningEffort !== undefined) record.reasoningEffort = selection.reasoningEffort
    return record
  }

  /** 记录里的规范化绝对路径，非法时返回 null。 */
  function recordPath(record) {
    if (record === null || typeof record !== 'object') return null
    return typeof record.path === 'string' && isAbsolute(record.path) ? record.path : null
  }

  /** 绑定表键：已注册工作区用工作区 id，未注册目录退化为 path:<规范化路径>。 */
  function bindingKey(workspace, canonicalPath) {
    if (workspace !== undefined && workspace !== null) {
      const id = workspace.id
      if (typeof id === 'string' && id !== '') return id
      if (typeof id === 'number' && Number.isFinite(id)) return String(id)
    }
    return `path:${canonicalPath}`
  }

  /**
   * 写入前对账：清理已删除工作区的绑定，并把残留的路径键迁移到现存的
   * 工作区 id 上。注册表不可用时保持原样。
   * @param {Map<string, object>} map - 待写入的绑定表。
   * @returns {Promise<Map<string, object>>}
   */
  async function reconcileBindings(map) {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry?.list !== 'function') return map
    let workspaces
    try {
      workspaces = registry.list()
    } catch (error) {
      report('workspace-list', error)
      return map
    }
    if (!Array.isArray(workspaces)) return map
    const ids = new Set()
    for (const workspace of workspaces) {
      const id = workspace?.id
      if (typeof id === 'string' && id !== '') ids.add(id)
      else if (typeof id === 'number' && Number.isFinite(id)) ids.add(String(id))
    }
    const next = new Map()
    for (const [key, record] of map) {
      const selection = normalizeSelection(record)
      if (key.startsWith('path:')) {
        const path = recordPath(record)
        if (path === null || selection === null) continue
        const workspace = await resolveWorkspace(path)
        const directory = workspaceDirectory(workspace) ?? path
        // 0.4+ 一个目录可被多个工作区共用：resolveByPath 取注册表顺序中的第一个。
        next.set(bindingKey(workspace, directory), bindingRecord(directory, selection))
        continue
      }
      if (!ids.has(key)) continue
      // 工作区改过主目录后，同步记录里的路径；键（工作区 id）保持不变。
      const workspace = await resolveWorkspaceById(key)
      const directory = workspaceDirectory(workspace)
      next.set(key, directory !== null && selection !== null ? bindingRecord(directory, selection) : record)
    }
    return next
  }

  /**
   * 保存或清除一份绑定。整段改动排在同一条写链上，读-改-写不会互相覆盖。
   * 写入前先对账，已删除工作区的记录不会留在文件里。
   * @param {string} key - 绑定键（工作区 id 或 path:<路径>）。
   * @param {string} path - 规范化工作区路径（记录里保留，便于迁移与展示）。
   * @param {object|null} selection - 选择，null 表示清除。
   * @returns {Promise<object|null>} 落盘后的选择。
   */
  function mutateBinding(key, path, selection) {
    const task = writeChain.then(async () => {
      const current = await ensureLoaded()
      const next = new Map(current)
      if (selection === null) next.delete(key)
      else next.set(key, bindingRecord(path, selection))
      const reconciled = await reconcileBindings(next)
      await writeBindings(reconciled)
      bindings = reconciled
      return selection
    })
    writeChain = task.catch(() => {})
    return task
  }

  /* ---------------------------------------------------------------------- */
  /* 工作区与选择                                                           */
  /* ---------------------------------------------------------------------- */

  /**
   * 把用户给出的目录解析为已注册工作区；解析失败时返回 undefined。
   * @param {string} path - 目录路径。
   * @returns {Promise<object|undefined>}
   */
  async function resolveWorkspace(path) {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry?.resolveByPath !== 'function') return undefined
    try {
      const workspace = await registry.resolveByPath(path)
      return workspace !== null && typeof workspace === 'object' ? workspace : undefined
    } catch (error) {
      report('workspace-resolve', error)
      return undefined
    }
  }

  /**
   * 按工作区 id 取工作区。0.4 起一个目录不再唯一确定工作区，界面传回的是 id。
   * @param {string} id - 工作区 id。
   * @returns {object|undefined}
   */
  function resolveWorkspaceById(id) {
    if (typeof id !== 'string' || id.trim() === '') return undefined
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined) return undefined
    if (typeof registry.get === 'function') {
      try {
        const workspace = registry.get(id)
        if (workspace !== null && typeof workspace === 'object') return workspace
      } catch (error) {
        report('workspace-get', error)
      }
    }
    if (typeof registry.list === 'function') {
      try {
        const workspaces = registry.list()
        const found = (Array.isArray(workspaces) ? workspaces : []).find(
          (workspace) => String(workspace?.id ?? '') === id,
        )
        if (found !== undefined) return found
      } catch (error) {
        report('workspace-list', error)
      }
    }
    return undefined
  }

  /**
   * 工作区默认环境的主目录。0.4 起 `Workspace.path` 被移除，主目录来自
   * `registry.environments.mainDirectory(workspace.defaultEnvironmentId)`；
   * 更早的版本仍直接暴露 `workspace.path`。
   * @param {object|undefined} workspace - 工作区。
   * @returns {string|null}
   */
  function workspaceDirectory(workspace) {
    if (workspace === null || workspace === undefined) return null
    if (typeof workspace.path === 'string' && isAbsolute(workspace.path)) return workspace.path
    const registry = ctx.get('workspaceRegistry')
    const environments = registry?.environments
    const environmentId = workspace.defaultEnvironmentId
    if (
      environments !== undefined &&
      typeof environments?.mainDirectory === 'function' &&
      typeof environmentId === 'string' &&
      environmentId !== ''
    ) {
      try {
        const directory = environments.mainDirectory(environmentId)
        if (typeof directory === 'string' && isAbsolute(directory)) return directory
      } catch (error) {
        report('workspace-directory', error)
      }
    }
    return null
  }

  /** 注册表是否按会话归属记账（0.4+）。 */
  function hasSessionOwnership() {
    const registry = ctx.get('workspaceRegistry')
    return registry !== undefined && typeof registry?.resolveBySession === 'function'
  }

  /** 会话 id。 */
  function sessionIdOf(session) {
    if (typeof session?.id === 'string' && session.id !== '') return session.id
    const headerId = session?.header?.id
    return typeof headerId === 'string' ? headerId : ''
  }

  /**
   * 会话所属的工作区。0.4 起成员归属不再取决于会话目录：用注册表的
   * `resolveBySession` 查询；更早的版本回退到按会话目录解析。
   * @param {object} session - 会话。
   * @returns {Promise<object|undefined>}
   */
  async function workspaceForSession(session) {
    const registry = ctx.get('workspaceRegistry')
    if (hasSessionOwnership()) {
      const sessionId = sessionIdOf(session)
      if (sessionId === '') return undefined
      try {
        const workspace = registry.resolveBySession(sessionId)
        return workspace !== null && typeof workspace === 'object' ? workspace : undefined
      } catch (error) {
        report('workspace-session', error)
        return undefined
      }
    }
    const cwd = session?.header?.cwd
    if (typeof cwd !== 'string' || cwd === '') return undefined
    return resolveWorkspace(cwd)
  }

  /**
   * 一个已注册工作区的绑定上下文。
   * @param {object} workspace - 工作区。
   * @returns {Promise<{ workspace: object, canonical: string, key: string, selection: object|null }>}
   */
  async function bindingForWorkspace(workspace) {
    const directory = workspaceDirectory(workspace)
    const canonical = directory ?? ''
    const key = bindingKey(workspace, canonical)
    const map = await ensureLoaded()
    let record = map.get(key)
    if (record === undefined && canonical !== '') record = map.get(`path:${canonical}`)
    const selection = record === undefined ? null : normalizeSelection(record)
    const recordFile = record !== undefined ? recordPath(record) : null
    return { workspace, canonical: canonical !== '' ? canonical : recordFile ?? '', key, selection }
  }

  /**
   * 未注册到工作区的目录按路径保存的绑定（历史兼容）。
   * @param {string} requested - 绝对目录路径。
   * @returns {Promise<{ workspace: undefined, canonical: string, key: string, selection: object|null }>}
   */
  async function bindingForDirectory(requested) {
    const canonical = resolvePath(requested)
    const key = `path:${canonical}`
    const map = await ensureLoaded()
    const record = map.get(key)
    const selection = record === undefined ? null : normalizeSelection(record)
    return { workspace: undefined, canonical, key, selection }
  }

  /**
   * 等待工作区归属的新会话。0.4 的 `session.create` 先 await 会话创建
   * （含 `agent/created`），随后才 `workspace.attachSession(sessionId)`；
   * 归属由工作区记录写入后的 `domain/changed` 通知带到这里。
   * @type {Map<string, { agent: object, source: string|undefined, timer: ReturnType<typeof setTimeout>|undefined }>}
   */
  const pendingSessions = new Map()

  /** 移除一个待定会话并清掉它的兜底计时器。 */
  function clearPendingSession(sessionId) {
    const pending = pendingSessions.get(sessionId)
    if (pending === undefined) return
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    pendingSessions.delete(sessionId)
  }

  /** 登记一个等待归属的新会话；15 秒内未归属则丢弃。 */
  function rememberPendingSession(agent, source) {
    const sessionId = sessionIdOf(agent?.session)
    if (sessionId === '') return
    clearPendingSession(sessionId)
    const pending = { agent, source, timer: undefined }
    const timer = setTimeout(() => {
      if (pendingSessions.get(sessionId) === pending) pendingSessions.delete(sessionId)
    }, 15000)
    if (typeof timer?.unref === 'function') timer.unref()
    pending.timer = timer
    pendingSessions.set(sessionId, pending)
  }

  /** 从内存绑定表同步读取某工作区的选择（调用前须已加载）。 */
  function selectionForWorkspace(workspace) {
    if (bindings === null || workspace === undefined || workspace === null) return null
    const directory = workspaceDirectory(workspace)
    const canonical = directory ?? ''
    const key = bindingKey(workspace, canonical)
    let record = bindings.get(key)
    if (record === undefined && canonical !== '') record = bindings.get(`path:${canonical}`)
    return record === undefined ? null : normalizeSelection(record)
  }

  /** 把工作区默认值套用到仍符合条件的待定会话。 */
  function applyPendingSession(pending, workspace) {
    const agent = pending?.agent
    if (agent === undefined || agent === null) return 0
    if (!shouldApplyOnCreate(agent, pending.source)) return 0
    const selection = selectionForWorkspace(workspace)
    if (selection === null) return 0
    const model = agent?.model
    if (model === undefined || typeof model?.select !== 'function') return 0
    model.select(selection)
    return 1
  }

  /**
   * `domain/changed` 钩子：工作区记录写入后，检查刚通过 attachSession
   * 加入某个工作区的待定会话，并在第一次请求前套用该工作区的默认值。
   * @param {{domain?: string, table?: string, operation?: string, key?: string, value?: unknown}} change - 存储域变更。
   */
  function handleDomainChanged(change) {
    try {
      if (pendingSessions.size === 0) return
      if (change?.domain !== 'workspace' || change?.table !== 'workspaces' || change?.operation !== 'put') return
      const record = change.value
      const sessionIds = Array.isArray(record?.sessionIds) ? record.sessionIds : []
      if (sessionIds.length === 0) return
      for (const sessionId of sessionIds) {
        const pending = pendingSessions.get(sessionId)
        if (pending === undefined) continue
        clearPendingSession(sessionId)
        const workspace = resolveWorkspaceById(change.key)
        applyPendingSession(pending, workspace)
      }
    } catch (error) {
      report('domain-changed', error)
    }
  }

  /**
   * 解析一次查询对应的绑定上下文：工作区、规范化路径、绑定键与当前选择。
   * @param {string} requested - 调用方给出的绝对路径。
   * @returns {Promise<{ workspace: object|undefined, canonical: string, key: string, selection: object|null }>}
   */
  async function bindingForPath(requested) {
    const workspace = await resolveWorkspace(requested)
    if (workspace !== undefined) return await bindingForWorkspace(workspace)
    return await bindingForDirectory(requested)
  }

  /** 部署级默认选择（新会话在没有任何选择时实际会用的模型）。 */
  function globalDefaultSelection() {
    const service = ctx.get('agentDefaultModel')
    if (service === undefined || typeof service?.currentSelection !== 'function') return null
    try {
      return normalizeSelection(service.currentSelection())
    } catch (error) {
      report('default-selection', error)
      return null
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 模型目录                                                               */
  /* ---------------------------------------------------------------------- */

  /** 读取当前挂载的全部提供方与模型（含推理强度），供选择器展示。 */
  async function buildCatalog() {
    const llm = ctx.get('llm')
    const empty = { groups: [], failures: [] }
    if (llm === undefined || typeof llm?.listProviders !== 'function' || typeof llm?.listModels !== 'function') {
      return empty
    }
    let providers
    try {
      providers = llm.listProviders()
    } catch (error) {
      report('catalog-providers', error)
      return empty
    }
    const groups = []
    const failures = []
    for (const provider of Array.isArray(providers) ? providers : []) {
      const providerId = typeof provider?.id === 'string' ? provider.id : ''
      if (providerId === '') continue
      const providerName =
        typeof provider?.name === 'string' && provider.name !== '' ? provider.name : providerId
      try {
        const models = await llm.listModels(providerId)
        const entries = []
        for (const model of Array.isArray(models) ? models : []) {
          const entry = await catalogModel(llm, providerId, model)
          if (entry !== null) entries.push(entry)
        }
        if (entries.length > 0) groups.push({ id: providerId, name: providerName, models: entries })
      } catch (error) {
        failures.push({ id: providerId, name: providerName, message: errorMessage(error) })
      }
    }
    return { groups, failures }
  }

  /**
   * 把一个适配器模型整理成浏览器可用的条目；解析失败时保留无推理强度的条目。
   * @param {object} llm - 宿主 LLM 服务。
   * @param {string} providerId - 提供方路由。
   * @param {object} model - 适配器返回的模型信息。
   * @returns {Promise<object|null>}
   */
  async function catalogModel(llm, providerId, model) {
    const modelId = typeof model?.id === 'string' ? model.id : ''
    if (modelId === '') return null
    const entry = {
      id: modelId,
      name: typeof model?.name === 'string' && model.name !== '' ? model.name : modelId,
    }
    if (typeof model?.description === 'string' && model.description !== '') entry.description = model.description
    if (model?.badge !== undefined) {
      const badge = detachedBadge(model.badge)
      if (badge !== undefined) entry.badge = badge
    }
    if (typeof llm.resolveModelInfo !== 'function') return entry
    try {
      const resolved = await llm.resolveModelInfo(providerId, modelId)
      const reasoning = normalizeReasoning(resolved?.reasoning)
      if (reasoning !== null) entry.reasoning = reasoning
    } catch (error) {
      // 单模型元数据解析失败只影响它自己的推理强度，目录继续展示。
      report('model-info', error)
    }
    return entry
  }

  /**
   * 规范化推理强度元数据。
   * @param {object|undefined} reasoning - 适配器返回值。
   * @returns {{efforts: Array<{id: string, name: string, description?: string}>, defaultEffort?: string}|null}
   */
  function normalizeReasoning(reasoning) {
    if (reasoning === null || typeof reasoning !== 'object') return null
    const efforts = []
    for (const effort of Array.isArray(reasoning.efforts) ? reasoning.efforts : []) {
      const id = effort?.id === undefined || effort?.id === null ? '' : String(effort.id)
      if (id === '') continue
      const item = {
        id,
        name: typeof effort?.name === 'string' && effort.name !== '' ? effort.name : id,
      }
      if (typeof effort?.description === 'string' && effort.description !== '') {
        item.description = effort.description
      }
      efforts.push(item)
    }
    if (efforts.length === 0) return null
    const item = { efforts }
    if (reasoning.defaultEffort !== undefined && reasoning.defaultEffort !== null) {
      const defaultEffort = String(reasoning.defaultEffort)
      if (efforts.some((effort) => effort.id === defaultEffort)) item.defaultEffort = defaultEffort
    }
    return item
  }

  /** 选择器角标是契约数据，只保留纯 JSON 字段。 */
  function detachedBadge(badge) {
    if (badge === null || typeof badge !== 'object') return undefined
    if (badge.text === undefined) return undefined
    return { text: badge.text, tone: badge.tone === undefined ? 'neutral' : badge.tone }
  }

  /* ---------------------------------------------------------------------- */
  /* 选择校验                                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * 校验一份选择当前是否可选：提供方已挂载、模型在目录中、推理强度被该模型支持。
   * @param {unknown} input - 请求里的选择。
   * @returns {Promise<{kind: 'ok', selection: object} | {kind: string, message?: string}>}
   */
  async function validateSelection(input) {
    const selection = normalizeSelection(input)
    if (selection === null) return { kind: 'invalid-selection' }
    const llm = ctx.get('llm')
    if (llm === undefined || typeof llm?.listProviders !== 'function' || typeof llm?.listModels !== 'function') {
      return { kind: 'catalog-unavailable' }
    }
    let providers
    try {
      providers = llm.listProviders()
    } catch (error) {
      report('validate-providers', error)
      return { kind: 'catalog-unavailable' }
    }
    if (!(Array.isArray(providers) ? providers : []).some((provider) => provider?.id === selection.provider)) {
      return { kind: 'provider-unavailable' }
    }
    let models
    try {
      models = await llm.listModels(selection.provider)
    } catch (error) {
      report('validate-models', error)
      return { kind: 'catalog-unavailable', message: errorMessage(error) }
    }
    if (!(Array.isArray(models) ? models : []).some((model) => model?.id === selection.model)) {
      return { kind: 'model-unavailable' }
    }
    if (selection.reasoningEffort === undefined) return { kind: 'ok', selection }
    if (typeof llm.resolveModelInfo !== 'function') return { kind: 'catalog-unavailable' }
    let resolved
    try {
      resolved = await llm.resolveModelInfo(selection.provider, selection.model)
    } catch (error) {
      report('validate-model-info', error)
      return { kind: 'catalog-unavailable', message: errorMessage(error) }
    }
    const reasoning = normalizeReasoning(resolved?.reasoning)
    if (reasoning === null) return { kind: 'effort-unavailable' }
    if (!reasoning.efforts.some((effort) => effort.id === selection.reasoningEffort)) {
      return { kind: 'effort-unavailable' }
    }
    return { kind: 'ok', selection }
  }

  /* ---------------------------------------------------------------------- */
  /* 会话应用                                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * 读取会话的模型选择投影视图：`next` 为 null 表示从未记录过选择/请求。
   * @param {object} session - 会话。
   * @returns {{next?: object|null, known: boolean}}
   */
  function recordedSelection(session) {
    const projections = ctx.get('sessionProjections')
    if (projections === undefined || typeof projections?.snapshot !== 'function') return { known: false }
    try {
      const snapshot = projections.snapshot(session)
      const state = snapshot?.values?.modelSelection
      if (state === undefined || state === null || typeof state !== 'object') return { known: false }
      return { known: true, next: state.next === undefined ? null : state.next }
    } catch (error) {
      report('projection', error)
      return { known: false }
    }
  }

  /** 会话是否还没有开始任何一轮（空会话）。 */
  function isBlankSession(session) {
    const agents = ctx.get('agents')
    if (agents === undefined || typeof agents?.turnBoundaryOf !== 'function') return true
    try {
      const boundary = agents.turnBoundaryOf(session)
      if (boundary === null || typeof boundary !== 'object') return true
      if (boundary.openTurnStartSeq !== null && boundary.openTurnStartSeq !== undefined) return false
      return !(typeof boundary.lastTurn === 'number' && boundary.lastTurn !== 0)
    } catch (error) {
      report('turn-boundary', error)
      return true
    }
  }

  /** 只处理顶层普通会话：跳过 subagent、fork、嵌套会话。 */
  function isOrdinaryTopLevelSession(session) {
    const header = session?.header
    if (header === undefined || header === null) return false
    if (header.parentSession !== undefined) return false
    if (header.origin === 'subagent') return false
    if (header.isSeeded === true) return false
    return true
  }

  /**
   * 创建入口是否显式指定了路由：若会话当前可用选择与部署默认不同，
   * 说明创建方显式给了模型，应尊重它而不是套用工作区默认值。
   * @param {object} agent - Agent。
   */
  function hasExplicitRoute(agent) {
    const model = agent?.model
    if (model === undefined || typeof model?.current !== 'function') return false
    let current
    try {
      current = model.current()
    } catch {
      return false
    }
    if (current === undefined || current === null) return false
    const defaults = globalDefaultSelection()
    if (defaults === null) return false
    return !sameSelection(current, defaults)
  }

  /**
   * 刚创建或重新打开的会话是否应该套用工作区默认值。
   *
   * 新会话（source === 'startup'）仍尊重创建方显式指定的路由；但空白会话
   * 被 DSH 当作“新会话”重新打开时（source === 'resume'），工作区默认值应当
   * 生效，否则旧空白会话会一直卡在历史选择上。
   * @param {object} agent - Agent。
   * @param {string|undefined} source - DSH 的会话创建来源。
   * @returns {boolean}
   */
  function shouldApplyOnCreate(agent, source) {
    const session = agent?.session
    if (!isOrdinaryTopLevelSession(session)) return false
    if (!isBlankSession(session)) return false
    if (source === 'resume') return true
    if (hasExplicitRoute(agent)) return false
    const recorded = recordedSelection(session)
    if (recorded.known && recorded.next !== null) return false
    return true
  }

  /**
   * 保存新默认值时，是否应该把还没开始的会话一并改到新默认值。
   *
   * 空白会话里可能带着旧默认值、旧的无推理强度选择，甚至上一轮测试遗留的
   * 选择；DSH 的“新会话”按钮会复用这些空白会话。为了让菜单里保存的工作区
   * 默认值真正可见，保存时统一把该工作区所有未开始的顶层会话切过去。
   * 有历史或已经开始回合的会话仍然不动。
   * @param {object} agent - Agent。
   * @returns {boolean}
   */
  function shouldRetargetLiveSession(agent) {
    const session = agent?.session
    if (!isOrdinaryTopLevelSession(session)) return false
    return isBlankSession(session)
  }

  /**
   * 对某个工作区的活 Agent 应用一份选择。
   * @param {string} key - 绑定键（工作区 id 或 path:<路径>）。
   * @param {object} selection - 要应用的选择。
   * @param {'create'|'retarget'} mode - 创建时应用还是保存后重定向。
   */
  async function applyToLiveSessions(key, selection, mode) {
    const registry = ctx.get('agents')
    if (registry === undefined || typeof registry.list !== 'function') return 0
    let applied = 0
    for (const agent of registry.list()) {
      try {
        const session = agent?.session
        const workspace = await workspaceForSession(session)
        let agentKey
        if (workspace !== undefined) {
          agentKey = bindingKey(workspace, workspaceDirectory(workspace) ?? '')
        } else {
          // 0.4+ 不属于任何工作区的会话不跟随工作区默认值。
          if (hasSessionOwnership()) continue
          const cwd = session?.header?.cwd
          if (typeof cwd !== 'string' || cwd === '') continue
          agentKey = `path:${resolvePath(cwd)}`
        }
        if (agentKey !== key) continue
        const eligible = mode === 'create' ? shouldApplyOnCreate(agent) : shouldRetargetLiveSession(agent)
        if (!eligible) continue
        const model = agent.model
        if (model === undefined || typeof model?.select !== 'function') continue
        model.select(selection)
        applied += 1
      } catch (error) {
        report('apply-live', error)
      }
    }
    return applied
  }

  /**
   * `agent/created` 钩子：新会话在首次请求前套用工作区默认值。
   * 该监听是 serial 模式，宿主会等待我们完成，因此选择一定早于首轮准备。
   * @param {{ agent: object, source: string }} payload - 事件负载。
   */
  async function handleAgentCreated(payload) {
    try {
      const agent = payload?.agent
      if (agent === undefined || agent === null) return
      if (!shouldApplyOnCreate(agent, payload?.source)) return
      const workspace = await workspaceForSession(agent.session)
      let binding
      if (workspace !== undefined) {
        binding = await bindingForWorkspace(workspace)
      } else {
        // 0.4+ 新建会话先触发 agent/created，随后才 attachSession 到工作区；
        // 归属出现时由 domain/changed 套用默认值，这里先登记待定会话。
        if (hasSessionOwnership()) {
          await ensureLoaded()
          rememberPendingSession(agent, payload?.source)
          return
        }
        const cwd = agent.session?.header?.cwd
        if (typeof cwd !== 'string' || cwd === '') return
        binding = await bindingForPath(cwd)
      }
      if (binding.selection === null) return
      const selection = binding.selection
      const model = agent.model
      if (model === undefined || typeof model?.select !== 'function') return
      model.select(selection)
    } catch (error) {
      report('agent-created', error)
    }
  }

  /**
   * `session/event` 钩子：把用户在会话里选中的模型/推理强度回写为工作区默认值。
   * 插件自己套用工作区默认值、或保存后重定向空白会话时也会产生
   * `model/selection`；与当前绑定相等时直接跳过，避免重复写盘。
   * @param {object} session - 产生事件的会话。
   * @param {{type?: string, data?: unknown}} event - 会话事件。
   */
  async function handleSessionEvent(session, event) {
    try {
      if (event?.type === 'turn/start') {
        // 未归属就开轮的会话已经不再是“新空白会话”，不再等待挂接。
        clearPendingSession(sessionIdOf(session))
        return
      }
      if (event?.type !== 'model/selection') return
      if (!isOrdinaryTopLevelSession(session)) return
      const selection = normalizeSelection(event.data)
      if (selection === null) return
      const workspace = await workspaceForSession(session)
      let binding
      if (workspace !== undefined) {
        binding = await bindingForWorkspace(workspace)
      } else {
        // 0.4+ 只把工作区成员的选择回写到该工作区；未归属会话不写入。
        if (hasSessionOwnership()) return
        const cwd = session?.header?.cwd
        if (typeof cwd !== 'string' || cwd === '') return
        binding = await bindingForPath(cwd)
      }
      if (sameSelection(binding.selection, selection)) return
      await mutateBinding(binding.key, binding.canonical, selection)
    } catch (error) {
      report('session-event', error)
    }
  }

  /** `agent/disposed` 钩子：会话离开时忘掉它的待定状态。 */
  function handleAgentDisposed(payload) {
    const sessionId = sessionIdOf(payload?.agent?.session)
    if (sessionId !== '') clearPendingSession(sessionId)
  }

  /** 注册会话创建与模型切换钩子。 */
  function installHooks() {
    const disposers = [
      ctx.on('agent/created', (payload) => handleAgentCreated(payload)),
      ctx.on('agent/disposed', (payload) => handleAgentDisposed(payload)),
      ctx.on('domain/changed', (change) => handleDomainChanged(change)),
      ctx.on('session/event', (session, event) => handleSessionEvent(session, event)),
    ]
    return () => {
      for (const dispose of disposers) {
        try {
          const result = dispose?.()
          if (result !== null && typeof result?.then === 'function') result.catch(() => {})
        } catch {
          /* 卸载期释放失败不影响宿主 */
        }
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 路由                                                                   */
  /* ---------------------------------------------------------------------- */

  /** 注册一条精确 fetch 路由，返回清理函数。 */
  function registerRoute(route) {
    let dispose
    try {
      const connection = ctx.get('connection')
      const registry = connection?.fetch
      if (registry === undefined || typeof registry.register !== 'function') {
        throw new Error('connection fetch registry is unavailable')
      }
      dispose = registry.register({
        path: route.path,
        methods: route.methods,
        requestBody: 'buffered',
        fetch: guardRoute(route.handler),
      })
    } catch (error) {
      report(`route:${route.path}`, error)
      return () => {}
    }
    return () => {
      try {
        const result = dispose?.()
        if (result !== null && typeof result?.then === 'function') result.catch(() => {})
      } catch (error) {
        report(`route-dispose:${route.path}`, error)
      }
    }
  }

  /** 把处理器失败收敛成 500，并让 HEAD 不返回响应体。 */
  function guardRoute(handler) {
    return async (request) => {
      try {
        const response = await handler(request)
        if (request.method !== 'HEAD') return response
        try {
          await response.body?.cancel()
        } catch {
          /* 响应体已被消费 */
        }
        return new Response(null, { status: response.status, headers: response.headers })
      } catch (error) {
        report('route-handler', error)
        return errorResponse(500, 'internal-error', errorMessage(error))
      }
    }
  }

  /**
   * `GET /state?path=`：返回工作区、当前绑定、部署默认值和实时模型目录。
   * @param {Request} request - 路由请求。
   * @returns {Promise<Response>}
   */
  async function handleStateRequest(request) {
    const url = new URL(request.url)
    const requestedId = (url.searchParams.get('workspaceId') ?? '').trim()
    const requested = (url.searchParams.get('path') ?? '').trim()
    let binding
    if (requestedId !== '') {
      const workspace = await resolveWorkspaceById(requestedId)
      if (workspace === undefined) {
        return errorResponse(404, 'workspace-not-found', `workspace ${requestedId} is not registered`)
      }
      binding = await bindingForWorkspace(workspace)
      if (binding.canonical === '' && requested !== '' && isAbsolute(requested)) binding.canonical = requested
    } else {
      if (requested === '' || !isAbsolute(requested)) {
        return errorResponse(400, 'invalid-path', 'workspaceId or an absolute directory path is required')
      }
      binding = await bindingForPath(requested)
    }
    const defaults = globalDefaultSelection()
    return jsonResponse({
      ok: true,
      workspace:
        binding.workspace === undefined
          ? null
          : {
              id: String(binding.workspace.id ?? ''),
              path: binding.canonical,
              title: String(binding.workspace.title ?? ''),
            },
      workspaceId: binding.workspace === undefined ? null : String(binding.workspace.id ?? ''),
      path: binding.canonical,
      binding: binding.selection,
      bindingName: await selectionDisplayName(binding.selection),
      bindingProviderName: providerDisplayName(binding.selection?.provider),
      defaults,
      defaultsName: await selectionDisplayName(defaults),
      catalog: url.searchParams.get('catalog') === '0' ? { groups: [], failures: [] } : await buildCatalog(),
    })
  }

  /**
   * 提供方的显示名（目录里注册的名字）；查不到时退回 id。
   * @param {string|undefined} providerId - 提供方路由。
   * @returns {string|null}
   */
  function providerDisplayName(providerId) {
    if (typeof providerId !== 'string' || providerId === '') return null
    const llm = ctx.get('llm')
    if (llm === undefined || typeof llm?.listProviders !== 'function') return providerId
    try {
      const providers = llm.listProviders()
      const found = (Array.isArray(providers) ? providers : []).find((provider) => provider?.id === providerId)
      return typeof found?.name === 'string' && found.name !== '' ? found.name : providerId
    } catch {
      return providerId
    }
  }

  /**
   * 选择在目录里的显示名（只查 listModels，不解析推理强度）；查不到时退回 id。
   * @param {object|null} selection - 选择。
   * @returns {Promise<string|null>}
   */
  async function selectionDisplayName(selection) {
    if (selection === null || selection === undefined) return null
    const llm = ctx.get('llm')
    if (llm === undefined || typeof llm?.listModels !== 'function') return selection.model
    try {
      const models = await llm.listModels(selection.provider)
      const found = (Array.isArray(models) ? models : []).find((model) => model?.id === selection.model)
      return typeof found?.name === 'string' && found.name !== '' ? found.name : selection.model
    } catch {
      return selection.model
    }
  }

  /**
   * `POST /binding`：保存或清除一份工作区默认模型，并把新默认值同步给
   * 尚未开始的空会话（用户自己切换过的会话保持不动）。
   * @param {Request} request - 路由请求。
   * @returns {Promise<Response>}
   */
  async function handleBindingRequest(request) {
    const body = await readJsonBody(request)
    if (body === null) return errorResponse(400, 'invalid-body', 'request body must be a JSON object')
    const requestedId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    const requested = typeof body.path === 'string' ? body.path.trim() : ''
    let binding
    if (requestedId !== '') {
      const workspace = await resolveWorkspaceById(requestedId)
      if (workspace === undefined) {
        return errorResponse(404, 'workspace-not-found', `workspace ${requestedId} is not registered`)
      }
      binding = await bindingForWorkspace(workspace)
      if (binding.canonical === '' && requested !== '' && isAbsolute(requested)) binding.canonical = requested
    } else {
      if (requested === '' || !isAbsolute(requested)) {
        return errorResponse(400, 'invalid-path', 'workspaceId or an absolute directory path is required')
      }
      binding = await bindingForPath(requested)
    }
    let selection = null
    if (body.selection !== null && body.selection !== undefined) {
      const verdict = await validateSelection(body.selection)
      if (verdict.kind !== 'ok') {
        return errorResponse(400, verdict.kind, verdict.message ?? verdict.kind)
      }
      selection = verdict.selection
    }
    try {
      await mutateBinding(binding.key, binding.canonical, selection)
    } catch (error) {
      report('persist', error)
      return errorResponse(500, 'persist-failed', errorMessage(error))
    }
    let applied = 0
    if (selection !== null) {
      applied = await applyToLiveSessions(binding.key, selection, 'retarget')
    }
    return jsonResponse({ ok: true, path: binding.canonical, binding: selection, applied: { sessions: applied } })
  }

  return {
    routes: [
      { path: ROUTE_STATE, methods: ['GET', 'HEAD'], handler: handleStateRequest },
      { path: ROUTE_BINDING, methods: ['POST'], handler: handleBindingRequest },
    ],
    registerRoute,
    installHooks,
    handleAgentCreated,
    handleSessionEvent,
    handleDomainChanged,
    writeDirectoryMarker,
  }
}

/* -------------------------------------------------------------------------- */
/* 纯工具                                                                     */
/* -------------------------------------------------------------------------- */

/** 把任意输入规范化为选择；非法输入返回 null。 */
function normalizeSelection(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (provider === '' || model === '') return null
  const selection = { provider, model }
  const effort = typeof value.reasoningEffort === 'string' ? value.reasoningEffort.trim() : ''
  if (effort !== '') selection.reasoningEffort = effort
  return selection
}

/** 两份选择是否完全一致（含推理强度缺省语义）。 */
function sameSelection(left, right) {
  if (left === null || right === null || left === undefined || right === undefined) return left === right
  if (left.provider !== right.provider || left.model !== right.model) return false
  const leftEffort = left.reasoningEffort === undefined ? '' : String(left.reasoningEffort)
  const rightEffort = right.reasoningEffort === undefined ? '' : String(right.reasoningEffort)
  return leftEffort === rightEffort
}

/** 读取 JSON 请求体；非对象、非 JSON、超限都返回 null。 */
async function readJsonBody(request) {
  let text
  try {
    text = await request.text()
  } catch {
    return null
  }
  if (typeof text !== 'string' || text.length > MAX_BODY_BYTES) return null
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** JSON 成功应答。 */
function jsonResponse(value, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders },
  })
}

/** JSON 失败应答。 */
function errorResponse(status, code, message) {
  return jsonResponse({ ok: false, error: code, message: message === undefined ? code : String(message) }, status)
}

/** 统一错误文本。 */
function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/** 读取 Node 错误码。 */
function errorCode(error) {
  if (error !== null && typeof error === 'object' && typeof error.code === 'string') return error.code
  return ''
}
