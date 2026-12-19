import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import { SpeakerSessionBridge, nextProgressDelayMs, parseThinkingTrigger } from '../lib/speaker-session-bridge.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(fn, timeout = 2000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (fn()) return
    await sleep(5)
  }
  throw new Error('timed out')
}

class FakeAgent {
  constructor(id, autoFinish, replyText = '') {
    this.id = id
    this._events = []
    this.session = {
      id,
      seq: 0,
      snapshotEvents: (from = 0) => this._events.filter((event) => event.seq >= from),
    }
    this.autoFinish = autoFinish
    this.replyText = replyText
    this.status = 'idle'
    this.messages = []
    this.selectedModels = []
    this.sections = []
    this.model = { select: (selection) => { this.selectedModels.push(selection) } }
    this.cancelCount = 0
    this._idle = Promise.resolve()
    this._resolve = null
  }

  followup(message) {
    this.messages.push(message)
    if (this.replyText) {
      this._events.push({
        seq: this.session.seq++,
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: this.replyText }] } },
      })
    }
    this.status = 'running'
    this._idle = new Promise((resolve) => { this._resolve = resolve })
    if (this.autoFinish) queueMicrotask(() => this.finish())
  }

  whenIdle() {
    return this._idle
  }

  finish() {
    if (this.status !== 'running') return
    this.status = 'idle'
    const done = this._resolve
    this._resolve = null
    if (done) done()
  }

  cancel() {
    this.cancelCount += 1
    this.finish()
  }
}

class FakeAgents {
  constructor({ autoFinish = true, replyText = '' } = {}) {
    this.autoFinish = autoFinish
    this.replyText = replyText
    this.live = new Map()
    this.persisted = new Set()
    this.created = []
    this.resumed = []
    this.disposed = []
  }

  _handle(agent) {
    return {
      agent,
      dispose: async () => {
        this.disposed.push(agent.id)
        if (this.live.get(agent.id) === agent) this.live.delete(agent.id)
      },
    }
  }

  async create(options) {
    this.created.push(options)
    const agent = new FakeAgent(options.sessionId, this.autoFinish, this.replyText)
    this.persisted.add(options.sessionId)
    this.live.set(options.sessionId, agent)
    if (typeof options.setup === 'function') {
      await options.setup({ systemPrompt: { section: (section) => agent.sections.push(section) } }, agent)
    }
    return this._handle(agent)
  }

  async resume(options) {
    const id = options.resumeSessionId
    if (!this.persisted.has(id)) throw new Error('session missing')
    this.resumed.push(options)
    const agent = new FakeAgent(id, this.autoFinish, this.replyText)
    this.live.set(id, agent)
    if (typeof options.setup === 'function') {
      await options.setup({ systemPrompt: { section: (section) => agent.sections.push(section) } }, agent)
    }
    return this._handle(agent)
  }

  get(id) {
    return this.live.get(id)
  }
}

