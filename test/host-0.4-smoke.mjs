#!/usr/bin/env node
/**
 * 宿主半侧冒烟测试（DSH 0.4.0-alpha.1 的 Workspace 环境模型）。
 *
 * 与 host-smoke.mjs（旧版按 `workspace.path` 的形态）互补，这里用 0.4 的
 * 真实形状：工作区不再有 `path`，主目录从
 * `registry.environments.mainDirectory(defaultEnvironmentId)` 读取，
 * 会话归属由 `registry.resolveBySession(sessionId)` 决定。
 *
 * 覆盖：
 * - 同一主目录下的多个工作区按 id 各自保存默认模型；
 * - 工作区拥有多个目录时，会话在非主目录也能拿到所属工作区的默认值；
 * - 不属于任何工作区的会话（即使目录与工作区相同）不套用工作区默认值；
 * - 会话内切换模型回写到它所属的工作区（而不是按目录猜测）；
 * - 工作区修改主目录后，绑定记录里的路径随下次写入更新，键与选择不变；
 * - 未知 workspaceId 返回 workspace-not-found，不误写别的绑定。
 *
 * 运行：node test/host-0.4-smoke.mjs
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const root = await mkdtemp(join(tmpdir(), 'dsh-wbm-0-4-'))
process.env.DSH_HOME = root

const SHARED = '/work/shared'
const EXTRA = '/work/extra'
const GAMMA = '/work/gamma'
const EDITED = '/work/edited'

/** 工作区环境 → 主目录；0.4 的真实来源是 registry.environments.mainDirectory。 */
const environmentDirs = new Map([
  ['env-a', SHARED],
  ['env-b', SHARED],
  ['env-c', GAMMA],
])

/** 0.4 工作区实体：没有 path，只有 defaultEnvironmentId / sessionIds 等。 */
const workspaces = [
  {
    id: 'ws-a',
    defaultEnvironmentId: 'env-a',
    title: 'Alpha',
    sessionIds: ['s-a1', 's-a2'],
  },
  {
    id: 'ws-b',
    defaultEnvironmentId: 'env-b',
    title: 'Beta',
    sessionIds: ['s-b1'],
  },
  {
    id: 'ws-c',
    defaultEnvironmentId: 'env-c',
    title: 'Gamma',
    sessionIds: [],
  },
]

/** 会话 id → 归属工作区；resolveBySession 先查它，再查工作区的 sessionIds。 */
const sessionOwners = new Map([
  ['s-a1', 'ws-a'],
  ['s-a2', 'ws-a'],
  ['s-b1', 'ws-b'],
])

function workspaceById(id) {
  return workspaces.find((workspace) => workspace.id === id)
}

const legacyBinding = { provider: 'opencode-go', model: 'glm-5.3' }
const bindingA = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
const bindingB = { provider: 'deepseek', model: 'deepseek-chat' }
const deploymentDefault = bindingA

// 升级前数据格式：v1 按规范化路径保存；0.4 下读取时按工作区主目录迁移到 id。
await mkdir(join(root, 'workspace-default-model'), { recursive: true })
await writeFile(
  join(root, 'workspace-default-model', 'bindings.json'),
  JSON.stringify({ version: 1, bindings: { [GAMMA]: legacyBinding } }, null, 2),
  'utf8',
)

const liveAgents = []
const routes = []

const services = {
  connection: {
    fetch: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  },
  workspaceRegistry: {
    environments: {
      mainDirectory(id) {
        const directory = environmentDirs.get(id)
        if (directory === undefined) throw new Error(`unknown environment ${id}`)
        return directory
      },
    },
    list() {
      return workspaces
    },
    get(id) {
      return workspaceById(id)
    },
    async resolveByPath(path) {
      // 0.4：多个工作区可以共用一个主目录，返回注册表顺序中的第一个。
      const expected = path
      return workspaces.find((workspace) => environmentDirs.get(workspace.defaultEnvironmentId) === expected)
    },
    resolveBySession(sessionId) {
      const owner = sessionOwners.get(sessionId)
      if (owner !== undefined) return workspaceById(owner)
      return workspaces.find((workspace) => workspace.sessionIds.includes(sessionId))
    },
  },
  llm: {
    listProviders() {
      return [
        { id: 'opencode-go', name: 'OpenCode Go' },
        { id: 'deepseek', name: 'DeepSeek' },
      ]
    },
    async listModels(provider) {
      if (provider === 'deepseek') return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }]
      return [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
        { id: 'glm-5.3', name: 'GLM-5.3' },
      ]
    },
    async resolveModelInfo(provider, model) {
      if (provider === 'opencode-go' && model === 'deepseek-v4.1-flash') {
        return {
          reasoning: {
            efforts: [
              { id: 'high', name: 'High' },
              { id: 'max', name: 'Max' },
            ],
            defaultEffort: 'high',
          },
        }
      }
      return {}
    },
  },
  agents: {
    turnBoundaryOf(session) {
      return session.boundary ?? { openTurnStartSeq: null, lastTurn: 0 }
    },
    list() {
      return liveAgents
    },
  },
  sessionProjections: {
    snapshot(session) {
      return { values: { modelSelection: { lastUsed: null, next: session.recorded ?? null } } }
    },
  },
  agentDefaultModel: {
    currentSelection() {
      return { ...deploymentDefault }
    },
  },
}

