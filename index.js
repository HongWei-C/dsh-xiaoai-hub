/**
 * dsh-xiaoai-hub（小爱中枢）—— Host 端
 *
 * 当前阶段：小爱输入先做语音意图路由（设备控制直控 / 工作类进每音箱独立 DSH session / 结果 MiNA 播报），并提供设备面板和真实设备执行层：
 *   · 小米云输入：轮询账号下小爱音箱的对话记录（识别文本），规范化后放最近输入；
 *   · 语音对话：只有「思考xxxx」开头的识别文本才进入各自独立 DSH session（前缀去掉、xxxx 为消息）；所有音箱共用 config.workspace；闲置定时回收（有进行中任务的音箱不回收），映射持久化；语音明确要求新开对话时归档旧 session 并立即新建空 session；
 *   · 设备卡片：按小米家房间/标签栏过滤，类别可改为空调 / 电视 / 音响；原生音响、空调、电视走真实小米云接口，未登录/非原生回退本地状态；
 *   · 意图分类直接调 DSH llm.stream（当前默认模型，不写 session）；工作类交给正常 DSH agent/模型处理；逐音箱播报用 MiNA text_to_speech；长回复先做口播摘要，长任务约每20秒进度播报（过程50字、结果200字）；唤醒词后说「停止任务播报」可停掉当前任务后续语音。还没有插话打断或危险动作二次确认。
 *
 * 提供给客户端的两条 HTTP 路由（本机同源）：
 *   GET  /api/xiaoai-home/state
 *   POST /api/xiaoai-home/devices/action  { id, action }
 *   POST /api/xiaoai-home/devices/kind    { id, kind }   kind = ac | tv | speaker | other
 *   POST /api/xiaoai-home/login/start     { username, password }
 *   POST /api/xiaoai-home/login/otp       { code }
 *   POST /api/xiaoai-home/login/cancel
 */
import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { readFile, stat, unlink } from 'node:fs/promises'
import { join, resolve as resolvePath } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { DemoDeviceStore } from './lib/demo-devices.js'
import { registerDeviceTools } from './lib/device-tools.js'
import { SpeakerService } from './lib/speaker-service.js'
import { MiioClient } from './lib/miio-client.js'
import { AcService } from './lib/ac-service.js'
import { TvService } from './lib/tv-service.js'
import { DeviceLayoutStore } from './lib/device-layout.js'
import { XiaomiLoginSession } from './lib/login-session.js'
import { XiaomiQrLoginSession } from './lib/qr-login-session.js'
import { XiaomiInputService } from './lib/xiaomi-input.js'
import { XiaomiTokenManager } from './lib/xiaomi-token.js'
import { SpeakerSessionBridge, parseThinkingTrigger } from './lib/speaker-session-bridge.js'
import { VoiceSettingsStore } from './lib/voice-settings.js'
import { classifyVoiceIntent } from './lib/voice-intent.js'
import { summarizeSpeech } from './lib/voice-summary.js'
import { LanGuard } from './lib/lan-guard.js'

export const name = 'dsh-xiaoai-hub'
// credentials 必须在 inject 里：冷启动时 credentials-local 可能还没激活，
// 只靠 apply 里的 ctx.get('credentials') 会拿到 undefined，之后一直当成没登录。
export const inject = ['webServer', 'credentials']

const HERE = fileURLToPath(new URL('.', import.meta.url))
const WORKSPACE = join(HERE, '..', '..')
const VERSION = '0.1.0'
// 历史凭证键名：保留旧名，已登录用户的小米 token 才不会丢失。
const CREDENTIAL_KEY = 'dafeiyu-xiaoai/mi-token'

function readMdiIcons() {
  const dir = join(HERE, 'icons', 'devices')
  const icons = {}
  for (const kind of ['ac', 'tv', 'speaker', 'other', 'remote']) {
    try {
      icons[kind] = readFileSync(join(dir, kind + '.svg'), 'utf8')
    } catch {
      /* 缺图时客户端回退内联图标 */
    }
  }
  const models = {}
  const modelsDir = join(dir, 'models')
  try {
    for (const filename of readdirSync(modelsDir)) {
      if (!filename.endsWith('.svg')) continue
      try {
        models[filename.slice(0, -4)] = readFileSync(join(modelsDir, filename), 'utf8')
      } catch {
        /* 单张损坏时回退类型图标 */
      }
    }
  } catch {
    /* 还没有具体型号图标目录 */
  }
  icons.models = models
  return icons
}

function sendJson(res, code, body) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