test('音箱语音会话：共享工作区、每音箱独立 session、持久恢复与闲置回收', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-speaker-sessions-'))
  const workspace = join(dir, 'shared-workspace')
  const workspace2 = join(dir, 'other-workspace')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(workspace2, { recursive: true })
  const file = join(dir, 'speaker-sessions.json')
  const agents = new FakeAgents()
  const titles = []
  let clock = 10000
  const makeBridge = (overrides = {}) => new SpeakerSessionBridge({
    file,
    workspace,
    getAgents: () => agents,
    getTitle: () => ({ rename: (session, title) => titles.push({ id: session.id, title }) }),
    idleTimeoutMs: 1000,
    sweepIntervalMs: 0,
    logger: { info() {}, warn() {} },
    now: () => clock,
    ...overrides,
  })
  try {
    const bridge = makeBridge()
    const eventA = { speakerKey: 'speaker-a-hash', text: '思考 帮我把空调调到 26 度', speaker: { name: '小爱音箱Pro', hardware: 'LX06' }, timestampMs: 1 }
    const eventB = { speakerKey: 'speaker-b-hash', text: '思考今天有什么安排', speaker: { name: '小爱音箱Play', hardware: 'L05C' }, timestampMs: 2 }
    assert.equal(bridge.enqueue(eventA), true)
    assert.equal(bridge.enqueue(eventB), true)
    await bridge.flush()

    assert.equal(agents.created.length, 2)
    assert.equal(agents.created.every((o) => o.meta.cwd === workspace), true, '所有音箱共用同一个工作区')
    const a = bridge.snapshot().sessions.find((s) => s.speakerKey === eventA.speakerKey)
    const b = bridge.snapshot().sessions.find((s) => s.speakerKey === eventB.speakerKey)
    assert.ok(a.sessionId.startsWith('session-'))
    assert.ok(b.sessionId.startsWith('session-'))
    assert.notEqual(a.sessionId, b.sessionId, '不共用 session')

    const msgA = agents.live.get(a.sessionId).messages[0]
    const msgB = agents.live.get(b.sessionId).messages[0]
    assert.deepEqual(msgA.content, [{ type: 'text', text: '帮我把空调调到 26 度' }])
    assert.deepEqual(msgB.content, [{ type: 'text', text: '今天有什么安排' }])
    assert.equal(msgA.role, 'user')
    assert.equal(msgA.source.kind, 'user')
    assert.ok(msgA.id)
    assert.equal(titles.length, 2)
    assert.ok(titles.some((t) => t.title.includes('小爱音箱Pro')))

    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.sessions[eventA.speakerKey].sessionId, a.sessionId)
    assert.equal(onDisk.sessions[eventB.speakerKey].sessionId, b.sessionId)
    assert.equal(onDisk.sessions[eventA.speakerKey].workspace, workspace)

    clock += 1001
    assert.equal(bridge.sweep(), 2, '超过空闲阈值的 live 会话会被回收')
    assert.equal(bridge.snapshot().liveCount, 0)
    assert.equal(agents.disposed.length, 2)
    assert.equal(bridge.snapshot().sessions.find((s) => s.speakerKey === eventA.speakerKey).sessionId, a.sessionId, '回收不删映射')

    clock += 10
    bridge.enqueue({ ...eventA, text: '思考 继续刚才的话题' })
    await bridge.flush()
    assert.equal(agents.created.length, 2, '回收后恢复旧对话而不是新建')
    assert.equal(agents.resumed.at(-1).resumeSessionId, a.sessionId)
    assert.equal(agents.live.get(a.sessionId).messages[0].content[0].text, '继续刚才的话题')

    await bridge.disposeAll()
    const restarted = makeBridge()
    restarted.enqueue({ ...eventB, text: '思考重启后还记得吗' })
    await restarted.flush()
    assert.equal(agents.created.length, 2)
    assert.equal(agents.resumed.at(-1).resumeSessionId, b.sessionId)
    assert.equal(restarted.snapshot().sessions.find((s) => s.speakerKey === eventB.speakerKey).sessionId, b.sessionId)
    await restarted.disposeAll()

    const moved = makeBridge({ workspace: workspace2 })
    moved.enqueue({ ...eventA, text: '思考换工作区后的新对话' })
    await moved.flush()
    assert.equal(agents.created.length, 3, 'workspace 配置变更后为新对话')
    assert.equal(agents.created.at(-1).meta.cwd, workspace2)
    assert.notEqual(agents.created.at(-1).sessionId, a.sessionId)
    assert.equal(moved.snapshot().sessions.find((s) => s.speakerKey === eventA.speakerKey).workspace, workspace2)
    await moved.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('长任务运行超过闲置阈值也不会被 sweep 中途回收，任务结束后才可回收', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-idle-active-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const agents = new FakeAgents({ autoFinish: false })
    let clock = 10000
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      idleTimeoutMs: 1000,
      sweepIntervalMs: 0,
      progressIntervalMs: 0,
      now: () => clock,
      logger: { info() {}, warn() {} },
      classifyIntent: async () => ({ route: 'work' }),
    })
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    assert.equal(bridge.enqueue({ ...event, text: '思考 做一个超过半小时的任务' }), true)
    await waitFor(() => agents.live.size === 1)
    const agent = [...agents.live.values()][0]
    await waitFor(() => agent.messages.length === 1)

    clock += 60 * 60 * 1000
    assert.equal(bridge.sweep(), 0, '有进行中任务的音箱不算闲置')
    assert.equal(bridge.snapshot().liveCount, 1)
    assert.equal(agent.cancelCount, 0)
    assert.equal(agents.disposed.length, 0)

    agent.finish()
    await bridge.flush()
    clock += 1001
    assert.equal(bridge.sweep(), 1, '任务结束并闲置超过阈值后才回收')
    assert.equal(bridge.snapshot().liveCount, 0)
    assert.equal(agent.cancelCount, 1)
    assert.equal(agents.disposed.length, 1)
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('同一音箱的多条语音按顺序逐条执行，不并发打断当前 turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-speaker-queue-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const agents = new FakeAgents({ autoFinish: false })
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      logger: { info() {}, warn() {} },
    })
    const base = { speakerKey: 'speaker-a-hash', speaker: { name: '小爱音箱Pro', hardware: 'LX06' } }
    bridge.enqueue({ ...base, text: '思考 第一句' })
    bridge.enqueue({ ...base, text: '思考 第二句' })
    await waitFor(() => agents.live.size === 1)
    const agent = [...agents.live.values()][0]
    await waitFor(() => agent.messages.length === 1)
    assert.equal(agent.messages[0].content[0].text, '第一句')
    assert.equal(agent.messages.length, 1, '前一句还在跑时不会 followup 第二句')
    assert.equal(bridge.snapshot().queued, 1)
    agent.finish()
    await waitFor(() => agent.messages.length === 2)
    assert.equal(agent.messages[1].content[0].text, '第二句')
    assert.equal(bridge.snapshot().queued, 0)
    agent.finish()
    await bridge.flush()
    assert.equal(bridge.snapshot().delivered, 2)
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('只有「思考xxxx」触发语音入对话，其他识别文本只留在最近输入', async () => {
  assert.equal(parseThinkingTrigger('思考 帮我开空调'), '帮我开空调')
  assert.equal(parseThinkingTrigger('思考帮我开空调'), '帮我开空调')
  assert.equal(parseThinkingTrigger('  思考 帮我 看天气  '), '帮我 看天气')
  assert.equal(parseThinkingTrigger('思考　查一下文件'), '查一下文件')
  assert.equal(parseThinkingTrigger('思考'), null)
  assert.equal(parseThinkingTrigger('思考   '), null)
  assert.equal(parseThinkingTrigger('请思考帮我开空调'), null)
  assert.equal(parseThinkingTrigger('我在思考今天要做什么'), null)
  assert.equal(parseThinkingTrigger('帮我开空调'), null)

  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-speaker-trigger-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const agents = new FakeAgents()
    let wakeWord = '思考'
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      getWakeWord: () => wakeWord,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      logger: { info() {}, warn() {} },
    })
    const base = { speakerKey: 'speaker-a-hash', speaker: { name: '小爱音箱Pro', hardware: 'LX06' } }
    assert.equal(bridge.enqueue({ ...base, text: '今天天气怎么样' }), false)
    assert.equal(bridge.enqueue({ ...base, text: '思考' }), false)
    assert.equal(bridge.enqueue({ ...base, text: '思考+' }), false)
    assert.equal(bridge.enqueue({ ...base, text: '思考查一下明天行程' }), true)
    await bridge.flush()
    assert.equal(agents.created.length, 1)
    const agent = [...agents.live.values()][0]
    assert.equal(agent.messages.length, 1)
    assert.equal(agent.messages[0].content[0].text, '查一下明天行程')
    assert.equal(bridge.snapshot().ignored, 3)
    assert.equal(bridge.snapshot().trigger, '思考')

    wakeWord = '助手'
    assert.equal(bridge.enqueue({ ...base, text: '思考旧唤醒词' }), false)
    assert.equal(bridge.enqueue({ ...base, text: '助手 帮我看看日程' }), true)
    await bridge.flush()
    assert.equal(agent.messages.length, 2)
    assert.equal(agent.messages[1].content[0].text, '帮我看看日程')
    assert.equal(bridge.snapshot().trigger, '助手')
    assert.equal(parseThinkingTrigger('助手：查天气', '助手'), '查天气')
    assert.equal(parseThinkingTrigger('思考不是这个唤醒词', '助手'), null)
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('每音箱允许/禁止开关独立生效，面板修改共享工作区即时生效', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-speaker-toggles-'))
  const workspace = join(dir, 'workspace-a')
  const workspace2 = join(dir, 'workspace-b')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(workspace2, { recursive: true })
  try {
    const agents = new FakeAgents()
    const allowed = { 'aaaa000000000001': true, 'bbbb000000000002': true }
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      isSpeakerEnabled: (key) => allowed[key] !== false,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      logger: { info() {}, warn() {} },
    })
    const a = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    const b = { speakerKey: 'bbbb000000000002', speaker: { name: '小爱B', hardware: 'L05C' } }
    assert.equal(bridge.enqueue({ ...a, text: '思考 你好 A' }), true)
    assert.equal(bridge.enqueue({ ...b, text: '思考 你好 B' }), true)
    await bridge.flush()
    const initialA = bridge.snapshot().sessions.find((s) => s.speakerKey === a.speakerKey).sessionId
    const initialB = bridge.snapshot().sessions.find((s) => s.speakerKey === b.speakerKey).sessionId
    assert.equal(agents.created.length, 2)

    allowed[a.speakerKey] = false
    bridge.setSpeakerEnabled(a.speakerKey, false)
    assert.equal(bridge.enqueue({ ...a, text: '思考 被禁止的 A' }), false)
    assert.equal(bridge.enqueue({ ...b, text: '思考 B 还能说话' }), true)
    await bridge.flush()
    assert.equal(bridge.snapshot().blocked, 1)
    assert.equal(bridge.snapshot().liveCount, 1, '只卸下被禁止的音箱')
    assert.equal(bridge.snapshot().sessions.find((s) => s.speakerKey === a.speakerKey).live, false)
    assert.equal(agents.live.get(initialA), undefined)
    assert.ok(agents.live.get(initialB))
    assert.equal(agents.live.get(initialB).messages.length, 2)

    allowed[a.speakerKey] = true
    bridge.setSpeakerEnabled(a.speakerKey, true)
    assert.equal(bridge.enqueue({ ...a, text: '思考 A 回来了' }), true)
    await bridge.flush()
    assert.equal(agents.created.length, 2, '重新允许后恢复原 session 而非新建')
    assert.equal(agents.live.get(initialA).messages[0].content[0].text, 'A 回来了')

    await bridge.setWorkspace(workspace2)
    assert.equal(bridge.snapshot().workspace, workspace2)
    assert.equal(bridge.snapshot().liveCount, 0)
    assert.equal(bridge.enqueue({ ...b, text: '思考 新工作区' }), true)
    await bridge.flush()
    assert.equal(agents.created.length, 3)
    assert.equal(agents.created.at(-1).meta.cwd, workspace2)
    assert.notEqual(agents.created.at(-1).sessionId, initialB)
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('语音会话创建/恢复后挂到配置工作区的分组，启动时补挂旧的未分组会话', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-workspace-attach-'))
  const workspace = join(dir, 'workspace')
  const workspace2 = join(dir, 'workspace2')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(workspace2, { recursive: true })
  try {
    const agents = new FakeAgents()
    const attached = []
    let createdWorkspaces = 0
    const ws1 = { id: 'w1', path: workspace, async attachSession(id) { attached.push(id) } }
    const ws2 = { id: 'w2', path: workspace2, async attachSession(id) { attached.push('w2:' + id) } }
    const registry = {
      async resolveByPath(p) { return p === workspace ? ws1 : p === workspace2 ? ws2 : undefined },
      async create(p) { createdWorkspaces += 1; return { id: 'created', path: p, async attachSession(id) { attached.push('created:' + id) } } },
    }
    const options = {
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      getWorkspaceRegistry: () => registry,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      logger: { info() {}, warn() {} },
    }
    const bridge = new SpeakerSessionBridge(options)
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    assert.equal(bridge.enqueue({ ...event, text: '思考 创建会话' }), true)
    await bridge.flush()
    const sessionId = bridge.snapshot().sessions[0].sessionId
    assert.deepEqual(attached, [sessionId], '新 session 创建后立即挂到当前工作区')
    assert.equal(createdWorkspaces, 0)
    await bridge.disposeAll()

    attached.length = 0
    const restarted = new SpeakerSessionBridge(options)
    restarted.start()
    await sleep(30)
    assert.deepEqual(attached, [sessionId], '启动时把映射里的旧会话补挂到工作区（修复未分组）')
    await restarted.disposeAll()

    attached.length = 0
    const freshDir = join(dir, 'fresh-workspace')
    mkdirSync(freshDir, { recursive: true })
    const noWorkspaceRegistry = {
      async resolveByPath() { return undefined },
      async create(p) { createdWorkspaces += 1; return { id: 'new', path: p, async attachSession(id) { attached.push('new:' + id) } } },
    }
    const moved = new SpeakerSessionBridge({ ...options, workspace: freshDir, getWorkspaceRegistry: () => noWorkspaceRegistry })
    moved.enqueue({ ...event, text: '思考 新选的目录也要自动建组' })
    await moved.flush()
    assert.equal(createdWorkspaces, 1, '没有对应工作区记录时通过 workspaceRegistry.create 创建')
    const newSession = moved.snapshot().sessions.find((s) => s.speakerKey === event.speakerKey).sessionId
    assert.ok(attached.includes('new:' + newSession))
    await moved.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('语音意图路由：设备控制直接执行不创建工作会话，播报受每音箱开关控制', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-voice-intent-device-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const agents = new FakeAgents({ replyText: '不应该进入工作会话' })
    const executed = []
    const spoken = []
    let tts = true
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      logger: { info() {}, warn() {} },
      classifyIntent: async ({ text }) => {
        if (text.includes('灯')) return { route: 'reply', message: '这个设备暂不支持控制。' }
        return { route: 'device', actions: [{ deviceId: 'ac1', deviceName: '客厅空调', kind: 'ac', action: 'set_temperature', args: { temperature: 26 } }] }
      },
      executeDeviceIntent: async (intent) => {
        executed.push(...intent.actions)
        return { ok: true, count: intent.actions.length, message: '客厅空调，目标温度 26°C' }
      },
      isTtsEnabled: () => tts,
      speak: async ({ text }) => { spoken.push(text); return { ok: true } },
    })
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    assert.equal(bridge.enqueue({ ...event, text: '思考 把客厅空调调到26度' }), true)
    await bridge.flush()
    assert.deepEqual(executed, [{ deviceId: 'ac1', deviceName: '客厅空调', kind: 'ac', action: 'set_temperature', args: { temperature: 26 } }])
    assert.equal(agents.created.length, 0, '设备控制不创建也不进入工作会话')
    assert.equal(bridge.snapshot().sessions.length, 0)
    assert.deepEqual(spoken, ['客厅空调，目标温度 26°C'])
    assert.equal(bridge.snapshot().deviceIntents, 1)
    assert.equal(bridge.snapshot().deviceActions, 1)

    tts = false
    assert.equal(bridge.enqueue({ ...event, text: '思考 打开客厅空调' }), true)
    await bridge.flush()
    assert.equal(executed.length, 2, '关闭播报只影响朗读，不影响设备直控')
    assert.equal(spoken.length, 1)

    tts = true
    assert.equal(bridge.enqueue({ ...event, text: '思考 打开客厅灯' }), true)
    await bridge.flush()
    assert.equal(spoken.at(-1), '这个设备暂不支持控制。')
    assert.equal(agents.created.length, 0)
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('工作类语音进原 session，结束后取助手回复并按对应音箱的播报开关朗读', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-voice-intent-work-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const agents = new FakeAgents({ replyText: '**计算完成**，答案是 42。' })
    const spoken = []
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      logger: { info() {}, warn() {} },
      classifyIntent: async () => ({ route: 'work' }),
      isTtsEnabled: (key) => key === 'aaaa000000000001',
      speak: async ({ speakerKey, text }) => { spoken.push({ speakerKey, text }); return { ok: true } },
    })
    const a = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    const b = { speakerKey: 'bbbb000000000002', speaker: { name: '小爱B', hardware: 'L05C' } }
    bridge.enqueue({ ...a, text: '思考 帮我算一下' })
    bridge.enqueue({ ...b, text: '思考 也帮我算一下' })
    await bridge.flush()
    assert.equal(agents.created.length, 2)
    assert.equal(spoken.length, 1, '只有开启播报的那台音箱朗读')
    assert.deepEqual(spoken[0], { speakerKey: a.speakerKey, text: '计算完成，答案是 42。' })
    assert.equal(bridge.snapshot().workReplies, 2)
    assert.equal(bridge.snapshot().spoken, 1)
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('语音意图 new_session：归档旧对话并立即创建空的新会话，后续工作进入新会话', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-voice-new-session-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const agents = new FakeAgents({ replyText: '好的。' })
    const archived = []
    const attached = []
    const spoken = []
    let tts = true
    const ws = { id: 'w1', path: workspace, async attachSession(id) { attached.push(id) } }
    const registry = {
      async resolveByPath(p) { return p === workspace ? ws : undefined },
      async archiveSession(id, options) { archived.push({ id, options }) },
    }
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      getWorkspaceRegistry: () => registry,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      logger: { info() {}, warn() {} },
      classifyIntent: async ({ text }) => (/新对话|归档/.test(text) ? { route: 'new_session' } : { route: 'work' }),
      isTtsEnabled: () => tts,
      speak: async ({ text }) => { spoken.push(text); return { ok: true } },
    })
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    bridge.enqueue({ ...event, text: '思考 第一问' })
    await bridge.flush()
    const firstSession = bridge.snapshot().sessions[0].sessionId
    const oldAgent = agents.live.get(firstSession)
    assert.equal(oldAgent.messages.length, 1)
    assert.equal(agents.created.length, 1)

    bridge.enqueue({ ...event, text: '思考 把当前对话归档，开个新对话' })
    await bridge.flush()
    assert.deepEqual(archived, [{ id: firstSession, options: { stopActivity: true } }], '归档旧 session，并要求停止仍在运行的旧活动')
    assert.equal(oldAgent.messages.length, 1, '新开对话的语音本身不进入旧会话')
    assert.ok(agents.disposed.includes(firstSession), '旧 live agent 被卸下')
    assert.equal(agents.created.length, 2, '归档后立即创建了一个新的空 session')
    const newSession = bridge.snapshot().sessions[0].sessionId
    assert.notEqual(newSession, firstSession)
    assert.equal(bridge.snapshot().sessions.length, 1, '这台音箱的映射只保留新会话')
    assert.equal(bridge.snapshot().sessions[0].live, true)
    assert.ok(attached.includes(newSession), '新会话挂到当前工作区')
    const newAgent = agents.live.get(newSession)
    assert.equal(newAgent.messages.length, 0, '新对话一开始是空的，不继承旧上下文')
    assert.equal(spoken.at(-1), '旧对话已归档，新对话已开始，请说吧。')

    bridge.enqueue({ ...event, text: '思考 第二问' })
    await bridge.flush()
    assert.equal(newAgent.messages.length, 1)
    assert.deepEqual(newAgent.messages[0].content, [{ type: 'text', text: '第二问' }])
    assert.equal(oldAgent.messages.length, 1, '后续工作不再进入已归档的旧会话')
    const onDisk = JSON.parse(readFileSync(join(dir, 'speaker-sessions.json'), 'utf8'))
    assert.equal(onDisk.sessions[event.speakerKey].sessionId, newSession)
    assert.equal(bridge.snapshot().newSessionCommands, 1)
    assert.equal(bridge.snapshot().archivedSessions, 1)

    const beforeSpoken = spoken.length
    tts = false
    bridge.enqueue({ ...event, text: '思考 再开一个新对话' })
    await bridge.flush()
    assert.equal(agents.created.length, 3, '播报关闭时也照样归档旧对话并新建')
    assert.equal(archived.length, 2)
    assert.equal(spoken.length, beforeSpoken, '播报关闭只是不朗读确认语')
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('语音意图 new_session：归档失败时保留旧对话原样，不创建新会话', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-voice-new-session-fail-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const agents = new FakeAgents({ replyText: '好的。' })
    const spoken = []
    let archiveAttempts = 0
    const registry = {
      async resolveByPath() { return undefined },
      async archiveSession() {
        archiveAttempts += 1
        throw new Error('disk full')
      },
    }
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      getWorkspaceRegistry: () => registry,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      logger: { info() {}, warn() {} },
      classifyIntent: async ({ text }) => (/新对话|归档/.test(text) ? { route: 'new_session' } : { route: 'work' }),
      isTtsEnabled: () => true,
      speak: async ({ text }) => { spoken.push(text); return { ok: true } },
    })
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    bridge.enqueue({ ...event, text: '思考 旧对话里的问题' })
    await bridge.flush()
    const sessionId = bridge.snapshot().sessions[0].sessionId
    const agent = agents.live.get(sessionId)

    bridge.enqueue({ ...event, text: '思考 归档旧对话并开个新对话' })
    await bridge.flush()
    assert.equal(archiveAttempts, 1)
    assert.equal(agents.created.length, 1, '归档失败不能先建新会话')
    assert.equal(agents.disposed.length, 0)
    assert.equal(bridge.snapshot().sessions.length, 1)
    assert.equal(bridge.snapshot().sessions[0].sessionId, sessionId)
    assert.equal(bridge.snapshot().sessions[0].live, true)
    assert.equal(spoken.at(-1), '归档旧对话失败，旧对话没有改动，请稍后再试。')
    assert.equal(bridge.snapshot().archivedSessions, 0)
    assert.match(bridge.snapshot().lastError, /disk full/)

    bridge.enqueue({ ...event, text: '思考 继续原来的问题' })
    await bridge.flush()
    assert.equal(agent.messages.length, 2, '归档失败后原对话仍可继续使用')
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('语音意图 new_session：旧 session 已不存在时也能清掉旧映射并新开对话', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-voice-new-session-missing-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const agents = new FakeAgents({ replyText: '好的。' })
    const spoken = []
    let archiveAttempts = 0
    const registry = {
      async resolveByPath() { return undefined },
      async archiveSession() {
        archiveAttempts += 1
        const error = new Error('unknown session')
        error.name = 'WorkspaceUnknownSessionError'
        throw error
      },
    }
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      getWorkspaceRegistry: () => registry,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      logger: { info() {}, warn() {} },
      classifyIntent: async ({ text }) => (/新对话|归档/.test(text) ? { route: 'new_session' } : { route: 'work' }),
      isTtsEnabled: () => true,
      speak: async ({ text }) => { spoken.push(text); return { ok: true } },
    })
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    bridge.enqueue({ ...event, text: '思考 第一问' })
    await bridge.flush()
    const firstSession = bridge.snapshot().sessions[0].sessionId
    agents.live.delete(firstSession)
    agents.persisted.delete(firstSession)

    bridge.enqueue({ ...event, text: '思考 开个新对话' })
    await bridge.flush()
    assert.equal(archiveAttempts, 1)
    const next = bridge.snapshot().sessions[0].sessionId
    assert.notEqual(next, firstSession)
    assert.equal(agents.created.length, 2)
    assert.equal(spoken.at(-1), '旧对话已不存在，已开始新对话，请说吧。')
    assert.equal(bridge.snapshot().archivedSessions, 0, '缺失的旧 session 不算已归档')
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('长任务进度播报：过程中间断汇报；「停止任务播报」后不再出进度也不出最终语音', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-voice-progress-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const agents = new FakeAgents({ autoFinish: false, replyText: '这是最终结果，停止后不应该被朗读。' })
    const spoken = []
    const speakLimits = []
    const stopCalls = []
    let classified = 0
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      progressIntervalMs: 20,
      getStopWord: () => '停下播报',
      logger: { info() {}, warn() {} },
      classifyIntent: async () => { classified += 1; return { route: 'work' } },
      isTtsEnabled: () => true,
      speak: async ({ text, maxChars }) => { spoken.push(text); speakLimits.push(maxChars); return { ok: true } },
      stopSpeaking: async ({ speakerKey }) => { stopCalls.push(speakerKey); return { ok: true } },
    })
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    assert.equal(bridge.enqueue({ ...event, text: '思考 做一件很长的任务' }), true)
    await waitFor(() => spoken.some((text) => text.includes('任务进行中')))
    const afterProgress = spoken.length
    assert.ok(spoken.every((text) => text.length <= 45))
    assert.ok(speakLimits.every((limit) => limit <= 45), '过程输出为加「智能介入」前缀预留后 ≤50 字')
    assert.equal(bridge.enqueue({ ...event, text: '思考 停下播报' }), true)
    const agent = [...agents.live.values()][0]
    agent.finish()
    await bridge.flush()
    await sleep(60)
    assert.equal(classified, 1, '停止任务播报不走意图分类，也不进入工作队列')
    assert.equal(stopCalls.length, 1)
    assert.equal(spoken.length, afterProgress, '停止后不再播报进度，也不播报最终结果')
    assert.equal(bridge.snapshot().stopSpeechCommands, 1)
    assert.ok(bridge.snapshot().progressReports >= 1)
    assert.equal(bridge.snapshot().workReplies, 0)
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('长工作回复先经模型精炼再播报，不是原文照读也不走截断兜底', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-voice-summary-bridge-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const longReply = '这是一段非常长的工作报告内容，包含了很多过程细节和重复说明。'.repeat(8)
    const agents = new FakeAgents({ replyText: longReply })
    const spoken = []
    let summarizeCalls = 0
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      logger: { info() {}, warn() {} },
      classifyIntent: async () => ({ route: 'work' }),
      isTtsEnabled: () => true,
      speak: async ({ text }) => { spoken.push(text); return { ok: true } },
      summarizeSpeech: async ({ text }) => { summarizeCalls += 1; assert.ok(text.length > 120); return '完成了，关键结果已经整理好。' },
    })
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    bridge.enqueue({ ...event, text: '思考 整理一份长报告' })
    await bridge.flush()
    assert.equal(summarizeCalls, 1)
    assert.deepEqual(spoken, ['完成了，关键结果已经整理好。'])
    assert.equal(bridge.snapshot().speechSummaries, 1)
    assert.equal(bridge.snapshot().summaryFallbacks, 0)
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('进度间隔从20秒开始按1.5倍渐进拉长', () => {
  const delays = []
  let delay = 20000
  for (let i = 0; i < 6; i += 1) {
    delays.push(delay)
    delay = nextProgressDelayMs(delay)
  }
  assert.deepEqual(delays, [20000, 30000, 45000, 67500, 101250, 151875])
})