function createContext(tools) {
  const disposers = []
  const handlers = new Map()
  const ctx = {
    effect(setup) {
      const dispose = setup()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    inject(_deps, callback) {
      return callback({ effect: ctx.effect })
    },
    on(event, listener) {
      handlers.set(event, listener)
      return () => handlers.delete(event)
    },
    get(name) {
      return tools[name]
    },
  }
  return { ctx, handlers, disposers }
}

function makeAgent(options = {}) {
  const sessionId = options.sessionId
  if (sessionId !== undefined && options.owner !== undefined) {
    sessionOwners.set(sessionId, options.owner)
  }
  const session = {
    id: sessionId,
    header: {
      id: sessionId,
      cwd: options.cwd,
      isSeeded: options.seeded === true,
    },
    recorded: options.recorded ?? null,
    boundary: options.boundary ?? { openTurnStartSeq: null, lastTurn: 0 },
  }
  const agent = {
    session,
    model: {
      current: () => options.current ?? { ...deploymentDefault },
      select(selection) {
        agent.selected.push(selection)
        session.recorded = selection
      },
    },
    selected: [],
  }
  return agent
}

function call(routePath, init) {
  const basePath = routePath.split('?')[0]
  const route = routes.find((item) => item.path === basePath)
  assert.ok(route, `route ${basePath} is registered`)
  return route.fetch(new Request(`http://127.0.0.1${routePath}`, init))
}

async function getState(query) {
  const response = await call(`/api/dsh-plugin-bind-workspace-model/state?${query}`, { method: 'GET' })
  return { status: response.status, body: await response.json() }
}

async function postBinding(body) {
  const response = await call('/api/dsh-plugin-bind-workspace-model/binding', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

async function readBindingsFile() {
  const text = await readFile(join(root, 'workspace-default-model', 'bindings.json'), 'utf8')
  return JSON.parse(text)
}

try {
  const { ctx, handlers } = createContext(services)
  apply(ctx, {})
  const handleCreated = handlers.get('agent/created')
  const handleSessionEvent = handlers.get('session/event')
  const handleDomainChanged = handlers.get('domain/changed')
  assert.equal(routes.length, 2)
  assert.equal(typeof handleCreated, 'function')
  assert.equal(typeof handleSessionEvent, 'function')
  assert.equal(typeof handleDomainChanged, 'function', 'registers the workspace domain change hook')
  console.log('ok 1 - plugin loads against the 0.4 registry shape')

  /* 2. 读取时 v1 路径绑定按 0.4 工作区主目录迁移到 workspace id。 */
  {
    const state = await getState('workspaceId=ws-c')
    assert.equal(state.status, 200)
    assert.equal(state.body.workspace.id, 'ws-c')
    assert.equal(state.body.workspace.path, GAMMA, 'workspace path is read from environments.mainDirectory')
    assert.deepEqual(state.body.binding, legacyBinding, 'v1 path-keyed binding migrates by environment main directory')
    console.log('ok 2 - /state?workspaceId resolves the workspace and migrates legacy path bindings')
  }

  /* 3. 共享同一目录的两个工作区，按 id 绑定互不影响。 */
  {
    const saveB = await postBinding({ workspaceId: 'ws-b', path: SHARED, selection: bindingB })
    assert.equal(saveB.status, 200)
    assert.deepEqual(saveB.body.binding, bindingB)

    const stateA = await getState('workspaceId=ws-a')
    assert.equal(stateA.body.workspace.id, 'ws-a')
    assert.equal(stateA.body.binding, null, 'saving on ws-b does not leak to ws-a sharing its directory')

    const stateB = await getState('workspaceId=ws-b')
    assert.equal(stateB.body.workspace.id, 'ws-b')
    assert.deepEqual(stateB.body.binding, bindingB)

    // 只带 path 的旧客户端：按注册表顺序解析到第一个工作区（ws-a），不会误用 ws-b。
    const stateByPath = await getState(`path=${encodeURIComponent(SHARED)}`)
    assert.equal(stateByPath.body.workspace.id, 'ws-a')
    assert.equal(stateByPath.body.binding, null)

    const saveA = await postBinding({ workspaceId: 'ws-a', selection: bindingA })
    assert.equal(saveA.status, 200)
    const afterB = await getState('workspaceId=ws-b')
    assert.deepEqual(afterB.body.binding, bindingB, 'saving on ws-a does not leak to ws-b')

    const file = await readBindingsFile()
    assert.equal(file.version, 2)
    assert.deepEqual(file.bindings['ws-a'], { path: SHARED, ...bindingA })
    assert.deepEqual(file.bindings['ws-b'], { path: SHARED, ...bindingB })
    assert.deepEqual(file.bindings['ws-c'], { path: GAMMA, ...legacyBinding })
  }
  console.log('ok 3 - workspaces sharing a directory keep independent bindings keyed by id')

  /* 4. 会话归属：非主目录也跟随所属工作区；未归属会话不跟随目录。 */
  {
    const fromSecondaryFolder = makeAgent({
      sessionId: 's-a-new',
      owner: 'ws-a',
      cwd: EXTRA,
      current: { ...deploymentDefault },
    })
    await handleCreated({ agent: fromSecondaryFolder, source: 'startup' })
    assert.deepEqual(fromSecondaryFolder.selected, [bindingA], 'a session in a secondary folder uses its workspace binding')

    const sharedDirOtherOwner = makeAgent({
      sessionId: 's-b-new',
      owner: 'ws-b',
      cwd: SHARED,
      current: { ...deploymentDefault },
    })
    await handleCreated({ agent: sharedDirOtherOwner, source: 'startup' })
    assert.deepEqual(sharedDirOtherOwner.selected, [bindingB], 'ownership by session id wins over the shared directory')

    const ungrouped = makeAgent({ sessionId: 's-ungrouped', cwd: SHARED })
    await handleCreated({ agent: ungrouped, source: 'startup' })
    assert.equal(ungrouped.selected.length, 0, 'a session outside every workspace never inherits the directory binding')
  }
  console.log('ok 4 - session ownership comes from resolveBySession, not from the session directory')

  /* 4b. 0.4 的新建顺序：agent/created 时尚未 attach，挂接写入后才套用默认值。 */
  {
    const attaching = makeAgent({ sessionId: 's-a-attaching', cwd: SHARED })
    await handleCreated({ agent: attaching, source: 'startup' })
    assert.equal(attaching.selected.length, 0, 'nothing is applied before the workspace attachment exists')

    sessionOwners.set('s-a-attaching', 'ws-a')
    const workspace = workspaceById('ws-a')
    workspace.sessionIds.unshift('s-a-attaching')
    handleDomainChanged({
      domain: 'workspace',
      table: 'workspaces',
      operation: 'put',
      key: 'ws-a',
      value: { sessionIds: [...workspace.sessionIds] },
    })
    assert.deepEqual(attaching.selected, [bindingA], 'the default is applied once attachSession writes membership')

    // 一直未归属的空白会话不会收到任何工作区默认值；开轮后清掉待定状态。
    const neverAttached = makeAgent({ sessionId: 's-never-attached', cwd: SHARED })
    await handleCreated({ agent: neverAttached, source: 'startup' })
    workspace.sessionIds.unshift('s-someone-else')
    handleDomainChanged({
      domain: 'workspace',
      table: 'workspaces',
      operation: 'put',
      key: 'ws-a',
      value: { sessionIds: [...workspace.sessionIds] },
    })
    assert.equal(neverAttached.selected.length, 0, 'a session absent from the membership write is not touched')
    await handleSessionEvent(
      { id: 's-never-attached', header: { id: 's-never-attached', cwd: SHARED } },
      { type: 'turn/start', data: { turn: 1 } },
    )
  }
  console.log('ok 4b - new Sessions receive the default when attachSession arrives after agent/created')

  /* 5. 会话内切换只回写所属工作区。 */
  {
    const next = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }
    await handleSessionEvent(
      { id: 's-a2', header: { id: 's-a2', cwd: EXTRA } },
      { type: 'model/selection', data: next },
    )
    const stateA = await getState('workspaceId=ws-a')
    assert.deepEqual(stateA.body.binding, next, 'a member session writes back to its owning workspace')
    const stateB = await getState('workspaceId=ws-b')
    assert.deepEqual(stateB.body.binding, bindingB, 'the workspace sharing the directory is untouched')

    // 未归属会话：即使目录与工作区相同，切换也不应创建或覆盖工作区绑定。
    await handleSessionEvent(
      { id: 's-ungrouped', header: { id: 's-ungrouped', cwd: SHARED } },
      { type: 'model/selection', data: { provider: 'deepseek', model: 'deepseek-chat' } },
    )
    const after = await getState('workspaceId=ws-a')
    assert.deepEqual(after.body.binding, next, 'an ungrouped session does not change a workspace default')
    const file = await readBindingsFile()
    assert.equal(file.bindings[`path:${SHARED}`], undefined, 'no directory-keyed binding is written for ungrouped sessions')
  }
  console.log('ok 5 - session model switches write back by workspace ownership')

  /* 6. 改默认值只重定向该工作区的空白成员，不影响共用目录的其它工作区或未归属会话。 */
  {
    const carried = makeAgent({
      sessionId: 's-a-blank',
      owner: 'ws-a',
      cwd: EXTRA,
      recorded: { ...bindingA },
      current: { ...bindingA },
    })
    const blankOther = makeAgent({
      sessionId: 's-b-blank',
      owner: 'ws-b',
      cwd: SHARED,
      recorded: { ...bindingB },
      current: { ...bindingB },
    })
    const blankUngrouped = makeAgent({
      sessionId: 's-ungrouped-blank',
      cwd: SHARED,
      recorded: { provider: 'deepseek', model: 'deepseek-chat' },
      current: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    liveAgents.push(carried, blankOther, blankUngrouped)

    const updated = { provider: 'deepseek', model: 'deepseek-chat' }
    const saved = await postBinding({ workspaceId: 'ws-a', selection: updated })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.applied.sessions, 1, 'only the blank member of ws-a is retargeted')
    assert.deepEqual(carried.selected, [updated])
    assert.equal(blankOther.selected.length, 0, 'ws-b keeps its own sessions')
    assert.equal(blankUngrouped.selected.length, 0, 'ungrouped sessions are never retargeted by a workspace default')
    liveAgents.length = 0
  }
  console.log('ok 6 - changing a default retargets only blank member sessions of that workspace')

  /* 7. 工作区修改主目录后，记录路径在下次写入时更新，绑定仍然有效。 */
  {
    const updated = { provider: 'deepseek', model: 'deepseek-chat' }
    environmentDirs.set('env-a', EDITED)
    const saved = await postBinding({ workspaceId: 'ws-b', selection: bindingB })
    assert.equal(saved.status, 200)
    const file = await readBindingsFile()
    assert.deepEqual(
      file.bindings['ws-a'],
      { path: EDITED, ...updated },
      'the stored path follows the workspace main directory while the key stays ws-a',
    )
    const state = await getState('workspaceId=ws-a')
    assert.equal(state.body.workspace.path, EDITED)
    assert.deepEqual(state.body.binding, updated, 'the binding survives a changed main directory')

    // 会话依旧按归属解析，不受主目录变化影响。
    const moved = makeAgent({
      sessionId: 's-a-moved',
      owner: 'ws-a',
      cwd: EDITED,
    })
    await handleCreated({ agent: moved, source: 'startup' })
    assert.deepEqual(moved.selected, [updated])
  }
  console.log('ok 7 - changing a workspace main directory keeps its binding and refreshes the recorded path')

  /* 8. 未知 workspaceId 与畸形请求。 */
  {
    const missing = await getState('workspaceId=ws-gone')
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error, 'workspace-not-found')

    const missingSave = await postBinding({ workspaceId: 'ws-gone', selection: bindingA })
    assert.equal(missingSave.status, 404)
    assert.equal(missingSave.body.error, 'workspace-not-found')

    const noIdentifier = await getState('')
    assert.equal(noIdentifier.status, 400)
    assert.equal(noIdentifier.body.error, 'invalid-path')

    // 同时给出 id 与误导性 path：以 id 为准。
    const byId = await getState('workspaceId=ws-b&path=%2Fwork%2Fgamma')
    assert.equal(byId.status, 200)
    assert.equal(byId.body.workspace.id, 'ws-b')
    assert.deepEqual(byId.body.binding, bindingB)
  }
  console.log('ok 8 - unknown workspace ids are rejected and workspaceId takes precedence over path')

  console.log('\nhost-0.4-smoke: all checks passed')
} finally {
  await rm(root, { recursive: true, force: true })
}