function sameOriginOk(req) {
  try {
    const host = String(req.headers.host || '').toLowerCase()
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return false
    const from = String(req.headers.origin || req.headers.referer || '')
    if (!from) return true
    return new URL(from).host.toLowerCase() === host
  } catch {
    return false
  }
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw new Error('请求体太大')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  const raw = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

/** 默认是插件仓库内的 work/（已 gitignore），可用 XIAOAI_HOME 覆盖。 */
function runtimeDir() {
  const fromEnv = process.env.XIAOAI_HOME
  return fromEnv && fromEnv.trim() ? fromEnv : join(HERE, 'work')
}

function resolveWorkspaceDir(raw) {
  let input = String(raw || '').trim()
  if (!input) throw new Error('请先配置共享工作区')
  if (input === '~' || input.startsWith('~/') || input.startsWith('~\\')) {
    input = join(homedir(), input.slice(1))
  }
  const dir = resolvePath(WORKSPACE, input)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function apply(ctx, config = {}) {
  const home = runtimeDir()
  mkdirSync(home, { recursive: true })

  // 所有音箱共用工作区：先取插件配置默认值，再由面板保存的 voice-settings.json 覆盖。
  const configuredWorkspace = String(config.workspace || config.cwd || '').trim()
  let configuredSharedWorkspace = ''
  if (configuredWorkspace) {
    try {
      configuredSharedWorkspace = resolveWorkspaceDir(configuredWorkspace)
    } catch (error) {
      console.warn('[dsh-xiaoai-hub] 配置的工作区不可用，已忽略：' + (error?.message || error))
    }
  }
  const voiceSettings = new VoiceSettingsStore({
    file: join(home, 'voice-settings.json'),
    defaultWorkspace: configuredSharedWorkspace,
  })
  let sharedWorkspace = ''
  const savedWorkspace = String(voiceSettings.workspace || '').trim()
  if (savedWorkspace) {
    try {
      sharedWorkspace = resolveWorkspaceDir(savedWorkspace)
      if (voiceSettings.workspace !== sharedWorkspace) voiceSettings.setWorkspace(sharedWorkspace)
    } catch (error) {
      console.warn('[dsh-xiaoai-hub] 已保存的语音工作区不可用，当前视作未配置：' + (error?.message || error))
      try { voiceSettings.clearWorkspace() } catch { /* ignore */ }
    }
  }
  if (!sharedWorkspace && configuredSharedWorkspace) {
    sharedWorkspace = configuredSharedWorkspace
    try { if (voiceSettings.workspace !== sharedWorkspace) voiceSettings.setWorkspace(sharedWorkspace) } catch { /* ignore */ }
  }
  if (!sharedWorkspace) {
    console.warn('[dsh-xiaoai-hub] 尚未配置共享工作区，请到「音响智能」面板选择或填写工作区。')
  }

  const stateFile = join(home, 'devices.json')
  const devicesFile = join(home, 'xiaomi-devices.json')
  const roomsFile = join(home, 'xiaomi-rooms.json')
  const layoutStore = new DeviceLayoutStore(join(home, 'device-layouts.json'))
  layoutStore.load()
  const deviceStore = new DemoDeviceStore(stateFile, {
    devicesFile,
    roomsFile,
  })
  deviceStore.load()

  let credentials = null
  try {
    credentials = typeof ctx.get === 'function' ? ctx.get('credentials') || null : null
  } catch {
    credentials = null
  }
  const tokenPath = process.env.XIAOAI_TOKEN_PATH || join(home, 'mi.token')

  async function readCredentialToken() {
    if (!credentials) return null
    try {
      const record = await credentials.readRecord(CREDENTIAL_KEY)
      if (record && record.kind === 'grant' && record.payload && typeof record.payload === 'object') return record.payload
    } catch {
      /* 读取失败时退回本地 token 文件 */
    }
    return null
  }

  async function saveCredentialToken(token) {
    if (!credentials) throw new Error('DSH credentials service unavailable')
    await credentials.modifyRecord(CREDENTIAL_KEY, async () => ({ kind: 'grant', payload: token }))
  }

  // serviceToken 过期（MiNA HTTP 401）时用登录时保存的 passToken 自动续期。
  const tokenManager = new XiaomiTokenManager({
    readToken: readCredentialToken,
    writeToken: saveCredentialToken,
    statusFile: join(home, 'token-refresh.json'),
  })

  // xiaomiio（全屋设备）不做自动续期：授权过期时 MiioClient 标出 reauthRequired，
  // 面板直接提示重新扫码登录；重新扫码保存新凭据或退出登录后清掉。
  let xiaomiioAuth = { required: false, at: null }
  const markXiaomiioAuthError = () => {
    if (xiaomiioAuth.required) return
    xiaomiioAuth = { required: true, at: Date.now() }
    console.warn('[dsh-xiaoai-hub] xiaomiio 授权已过期，请在小爱中枢面板重新扫码登录')
  }
  const markXiaomiioAuthOk = () => {
    if (xiaomiioAuth.required) xiaomiioAuth = { required: false, at: null }
  }
  const createMiioClient = (token) => new MiioClient({
    token,
    onAuthError: markXiaomiioAuthError,
    onAuthOk: markXiaomiioAuthOk,
  })

  let absorbInFlight = null
  let lastTokenFileWarn = ''

  /**
   * 把登录脚本写的临时 token 文件搬进 DSH credentials，随后删掉明文文件。
   * 同一时刻只跑一次；文件已被另一次接管（例如 watcher 先吃掉了）时，
   * 只要 credentials 里已有记录就按成功返回，不把面板登录误报成保存失败。
   */
  async function absorbTokenFile(info = {}) {
    if (absorbInFlight) return await absorbInFlight
    const run = (async () => {
      let raw
      try {
        raw = await readFile(tokenPath, 'utf8')
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          const existing = await readCredentialToken()
          if (existing) return existing
        }
        throw error
      }
      const token = JSON.parse(raw)
      if (!token || typeof token !== 'object' || Array.isArray(token)) throw new Error('token 文件格式不对')
      const username = info && typeof info.username === 'string' ? info.username.trim() : ''
      if (username) token.username = username.slice(0, 80)
      if (credentials) {
        await saveCredentialToken(token)
        markXiaomiioAuthOk()
        try {
          await unlink(tokenPath)
        } catch {
          /* 文件可能已删除；credentials 记录已是权威来源 */
        }
      }
      return token
    })()
    absorbInFlight = run
    try {
      return await run
    } finally {
      if (absorbInFlight === run) absorbInFlight = null
    }
  }

  /**
   * 终端备用登录脚本只写 work/mi.token，不会通知正在运行的插件。
   * 定时瞄一眼该文件，确认写完（mtime 超过 0.8 秒没动）且面板登录流程空闲时再接管。
   * 面板自己的登录在完成时会直接调 absorbTokenFile，不会和这里抢。
   */
  async function tryAbsorbTokenFile() {
    if (!credentials || absorbInFlight) return false
    if (loginSession.isActive() || qrLoginSession.isActive()) return false
    let info
    try {
      info = await stat(tokenPath)
    } catch {
      return false
    }
    if (Date.now() - info.mtimeMs < 800) return false
    try {
      await absorbTokenFile()
      lastTokenFileWarn = ''
      console.log('[dsh-xiaoai-hub] 已接管登录脚本写的 token 文件')
      return true
    } catch (error) {
      const message = String((error && error.message) || error || '未知错误')
      if (message !== lastTokenFileWarn) {
        lastTokenFileWarn = message
        console.warn('[dsh-xiaoai-hub] 读取登录脚本写的 token 文件失败：' + message)
      }
      return false
    }
  }

  function getHostService(name) {
    try {
      if (typeof ctx.get === 'function') {
        const found = ctx.get(name)
        if (found) return found
      }
    } catch { /* 服务尚未就绪时按不可用处理 */ }
    return ctx[name] || null
  }

  function currentVoiceModelSelection() {
    const chosen = voiceSettings.voiceModel
    if (chosen && chosen.provider && chosen.model) return { ...chosen }
    const defaultModel = getHostService('agentDefaultModel')
    try {
      return defaultModel && typeof defaultModel.currentSelection === 'function'
        ? defaultModel.currentSelection()
        : null
    } catch { return null }
  }

  let voiceModelCatalogCache = { at: 0, items: [] }
  async function getVoiceModelCatalog() {
    if (Date.now() - voiceModelCatalogCache.at < 60 * 1000) return voiceModelCatalogCache.items
    const llm = getHostService('llm')
    if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return voiceModelCatalogCache.items
    try {
      const providers = await Promise.resolve(llm.listProviders())
      const items = []
      for (const provider of providers || []) {
        const providerId = typeof provider === 'string' ? provider : provider && provider.id
        if (!providerId) continue
        try {
          const models = await llm.listModels(providerId)
          for (const model of models || []) {
            if (!model || !model.id) continue
            items.push({
              provider: String(model.provider || providerId),
              model: String(model.id),
              name: String(model.name || model.id),
            })
          }
        } catch { /* 某个路由不可用时仍显示其它路由 */ }
      }
      voiceModelCatalogCache = { at: Date.now(), items }
      return items
    } catch {
      return voiceModelCatalogCache.items
    }
  }

  const MIN_SESSION_IDLE_MS = 30 * 60 * 1000
  const idleConfig = Number(config.sessionIdleTimeout)
  const configuredIdle = Number.isFinite(idleConfig) && idleConfig >= 0 ? idleConfig : MIN_SESSION_IDLE_MS
  const sweepConfig = Number(config.sessionSweepIntervalMs)
  const speakerSessions = new SpeakerSessionBridge({
    file: join(home, 'speaker-sessions.json'),
    workspace: sharedWorkspace,
    getAgents: () => getHostService('agents'),
    getPresets: () => getHostService('agentPresets'),
    getTitle: () => getHostService('sessionTitle'),
    getPersistence: () => getHostService('sessionPersistence'),
    isSpeakerEnabled: (speakerKey) => voiceSettings.isEnabled(speakerKey),
    getWakeWord: () => voiceSettings.wakeWord,
    getStopWord: () => voiceSettings.stopWord,
    getStopTaskWord: () => voiceSettings.stopTaskWord,
    getConfirmWords: () => voiceSettings.confirmWords,
    getCancelWords: () => voiceSettings.cancelWords,
    getTaskBroadcastTimeoutMinutes: () => voiceSettings.taskBroadcastTimeoutMinutes,
    getVoiceModel: () => voiceSettings.voiceModel,
    getVoicePrompt: () => voiceSettings.voicePrompt,
    getWorkspaceRegistry: () => getHostService('workspaceRegistry'),
    classifyIntent: (input) => {
      const speakingDevice = speakerDeviceForVoice(input.speakerKey)
      return classifyVoiceIntent({
        text: input.text,
        store: deviceStore,
        llm: getHostService('llm'),
        defaultSelection: currentVoiceModelSelection,
        context: {
          speakerName: input.speakerName || (speakingDevice && speakingDevice.name) || '',
          currentRoom: (speakingDevice && speakingDevice.room) || '',
        },
      })
    },
    executeDeviceIntent: (intent) => executeVoiceDeviceIntent(intent),
    isTtsEnabled: (speakerKey) => voiceSettings.isTtsEnabled(speakerKey),
    speak: (input) => speakVoiceReply(input),
    summarizeSpeech: (input) => summarizeVoiceReply(input),
    stopSpeaking: (input) => stopVoiceReply(input),
    // 语音会话至少保留 30 分钟；更短的配置自动提升到 30 分钟，0 仍表示不自动回收。
    idleTimeoutMs: configuredIdle === 0 ? 0 : Math.max(configuredIdle, MIN_SESSION_IDLE_MS),
    sweepIntervalMs: Number.isFinite(sweepConfig) && sweepConfig > 0 ? sweepConfig : 60 * 1000,
    maxQueue: Number(config.maxQueue) > 0 ? Number(config.maxQueue) : 20,
    preset: typeof config.preset === 'string' ? config.preset : '',
  })
  let workspacePickerAbort = null

  const lanGuard = new LanGuard({
    getToken: readCredentialToken,
    createMiio: createMiioClient,
  })

  const inputService = new XiaomiInputService({
    tokenPath,
    tokenLoader: credentials ? readCredentialToken : null,
    renewToken: credentials ? (sid, failedServiceToken) => tokenManager.renew(sid, failedServiceToken) : null,
    pollIntervalMs: Number(config.pollIntervalMs) > 0 ? Number(config.pollIntervalMs) : 1500,
    onEvent: async (event) => {
      try {
        // 对带唤醒词的语音、以及等待二次确认时该音箱的免唤醒回答做局域网安检：同网段 + ICMP 可达 + ARP MAC 与云端一致。
        // 未通过时直接丢弃，不进入队列、不走分类、不会触发停止词或设备控制。
        const hasWake = !!parseThinkingTrigger(event.text, voiceSettings.wakeWord)
        const awaitingConfirmation = speakerSessions.awaitingConfirmation(event.speakerKey)
        if (hasWake || awaitingConfirmation) {
          const device = speakerDeviceForVoice(event.speakerKey)
          const did = device ? String(device.did || device.id || '') : ''
          const lan = await lanGuard.check(did)
          if (!lan.ok) {
            speakerSessions.noteLanBlocked(lan.reason)
            return
          }
        }
        // 只有「思考xxxx」由 bridge 过滤并进入对应音箱的 DSH 对话；其余只留在最近输入。
        speakerSessions.enqueue(event)
      } catch (error) {
          console.warn('[dsh-xiaoai-hub] 语音送入对话失败：' + (error?.message || error))
      }
    },
  })

  const loginSession = new XiaomiLoginSession({
    tokenPath,
    onTokenReady: absorbTokenFile,
    pythonPath: typeof config.pythonPath === 'string' ? config.pythonPath : null,
  })
  const qrLoginSession = new XiaomiQrLoginSession({
    tokenPath,
    onTokenReady: absorbTokenFile,
    pythonPath: typeof config.pythonPath === 'string' ? config.pythonPath : null,
  })

  const speakerService = new SpeakerService({
    store: deviceStore,
    getToken: readCredentialToken,
    pollIntervalMs: Number(config.speakerPollIntervalMs) > 0 ? Number(config.speakerPollIntervalMs) : 3000,
    createMiio: createMiioClient,
  })
  const acService = new AcService({
    store: deviceStore,
    getToken: readCredentialToken,
    createMiio: createMiioClient,
  })
  const tvService = new TvService({
    store: deviceStore,
    getToken: readCredentialToken,
    createMiio: createMiioClient,
  })

  async function refreshDeviceState(id) {
    const device = deviceStore.getDevice(id)
    if (!device) return { ok: false, error: '找不到这个设备' }
    if (device.kind === 'speaker' && speakerService.isNativeSpeaker(device)) {
      await speakerService.refreshAll({ force: true, ids: [device.id] })
      return { ok: true, localOnly: false, message: '音箱状态已刷新', device: deviceStore.getDevice(device.id) || device }
    }
    if (device.kind === 'ac') {
      // 红外空调 MIoT 规格只有 write-only 的 ir-mode / ir-temperature，实机 getProps
      // 也返回 -704030013；不能伪造真实运行状态，只刷新设备清单里的在线位。
      try {
        const token = await readCredentialToken()
        if (!token || !token.xiaomiio) return { ok: false, error: '尚未登录小米账号' }
        const list = await createMiioClient(token).deviceList()
        const raw = list.find((x) => String(x.did) === device.id)
        if (!raw) return { ok: false, error: '小米云设备列表里没有找到这台空调' }
        let updated = deviceStore.setDeviceOnline(device.id, !!raw.isOnline) || device
        if (raw.name && String(raw.name) !== updated.name) {
          updated = deviceStore.setDeviceName(device.id, String(raw.name)) || updated
        }
        return { ok: true, localOnly: true, message: '已刷新在线状态', device: updated }
      } catch (e) {
        return { ok: false, error: '刷新空调状态失败：' + String((e && e.message) || e) }
      }
    }
    return { ok: false, error: '该设备类型暂不支持单独刷新' }
  }

  async function actDevice(id, action, args = {}) {
    const gate = await ensureLocalDeviceControl()
    if (!gate.ok) return gate
    const device = deviceStore.getDevice(id)
    if (!device) return { ok: false, error: '找不到这个设备' }
    if (action === 'refresh') {
      const res = await refreshDeviceState(id)
      if (!res.ok) return res
      const lastAction = { action, label: res.message || '已刷新', at: Date.now() }
      return {
        ok: true,
        localOnly: res.localOnly !== false,
        device: { ...res.device, lastAction },
        lastAction,
      }
    }
    if (acService.isNativeAc(device)) {
      const token = await readCredentialToken()
      // 测试/未登录时保留旧的本地回退；正常登录后全部走真实红外动作。
      if (token && token.xiaomiio) return acService.act(device, action, args)
    }
    if (tvService.isNativeTv(device)) {
      const token = await readCredentialToken()
      if (token && token.xiaomiio) return tvService.act(device, action, args)
    }
    if (device.kind === 'speaker' && speakerService.isNativeSpeaker(device)) {
      return speakerService.act(device, action, args)
    }
    const result = deviceStore.act(id, action, args)
    return result.ok ? { ...result, localOnly: true } : result
  }

  function deviceActionSpeechLabel(action, result) {
    const fromResult = result && (result.label || (result.device && result.device.lastAction && result.device.lastAction.label))
    if (fromResult) return String(fromResult)
    if (action === 'refresh') return '已刷新'
    return '已执行'
  }

  /** 设备控制类语音：一次意图里的多个动作依次直控，并拼成一句短播报。 */
  async function executeVoiceDeviceIntent(intent) {
    const calls = Array.isArray(intent && intent.actions) ? intent.actions : []
    if (!calls.length) return { ok: false, count: 0, message: '没有可执行的设备动作。' }
    const parts = []
    let count = 0
    let allOk = true
    for (const call of calls) {
      const device = deviceStore.getDevice(String(call.deviceId || ''))
      let result = null
      try {
        result = await actDevice(String(call.deviceId || ''), String(call.action || ''), call.args || {})
      } catch (error) {
        result = { ok: false, error: String((error && error.message) || error) }
      }
      const name = (device && device.name) || call.deviceName || '设备'
      if (result && result.ok) {
        count += 1
        parts.push(name + '，' + deviceActionSpeechLabel(call.action, result))
      } else {
        allOk = false
        parts.push(name + '操作失败：' + ((result && result.error) || '未知错误'))
      }
    }
    return { ok: allOk, count, message: parts.join('；') }
  }

  function speakerDeviceForVoice(speakerKey) {
    let speaker = null
    try {
      speaker = (inputService.snapshot().speakers || []).find((s) => s.key === speakerKey) || null
    } catch { speaker = null }
    if (!speaker) return null
    const devices = deviceStore.snapshot().devices.filter((d) => d.kind === 'speaker')
    if (speaker.miotDID) {
      const byDid = devices.find((d) => String(d.id) === String(speaker.miotDID) || String(d.did) === String(speaker.miotDID))
      if (byDid) return byDid
    }
    const byName = devices.find((d) => d.name === speaker.name)
    if (byName) return byName
    const hardware = String(speaker.hardware || '').toLowerCase()
    return hardware ? devices.find((d) => String(d.model || '').toLowerCase().includes(hardware)) || null : null
  }

  async function speakVoiceReply({ speakerKey, text, maxChars }) {
    const device = speakerDeviceForVoice(speakerKey)
    if (!device) return { ok: false, error: '找不到对应的小爱音箱设备' }
    return await speakerService.speak(device, text, { maxChars })
  }

  async function summarizeVoiceReply({ text }) {
    return await summarizeSpeech({
      text,
      llm: getHostService('llm'),
      defaultSelection: currentVoiceModelSelection,
    })
  }

  async function stopVoiceReply({ speakerKey }) {
    const device = speakerDeviceForVoice(speakerKey)
    if (!device) return { ok: false, error: '找不到对应的小爱音箱设备' }
    return await speakerService.stopSpeaking(device)
  }

  let deviceLanCache = { at: 0, result: { ok: false, error: '尚未检查局域网安全门' } }
  async function ensureLocalDeviceControl() {
    const now = Date.now()
    if (now - deviceLanCache.at < 5000) return deviceLanCache.result
    let speakers = []
    try { speakers = deviceStore.listByKind('speaker') || [] } catch { speakers = [] }
    let reason = '未发现可用于确认本机位置的小爱音箱'
    for (const speaker of speakers) {
      const did = String(speaker && (speaker.did || speaker.id) || '')
      if (!did) continue
      try {
        const check = await lanGuard.check(did)
        if (check.ok) {
          deviceLanCache = { at: Date.now(), result: { ok: true } }
          return deviceLanCache.result
        }
        reason = check.reason || reason
      } catch (error) {
        reason = String((error && error.message) || error).slice(0, 160)
      }
    }
    const result = {
      ok: false,
      error: '局域网安全门未通过：本机不在小爱音箱所在的局域网，已拒绝 AI 设备操作（' + reason + '）',
    }
    deviceLanCache = { at: Date.now(), result }
    console.warn('[dsh-xiaoai-hub] 设备控制局域网安检未通过：' + reason)
    return result
  }

  registerDeviceTools(ctx, deviceStore, actDevice, async (kind) => {
    // AI 查询音响状态时也按需拉一次；不恢复常驻轮询。
    if (kind === 'speaker') await speakerService.refreshAll({ force: false })
  }, console, ensureLocalDeviceControl)

  const snapshot = async () => {
    deviceStore.refreshInventoryIfChanged()
    let accountId = ''
    let accountUsername = ''
    try {
      const token = await readCredentialToken()
      if (token && token.userId !== undefined && token.userId !== null) accountId = String(token.userId)
      if (token && typeof token.username === 'string') accountUsername = token.username.trim().slice(0, 80)
    } catch {
      /* 未登录/凭据暂不可读时没有自定义布局 */
    }
    const order = layoutStore.getOrder(accountId)
    const tabs = layoutStore.getTabOrder(accountId)
    const ui = layoutStore.getUi(accountId)
    const voiceModels = await getVoiceModelCatalog()
    return {
      ok: true,
      at: Date.now(),
      version: VERSION,
      input: inputService.snapshot(),
      devices: deviceStore.snapshot(order),
      layout: { order, tabs, ui },
      account: { id: accountId, username: accountUsername },
      speakerSync: speakerService.snapshot(),
      speakerSessions: speakerSessions.snapshot(),
      voiceSettings: voiceSettings.snapshot(),
      voiceModels,
      lanGuard: lanGuard.snapshot(),
      login: loginSession.snapshot(),
      loginQr: qrLoginSession.snapshot(),
      tokenRenewal: tokenManager.snapshot(),
      xiaomiioAuth: { reauthRequired: xiaomiioAuth.required, at: xiaomiioAuth.at },
      layers: {
        input: 'xiaomi-cloud',
        scheduler: 'per-speaker-queue',
        decision: 'dsh-agent',
        execution: 'mixed',
        inventory: 'xiaomi-cloud',
      },
    }
  }

  async function handle(req, res) {
    if (!sameOriginOk(req)) return sendJson(res, 403, { ok: false, error: '只接受本机同源请求' })
    const url = new URL(req.url, 'http://127.0.0.1')
    const path = url.pathname.replace(/^\/api\/xiaoai-home/, '') || '/'
    const method = req.method || 'GET'

    if (method === 'GET' && (path === '/' || path === '/state')) {
      return sendJson(res, 200, await snapshot())
    }

    if (method === 'GET' && path === '/icons') {
      return sendJson(res, 200, {
        ok: true,
        source: 'mdi',
        mapping: {
          ac: 'mdi:air-conditioner',
          tv: 'mdi:television',
          speaker: 'mdi:speaker',
          other: 'mdi:help-circle-outline',
          remote: 'mdi:remote',
        },
        icons: readMdiIcons(),
      })
    }

    if (method === 'POST' && path === '/devices/action') {
      let body
      try {
        body = await readJson(req)
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message })
      }
      const id = String(body?.id || '')
      const action = String(body?.action || '')
      const args = body?.args && typeof body.args === 'object' ? body.args : {}
      const result = await actDevice(id, action, args)
      if (!result.ok) return sendJson(res, 400, { ...result, state: await snapshot() })
      return sendJson(res, 200, { ...result, state: await snapshot() })
    }

    if (method === 'POST' && path === '/speakers/refresh') {
      let body = {}
      try {
        body = await readJson(req)
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message })
      }
      await speakerService.refreshAll({ force: body?.force === true })
      return sendJson(res, 200, { ok: true, state: await snapshot() })
    }

    if (method === 'POST' && path === '/devices/refresh') {
      let body = {}
      try {
        body = await readJson(req)
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message })
      }
      const result = await refreshDeviceState(String(body?.id || ''))
      if (!result.ok) return sendJson(res, 400, { ok: false, error: result.error, state: await snapshot() })
      return sendJson(res, 200, { ok: true, message: result.message, state: await snapshot() })
    }

    if (method === 'POST' && path === '/layout') {
      let body = {}
      try {
        body = await readJson(req)
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message })
      }
      const token = await readCredentialToken()
      const accountId = token && token.userId !== undefined && token.userId !== null ? String(token.userId) : ''
      if (!accountId) return sendJson(res, 400, { ok: false, error: '尚未登录小米账号' })
      const current = deviceStore.snapshot()
      if (Array.isArray(body?.order)) {
        const known = current.devices.map((d) => d.id)
        const knownSet = new Set(known)
        const order = []
        const seen = new Set()
        const add = (raw) => {
          const id = String(raw || '')
          if (!knownSet.has(id) || seen.has(id)) return
          seen.add(id)
          order.push(id)
        }
        for (const id of body.order) add(id)
        // 未提交的新设备/旧布局设备按此前布局和设备清单顺序补在后面，避免丢卡片。
        for (const id of layoutStore.getOrder(accountId)) add(id)
        for (const id of known) add(id)
        layoutStore.setOrder(accountId, order)
      }
      if (Array.isArray(body?.tabs)) {
        const tabKeyOf = (room) => 'room:' + String(room.roomId || room.name || '未分配')
        const defaults = ['all', ...(current.rooms || []).map(tabKeyOf)]
        const valid = new Set(defaults)
        const tabs = []
        const seen = new Set()
        const add = (raw) => {
          const key = String(raw || '')
          if (!valid.has(key) || seen.has(key)) return
          seen.add(key)
          tabs.push(key)
        }
        for (const key of body.tabs) add(key)
        for (const key of layoutStore.getTabOrder(accountId)) add(key)
        for (const key of defaults) add(key)
        layoutStore.setTabOrder(accountId, tabs)
      }
      if (body?.ui && typeof body.ui === 'object') {
        const patch = {}
        if (typeof body.ui.settingsOpen === 'boolean') patch.settingsOpen = body.ui.settingsOpen
        if (typeof body.ui.devicesOpen === 'boolean') patch.devicesOpen = body.ui.devicesOpen
        if (typeof body.ui.roomTab === 'string') {
          const valid = new Set(['all', ...(current.rooms || []).map((room) => 'room:' + String(room.roomId || room.name || '未分配'))])
          if (valid.has(body.ui.roomTab)) patch.roomTab = body.ui.roomTab
        }
        if (Object.keys(patch).length) layoutStore.setUi(accountId, patch)
      }
      return sendJson(res, 200, { ok: true, state: await snapshot() })
    }

    if (method === 'POST' && path === '/devices/kind') {
      let body
      try {
        body = await readJson(req)
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message })
      }
      const id = String(body?.id || '')
      const kind = String(body?.kind || '')
      const result = deviceStore.setKind(id, kind)
      if (!result.ok) return sendJson(res, 400, { ...result, state: await snapshot() })
      if (kind === 'speaker') void speakerService.refreshAll()
      return sendJson(res, 200, { ...result, state: await snapshot() })
    }

    if (method === 'POST' && path === '/voice/settings') {
      let body = {}
      try {
        body = await readJson(req)
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message })
      }
      let changed = false
      if (Object.prototype.hasOwnProperty.call(body, 'wakeWord')) {
        try {
          voiceSettings.setWakeWord(body.wakeWord)
          changed = true
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e?.message || '唤醒词无效' })
        }
      }
      if (Object.prototype.hasOwnProperty.call(body, 'stopWord')) {
        try {
          voiceSettings.setStopWord(body.stopWord)
          changed = true
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e?.message || '终止播报词无效' })
        }
      }
      if (Object.prototype.hasOwnProperty.call(body, 'stopTaskWord')) {
        try {
          voiceSettings.setStopTaskWord(body.stopTaskWord)
          changed = true
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e?.message || '停止任务词无效' })
        }
      }
      if (Object.prototype.hasOwnProperty.call(body, 'confirmWords')) {
        try {
          voiceSettings.setConfirmWords(body.confirmWords)
          changed = true
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e?.message || '确认词无效' })
        }
      }
      if (Object.prototype.hasOwnProperty.call(body, 'cancelWords')) {
        try {
          voiceSettings.setCancelWords(body.cancelWords)
          changed = true
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e?.message || '取消词无效' })
        }
      }
      if (Object.prototype.hasOwnProperty.call(body, 'taskBroadcastTimeoutMinutes')) {
        try {
          voiceSettings.setTaskBroadcastTimeoutMinutes(body.taskBroadcastTimeoutMinutes)
          changed = true
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e?.message || '任务播报时限无效' })
        }
      }
      if (Object.prototype.hasOwnProperty.call(body, 'voiceModel')) {
        try {
          voiceSettings.setVoiceModel(body.voiceModel)
          changed = true
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e?.message || '语音模型无效' })
        }
      }
      if (Object.prototype.hasOwnProperty.call(body, 'voicePrompt')) {
        try {
          voiceSettings.setVoicePrompt(body.voicePrompt)
          changed = true
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e?.message || '语音提示词无效' })
        }
      }
      if (Object.prototype.hasOwnProperty.call(body, 'workspace')) {
        const raw = String(body.workspace || '').trim()
        if (!raw) return sendJson(res, 400, { ok: false, error: '工作区路径不能为空' })
        let next
        try {
          next = resolveWorkspaceDir(raw, sharedWorkspace)
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: '工作区不可用：' + (e?.message || e) })
        }
        if (next !== sharedWorkspace) {
          try {
            voiceSettings.setWorkspace(next)
            await speakerSessions.setWorkspace(next)
            sharedWorkspace = next
            changed = true
          } catch (e) {
            return sendJson(res, 400, { ok: false, error: '保存工作区失败：' + (e?.message || e) })
          }
        }
        changed = true
      }
      const touchSpeaker = Object.prototype.hasOwnProperty.call(body, 'speakerKey')
        || Object.prototype.hasOwnProperty.call(body, 'enabled')
        || Object.prototype.hasOwnProperty.call(body, 'ttsEnabled')
      if (touchSpeaker) {
        const key = String(body.speakerKey || '').trim()
        const known = new Set([
          ...inputService.snapshot().speakers.map((s) => s.key),
          ...speakerSessions.snapshot().sessions.map((s) => s.speakerKey),
        ])
        if (!/^[0-9a-f]{16}$/.test(key) || !known.has(key)) {
          return sendJson(res, 400, { ok: false, error: '找不到这个音箱' })
        }
        let savedSpeaker = false
        if (Object.prototype.hasOwnProperty.call(body, 'enabled')) {
          if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值' })
          try {
            voiceSettings.setSpeakerEnabled(key, body.enabled)
            speakerSessions.setSpeakerEnabled(key, body.enabled)
            savedSpeaker = true
          } catch (e) {
            return sendJson(res, 400, { ok: false, error: '保存音箱开关失败：' + (e?.message || e) })
          }
        }
        if (Object.prototype.hasOwnProperty.call(body, 'ttsEnabled')) {
          if (typeof body.ttsEnabled !== 'boolean') return sendJson(res, 400, { ok: false, error: 'ttsEnabled 必须是布尔值' })
          try {
            voiceSettings.setSpeakerTtsEnabled(key, body.ttsEnabled)
            savedSpeaker = true
          } catch (e) {
            return sendJson(res, 400, { ok: false, error: '保存语音播报开关失败：' + (e?.message || e) })
          }
        }
        if (!savedSpeaker) return sendJson(res, 400, { ok: false, error: '没有可保存的音箱设置' })
        changed = true
      }
      if (!changed) return sendJson(res, 400, { ok: false, error: '没有可保存的设置' })
      return sendJson(res, 200, { ok: true, state: await snapshot() })
    }

    if (method === 'POST' && path === '/voice/pick-workspace') {
      if (workspacePickerAbort) return sendJson(res, 409, { ok: false, error: '已有系统文件夹选择窗口正在打开' })
      const picker = getHostService('directoryPicker')
      let capability = null
      try { capability = picker && typeof picker.capability === 'function' ? picker.capability() : null } catch { capability = null }
      if (!capability || capability.kind !== 'native' || typeof capability.pick !== 'function') {
        return sendJson(res, 400, { ok: false, error: '当前环境不支持系统文件夹选择，请手动输入工作区路径' })
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 5 * 60 * 1000)
      workspacePickerAbort = controller
      try {
        const picked = await capability.pick(controller.signal)
        return sendJson(res, 200, { ok: true, workspace: typeof picked === 'string' && picked.trim() ? picked.trim() : null })
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: '选择工作区失败：' + (e?.message || e) })
      } finally {
        clearTimeout(timer)
        if (workspacePickerAbort === controller) workspacePickerAbort = null
      }
    }

    if (method === 'POST' && path === '/input/poll') {
      // 只是提前催一次轮询，便于调试；不需要鉴权以外的参数。
      await inputService.pollOnce()
      return sendJson(res, 200, await snapshot())
    }

    if (method === 'POST' && path === '/login/start') {
      let body
      try {
        body = await readJson(req)
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message })
      }
      const username = String(body?.username || '')
      const password = String(body?.password || '')
      try { if (body) body.password = '' } catch { /* ignore */ }
      if (qrLoginSession.isActive()) {
        return sendJson(res, 409, { ok: false, error: '已有一次扫码登录正在进行，请等待或取消。', login: loginSession.snapshot(), loginQr: qrLoginSession.snapshot() })
      }
      let login
      try {
        login = loginSession.start(username, password)
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message, login: loginSession.snapshot() })
      }
      if (!login) return sendJson(res, 409, { ok: false, error: '已有一次登录正在进行，请等待或取消。', login: loginSession.snapshot() })
      return sendJson(res, 200, { ok: true, login })
    }

    if (method === 'POST' && path === '/login/qr/start') {
      if (['working', 'otp_required', 'saving'].includes(loginSession.snapshot().phase)) {
        return sendJson(res, 409, { ok: false, error: '已有一次账号密码登录正在进行，请等待或取消。', login: loginSession.snapshot(), loginQr: qrLoginSession.snapshot() })
      }
      if (qrLoginSession.isActive()) return sendJson(res, 200, { ok: true, loginQr: qrLoginSession.snapshot() })
      let loginQr
      try {
        loginQr = qrLoginSession.start()
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message, loginQr: qrLoginSession.snapshot() })
      }
      if (!loginQr) return sendJson(res, 409, { ok: false, error: '已有一次登录正在进行，请等待或取消。', loginQr: qrLoginSession.snapshot() })
      return sendJson(res, 200, { ok: true, loginQr })
    }

    if (method === 'POST' && path === '/login/otp') {
      let body
      try {
        body = await readJson(req)
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message })
      }
      try {
        const login = loginSession.submitOtp(body?.code)
        return sendJson(res, 200, { ok: true, login })
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message, login: loginSession.snapshot() })
      }
    }

    if (method === 'POST' && path === '/login/cancel') {
      return sendJson(res, 200, { ok: true, login: loginSession.cancel(), loginQr: qrLoginSession.cancel() })
    }

    if (method === 'POST' && path === '/login/logout') {
      loginSession.cancel()
      qrLoginSession.cancel()
      try {
        if (credentials) await credentials.deleteRecord(CREDENTIAL_KEY)
        markXiaomiioAuthOk()
        try { await unlink(tokenPath) } catch { /* 可能已经迁走或不存在 */ }
        try { await unlink(devicesFile) } catch { /* 没有缓存 */ }
        try { await unlink(roomsFile) } catch { /* 没有缓存 */ }
        deviceStore.clearAll()
        inputService.clearSessionState()
        speakerService.reset()
        await inputService.pollOnce()
        return sendJson(res, 200, { ok: true, login: loginSession.snapshot(), loginQr: qrLoginSession.snapshot(), state: await snapshot() })
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: '退出登录失败：' + (e?.message || e) })
      }
    }

    return sendJson(res, 404, { ok: false, error: '没有这个接口：' + (method + ' ' + path) })
  }

  try {
    ctx.effect(
      () =>
        ctx.webServer.register({
          kind: 'prefix',
          path: '/api/xiaoai-home',
          handler: (req, res) => {
            handle(req, res).catch((e) => {
              try {
                sendJson(res, 500, { ok: false, error: String(e?.message || e) })
              } catch {
                /* 连接已经断开 */
              }
            })
          },
        }),
        'dsh-xiaoai-hub: /api/xiaoai-home 路由',
    )
  } catch (e) {
    console.warn('[dsh-xiaoai-hub] HTTP 路由没挂上：' + (e?.message || e))
  }

  ctx.effect(() => {
    let disposed = false
    let tokenFileTimer = null
    // 先接管终端备用登录留下的 work/mi.token（若有），再开始轮询，避免旧 token 的续期和它抢写。
    // 之后定时看一眼，终端登录脚本正在运行时也能被接管。
    void (async () => {
      await tryAbsorbTokenFile()
      if (disposed) return
      inputService.start()
      speakerService.start()
      speakerSessions.start()
      tokenFileTimer = setInterval(() => { void tryAbsorbTokenFile() }, 1500)
      tokenFileTimer.unref?.()
    })()
    return () => {
      disposed = true
      if (tokenFileTimer) clearInterval(tokenFileTimer)
      inputService.stop().catch(() => {})
      speakerService.stop().catch(() => {})
      void speakerSessions.disposeAll().catch(() => {})
      try { workspacePickerAbort?.abort() } catch { /* ignore */ }
      loginSession.dispose()
      qrLoginSession.dispose()
    }
    }, 'dsh-xiaoai-hub: 小爱云端输入轮询')

  console.log('[dsh-xiaoai-hub] v' + VERSION + ' 已挂载：输入轮询 + 侧栏主面板（音响/空调/电视真实控制 + 本地回退）')
}