test('长任务到达播报时限：只发一次超时提醒，不再进度、不再最终结果', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-voice-timeout-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const agents = new FakeAgents({ autoFinish: false, replyText: '超时任务的最终结果不应该被播报。' })
    const spoken = []
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      progressIntervalMs: 40,
      progressBackoffFactor: 2,
      getTaskBroadcastTimeoutMinutes: () => 200 / 60000,
      logger: { info() {}, warn() {} },
      classifyIntent: async () => ({ route: 'work' }),
      isTtsEnabled: () => true,
      speak: async ({ text }) => { spoken.push(text); return { ok: true } },
    })
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    bridge.enqueue({ ...event, text: '思考 做一件会超时的长任务' })
    await waitFor(() => spoken.some((text) => text.includes('任务已超过')))
    const atTimeout = spoken.length
    assert.match(spoken.at(-1), /任务已超过 1 分钟.*不再播报/)
    assert.ok(spoken.slice(0, -1).every((text) => text.includes('任务进行中')))
    const agent = [...agents.live.values()][0]
    agent.finish()
    await bridge.flush()
    await sleep(80)
    assert.equal(spoken.length, atTimeout, '超时后不再有进度或最终结果播报')
    assert.equal(bridge.snapshot().taskTimeouts, 1)
    assert.equal(bridge.snapshot().workReplies, 0)
    assert.ok(bridge.snapshot().progressReports >= 1)
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('独立语音模型/提示词：工作输入前应用语音模型，提示词是动态作用域系统段', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-voice-model-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    let prompt = '回答先给结论，尽量简短。'
    const agents = new FakeAgents({ replyText: '好的。' })
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      progressIntervalMs: 0,
      logger: { info() {}, warn() {} },
      classifyIntent: async () => ({ route: 'work' }),
      getVoiceModel: () => ({ provider: 'deepseek-account', model: 'voice-custom-model' }),
      getVoicePrompt: () => prompt,
    })
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    bridge.enqueue({ ...event, text: '思考 说一句你好' })
    await bridge.flush()
    const agent = [...agents.live.values()][0]
    assert.deepEqual(agent.selectedModels.at(-1), { provider: 'deepseek-account', model: 'voice-custom-model' })
    const section = agent.sections.find((item) => item.name === 'xiaoai:voice-prompt')
    assert.ok(section, '语音提示词应注册到该 agent 的作用域系统提示词')
    assert.equal(section.order, 10250)
    assert.equal(section.interpolate, false)
    assert.equal(section.text(), prompt)
    prompt = '用三句话回答。'
    assert.equal(section.text(), '用三句话回答。', '提示词 provider 每次组装读取最新配置')
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('关闭设备/切换开关或信号源直接执行，不再二次确认', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-voice-direct-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const spoken = []
    const executed = []
    let classified = 0
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => new FakeAgents(),
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      progressIntervalMs: 0,
      logger: { info() {}, warn() {} },
      isTtsEnabled: () => true,
      speak: async ({ text }) => { spoken.push(text); return { ok: true } },
      classifyIntent: async () => {
        classified += 1
        return {
          route: 'device',
          actions: [
            { deviceId: 'ac1', deviceName: '客厅空调', kind: 'ac', action: 'power_off', args: {} },
            { deviceId: 'tv1', deviceName: '客厅电视', kind: 'tv', action: 'power_toggle', args: {} },
            { deviceId: 'tv1', deviceName: '客厅电视', kind: 'tv', action: 'input_source_switch', args: {} },
          ],
        }
      },
      executeDeviceIntent: async (intent) => {
        executed.push(intent)
        return { ok: true, count: 3, message: '已执行。' }
      },
    })
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    bridge.enqueue({ ...event, text: '思考 关闭客厅空调' })
    await bridge.flush()
    assert.equal(classified, 1)
    assert.equal(executed.length, 1, '一次语音直接下发动作')
    assert.equal(executed[0].actions.length, 3)
    assert.equal(spoken.some((text) => text.includes('确认')), false)
    assert.equal(spoken.at(-1), '已执行。')
    assert.equal(bridge.snapshot().deviceIntents, 1)
    assert.equal(bridge.snapshot().deviceActions, 3)
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('停止任务：取消当前 DSH turn、清进度、不再播最终结果，并确认已停止', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-voice-stop-task-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const agents = new FakeAgents({ autoFinish: false, replyText: '已取消任务的最终结果不应播报。' })
    const spoken = []
    const stopCalls = []
    let classified = 0
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      progressIntervalMs: 15,
      getStopTaskWord: () => '别做了',
      logger: { info() {}, warn() {} },
      classifyIntent: async () => { classified += 1; return { route: 'work' } },
      isTtsEnabled: () => true,
      speak: async ({ text }) => { spoken.push(text); return { ok: true } },
      stopSpeaking: async ({ speakerKey }) => { stopCalls.push(speakerKey); return { ok: true } },
    })
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    bridge.enqueue({ ...event, text: '思考 做一件长任务' })
    await waitFor(() => spoken.some((text) => text.includes('任务进行中')))
    const agent = [...agents.live.values()][0]
    assert.equal(bridge.enqueue({ ...event, text: '思考 别做了' }), true)
    await waitFor(() => spoken.some((text) => text.includes('已停止当前任务')))
    await bridge.flush()
    await sleep(40)
    assert.equal(agent.cancelCount, 1)
    assert.equal(classified, 1, '停止任务指令不进分类器也不进 DSH 队列')
    assert.equal(stopCalls.length, 1)
    assert.equal(bridge.snapshot().taskStops, 1)
    assert.equal(bridge.snapshot().workReplies, 0)
    assert.equal(spoken.some((text) => text.includes('最终结果')), false)
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('通用二次确认：待确认时直接扫描原始语音，无需唤醒词，并支持配置确认/取消词', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-voice-confirm-nowake-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const spoken = []
    const agents = new FakeAgents()
    let confirmed = 0
    let cancelled = 0
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => agents,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      progressIntervalMs: 0,
      logger: { info() {}, warn() {} },
      isTtsEnabled: () => true,
      speak: async ({ text }) => { spoken.push(text); return { ok: true } },
      getConfirmWords: () => ['对的', '没问题'],
      getCancelWords: () => ['不了', '算了'],
    })
    assert.equal(bridge.confirmationTimeoutMs, 20000)
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    const item = { speakerName: '小爱A', hardware: 'LX06' }
    assert.equal(await bridge.requestConfirmation(event.speakerKey, item, {
      prompt: '要清空待处理语音吗？',
      onConfirm: () => { confirmed += 1 },
      onCancel: () => { cancelled += 1 },
    }), true)
    assert.equal(spoken.at(-1), '要清空待处理语音吗？')
    assert.equal(bridge.awaitingConfirmation(event.speakerKey), true)
    assert.equal(bridge.enqueue({ ...event, text: '今天的天气怎么样' }), false)
    assert.equal(bridge.awaitingConfirmation(event.speakerKey), true, '未匹配的免唤醒语音不消耗确认状态')
    assert.equal(bridge.enqueue({ ...event, text: '对的' }), true)
    await bridge.flush()
    assert.equal(confirmed, 1)
    assert.equal(cancelled, 0)
    assert.equal(bridge.snapshot().confirmationsConfirmed, 1)
    assert.equal(bridge.snapshot().pendingConfirmations, 0)

    assert.equal(await bridge.requestConfirmation(event.speakerKey, item, {
      prompt: '要清空待处理语音吗？',
      onConfirm: () => { confirmed += 1 },
      onCancel: () => { cancelled += 1 },
    }), true)
    assert.equal(bridge.enqueue({ ...event, text: '不了' }), true)
    await bridge.flush()
    assert.equal(cancelled, 1)
    assert.equal(confirmed, 1)
    assert.equal(bridge.snapshot().confirmationsCancelled, 1)
    assert.equal(bridge.snapshot().pendingConfirmations, 0)
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('音量二次确认：69%直接执行，70%以上先确认；确认/取消直接说、不用唤醒词', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-volume-confirm-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  try {
    const spoken = []
    const executed = []
    let classified = 0
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace,
      getAgents: () => new FakeAgents(),
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      progressIntervalMs: 0,
      logger: { info() {}, warn() {} },
      isTtsEnabled: () => true,
      speak: async ({ text }) => { spoken.push(text); return { ok: true } },
      getConfirmWords: () => ['确定', '确认'],
      getCancelWords: () => ['取消'],
      classifyIntent: async ({ text }) => {
        classified += 1
        return {
          route: 'device',
          actions: [{ deviceId: 'sp1', deviceName: '客厅音箱', kind: 'speaker', action: 'set_volume', args: { volume: text.includes('69') ? 69 : 90 } }],
        }
      },
      executeDeviceIntent: async (intent) => {
        executed.push(intent)
        return { ok: true, count: 1, message: '音量已调到 ' + intent.actions[0].args.volume + '%。' }
      },
    })
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    bridge.enqueue({ ...event, text: '思考 把客厅音箱音量调到69%' })
    await bridge.flush()
    assert.equal(executed.length, 1)
    assert.equal(executed[0].actions[0].args.volume, 69)
    assert.equal(spoken.some((text) => text.includes('需要确认')), false)

    bridge.enqueue({ ...event, text: '思考 把客厅音箱音量调到90%' })
    await bridge.flush()
    assert.equal(executed.length, 1, '90% 未确认前不执行')
    assert.match(spoken.at(-1), /需要确认.*音量调到 90%.*确定.*取消.*不用唤醒词/)
    assert.equal(bridge.snapshot().pendingConfirmations, 1)
    assert.equal(bridge.snapshot().confirmationsRequested, 1)
    assert.equal(bridge.snapshot().deviceIntents, 1)

    const confirmBefore = spoken.length
    bridge.enqueue({ ...event, text: '确定' })
    await bridge.flush()
    assert.equal(executed.length, 2, '直接说「确定」就执行原来的音量动作')
    assert.equal(spoken.length, confirmBefore + 1)
    assert.equal(spoken.at(-1), '音量已调到 90%。')
    assert.equal(bridge.snapshot().confirmationsConfirmed, 1)
    assert.equal(bridge.snapshot().pendingConfirmations, 0)

    bridge.enqueue({ ...event, text: '思考 把客厅音箱音量调到90%' })
    await bridge.flush()
    const atSecondPrompt = spoken.length
    bridge.enqueue({ ...event, text: '取消' })
    await bridge.flush()
    assert.equal(executed.length, 2, '直接说「取消」不执行')
    assert.equal(spoken.length, atSecondPrompt + 1)
    assert.equal(spoken.at(-1), '已取消。')
    assert.equal(bridge.snapshot().confirmationsCancelled, 1)
    assert.equal(bridge.snapshot().pendingConfirmations, 0)
    assert.equal(classified, 3, '确认/取消不进入意图分类')
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('未配置共享工作区：工作请求提示先配置且不建会话，设备直控仍可执行', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-no-workspace-'))
  try {
    const agents = new FakeAgents()
    const spoken = []
    const executed = []
    const bridge = new SpeakerSessionBridge({
      file: join(dir, 'speaker-sessions.json'),
      workspace: '',
      getAgents: () => agents,
      idleTimeoutMs: 0,
      sweepIntervalMs: 0,
      progressIntervalMs: 0,
      logger: { info() {}, warn() {} },
      isTtsEnabled: () => true,
      speak: async ({ text }) => { spoken.push(text); return { ok: true } },
      classifyIntent: async ({ text }) => text.includes('空调')
        ? { route: 'device', actions: [{ deviceId: 'ac1', deviceName: '客厅空调', kind: 'ac', action: 'set_temperature', args: { temperature: 28 } }] }
        : { route: 'work' },
      executeDeviceIntent: async (intent) => {
        executed.push(intent)
        return { ok: true, count: 1, message: '客厅空调已设置好。' }
      },
    })
    const event = { speakerKey: 'aaaa000000000001', speaker: { name: '小爱A', hardware: 'LX06' } }
    bridge.enqueue({ ...event, text: '思考 写一份报告' })
    await bridge.flush()
    assert.equal(spoken.at(-1), '还没有配置共享工作区，请在「音响智能」面板选择或填写工作区。')
    assert.equal(agents.created.length, 0)
    bridge.enqueue({ ...event, text: '思考 把客厅空调调到28度' })
    await bridge.flush()
    assert.equal(executed.length, 1)
    assert.equal(executed[0].actions[0].deviceId, 'ac1')
    assert.equal(spoken.at(-1), '客厅空调已设置好。')
    assert.equal(agents.created.length, 0, '设备直控不需要共享工作区')
    await bridge.disposeAll()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
