/**
 * 小爱语音 → DSH 对话框。
 *
 * 参考 QQ 机器人的会话设计：
 *   - 每个音箱一个独立 session（sessionKey = 稳定 speakerKey，sessionId = session-<uuid>）
 *   - 同工作区：所有音箱共用 config.workspace；文件落到 workspace，语音进各自对话框
 *   - 映射持久化到 speaker-sessions.json：重启/空闲回收后仍恢复同一个对话
 *   - 同音箱消息串行：一条 followup 等 whenIdle 后才发下一条
 *   - 闲置回收：定时取消并 dispose 长时间无活动且没有进行中任务的 live agent；映射和磁盘对话保留
 *   - 工作区变了：下一次输入为这台音箱创建新 session，旧对话留在旧工作区不删除
 *   - 语音要求新开对话：先归档旧 session，再为这台音箱创建新的空 session
 *
 * 不直接调用 DeepSeek：followup 进入正常 DSH session，由 DSH 默认 agent/模型处理。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { extractAssistantReply, toSpeechText } from './speech-text.js'
import { SPEECH_SUMMARY_THRESHOLD } from './voice-summary.js'
import { DEFAULT_STOP_TASK_WORD, DEFAULT_CONFIRM_WORDS, DEFAULT_CANCEL_WORDS } from './voice-settings.js'
import { requiresVoiceConfirmation } from './voice-intent.js'

const STORE_VERSION = 1

function commandText(value) {
  return String(value || '').trim().replace(/[。.!！?？\s]+$/u, '')
}

export function mintSessionId() {
  return 'session-' + randomUUID()
}

export const DEFAULT_WAKE_WORD = '思考'
export const DEFAULT_STOP_WORD = '停止任务播报'
export const DEFAULT_TASK_BROADCAST_MINUTES = 10
export const DEFAULT_PROGRESS_INTERVAL_MS = 20000
export const DEFAULT_PROGRESS_BACKOFF = 1.5

export function nextProgressDelayMs(previousMs, factor = DEFAULT_PROGRESS_BACKOFF) {
  const base = Number.isFinite(Number(previousMs)) && Number(previousMs) > 0 ? Number(previousMs) : DEFAULT_PROGRESS_INTERVAL_MS
  const multiplier = Number.isFinite(Number(factor)) && Number(factor) > 1 ? Number(factor) : DEFAULT_PROGRESS_BACKOFF
  return Math.max(1, Math.round(base * multiplier))
}

/** 只有以唤醒词开头且后面还有内容的识别文本才算给 DSH 的指令；返回去掉唤醒词后的正文。 */
export function parseThinkingTrigger(text, wakeWord = DEFAULT_WAKE_WORD) {
  const raw = String(text ?? '').trim()
  const trigger = String(wakeWord ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 32) || DEFAULT_WAKE_WORD
  if (!raw.startsWith(trigger)) return null
  // 唤醒词后面的空白/冒号/逗号/加号只当分隔符剥掉，避免把「唤醒词+」误当正文。
  const prompt = raw.slice(trigger.length).trim().replace(/^[+＋:：,，、]\s*/, '').trim()
  return prompt || null
}

function cleanText(value, max = 8000) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max)
}

function errorText(error) {
  return String((error && error.message) || error || '未知错误').replace(/\s+/g, ' ').slice(0, 240)
}

export class SpeakerSessionBridge {
  constructor({
    file,
    workspace,
    getAgents,
    getPresets = null,
    getTitle = null,
    getPersistence = null,
    isSpeakerEnabled = null,
    getWakeWord = null,
    getStopWord = null,
    getStopTaskWord = null,
    getConfirmWords = null,
    getCancelWords = null,
    getTaskBroadcastTimeoutMinutes = null,
    getVoiceModel = null,
    getVoicePrompt = null,
    getWorkspaceRegistry = null,
    classifyIntent = null,
    executeDeviceIntent = null,
    isTtsEnabled = null,
    speak = null,
    summarizeSpeech = null,
    stopSpeaking = null,
    progressIntervalMs = DEFAULT_PROGRESS_INTERVAL_MS,
    progressBackoffFactor = DEFAULT_PROGRESS_BACKOFF,
    confirmationTimeoutMs = 20000,
    idleTimeoutMs = 30 * 60 * 1000,
    sweepIntervalMs = 60 * 1000,
    maxQueue = 20,
    preset = '',
    logger = console,
    now = Date.now,
    createId = mintSessionId,
  }) {
    this.file = file
    this.workspace = workspace
    this._getAgents = getAgents
    this._getPresets = getPresets
    this._getTitle = getTitle
    this._getPersistence = getPersistence
    this._isSpeakerEnabled = isSpeakerEnabled
    this._getWakeWord = getWakeWord
    this._getStopWord = getStopWord
    this._getStopTaskWord = getStopTaskWord
    this._getConfirmWords = getConfirmWords
    this._getCancelWords = getCancelWords
    this._getTaskBroadcastTimeoutMinutes = getTaskBroadcastTimeoutMinutes
    this._getVoiceModel = getVoiceModel
    this._getVoicePrompt = getVoicePrompt
    this._getWorkspaceRegistry = getWorkspaceRegistry
    this._classifyIntent = classifyIntent
    this._executeDeviceIntent = executeDeviceIntent
    this._isTtsEnabled = isTtsEnabled
    this._speak = speak
    this._summarizeSpeech = summarizeSpeech
    this._stopSpeaking = stopSpeaking
    this.progressIntervalMs = Number.isFinite(Number(progressIntervalMs)) && Number(progressIntervalMs) >= 0
      ? Number(progressIntervalMs)
      : DEFAULT_PROGRESS_INTERVAL_MS
    this.progressBackoffFactor = Number.isFinite(Number(progressBackoffFactor)) && Number(progressBackoffFactor) > 1
      ? Number(progressBackoffFactor)
      : DEFAULT_PROGRESS_BACKOFF
    this.idleTimeoutMs = Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) >= 0
      ? Number(idleTimeoutMs)
      : 30 * 60 * 1000
    this.sweepIntervalMs = Number.isFinite(Number(sweepIntervalMs)) && Number(sweepIntervalMs) > 0
      ? Number(sweepIntervalMs)
      : 60 * 1000
    this.maxQueue = Number.isFinite(Number(maxQueue)) && Number(maxQueue) > 0 ? Math.floor(Number(maxQueue)) : 20
    this.preset = preset || ''
    this.logger = logger
    this.now = now
    this._createId = createId
    this._records = new Map()
    this._inflight = new Map()
    this._queues = new Map()
    this._timer = null
    this._closed = false
    this._lastError = ''
    this._delivered = 0
    this._created = 0
    this._resumed = 0
    this._evicted = 0
    this._dropped = 0
    this._ignored = 0
    this._blocked = new Set()
    this._blockedCount = 0
    this._deviceIntents = 0
    this._deviceActions = 0
    this._newSessionCommands = 0
    this._archivedSessions = 0
    this._workReplies = 0
    this._spoken = 0
    this._speakErrors = 0
    this._classifyErrors = 0
    this._lastSpeakError = ''
    this._progressReports = 0
    this._stopSpeechCommands = 0
    this._taskTimeouts = 0
    this._lanBlocked = 0
    this._taskStops = 0
    this._confirmationsRequested = 0
    this._confirmationsConfirmed = 0
    this._confirmationsCancelled = 0
    this._speechSummaries = 0
    this._summaryFallbacks = 0
    this._activeTasks = new Map()
    this._pendingConfirms = new Map()
    this.confirmationTimeoutMs = Number.isFinite(Number(confirmationTimeoutMs)) && Number(confirmationTimeoutMs) > 0
      ? Number(confirmationTimeoutMs)
      : 20000
    this._presetPromise = null
    this._workspaces = new Map()
    this._mapping = this._readMapping()
  }

  _readMapping() {
    try {
      if (!existsSync(this.file)) return { version: STORE_VERSION, sessions: {} }
      const raw = JSON.parse(readFileSync(this.file, 'utf8'))
      const sessions = {}
      if (raw && raw.sessions && typeof raw.sessions === 'object') {
        for (const [key, value] of Object.entries(raw.sessions)) {
          if (!value || typeof value.sessionId !== 'string' || !value.sessionId) continue
          sessions[key] = {
            sessionId: value.sessionId,
            speakerName: typeof value.speakerName === 'string' ? value.speakerName : '',
            hardware: typeof value.hardware === 'string' ? value.hardware : '',
            workspace: typeof value.workspace === 'string' ? value.workspace : '',
            createdAt: Number(value.createdAt) || 0,
            updatedAt: Number(value.updatedAt) || 0,
          }
        }
      }
      return { version: STORE_VERSION, sessions }
    } catch (error) {
      this._warn('读取音箱会话映射失败，将从空映射开始：' + errorText(error))
      return { version: STORE_VERSION, sessions: {} }
    }
  }

  _saveMapping() {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = this.file + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp'
    writeFileSync(tmp, JSON.stringify({ version: STORE_VERSION, sessions: this._mapping.sessions }, null, 2) + '\n', 'utf8')
    renameSync(tmp, this.file)
  }

  _warn(message) {
      try { this.logger?.warn?.('[dsh-xiaoai-hub] ' + message) } catch { /* ignore */ }
  }

  _info(message) {
      try { this.logger?.info?.('[dsh-xiaoai-hub] ' + message) } catch { /* ignore */ }
  }

  _agents() {
    try { return this._getAgents ? this._getAgents() : null } catch { return null }
  }

  _wakeWord() {
    try {
      const word = this._getWakeWord ? this._getWakeWord() : ''
      return String(word || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 32) || DEFAULT_WAKE_WORD
    } catch {
      return DEFAULT_WAKE_WORD
    }
  }

  _stopWord() {
    try {
      const word = this._getStopWord ? this._getStopWord() : ''
      return String(word || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 32) || DEFAULT_STOP_WORD
    } catch {
      return DEFAULT_STOP_WORD
    }
  }

  _stopTaskWord() {
    try {
      const word = this._getStopTaskWord ? this._getStopTaskWord() : ''
      return String(word || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 32) || DEFAULT_STOP_TASK_WORD
    } catch {
      return DEFAULT_STOP_TASK_WORD
    }
  }

  _wordList(value, fallback) {
    const source = Array.isArray(value) ? value : String(value ?? '').split(/[,，、;；\n]+/)
    const out = []
    for (const item of source) {
      const word = String(item ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 32)
      if (word && !out.includes(word)) out.push(word)
    }
    return out.length ? out : fallback.slice()
  }

  _confirmWords() {
    try { return this._wordList(this._getConfirmWords ? this._getConfirmWords() : null, DEFAULT_CONFIRM_WORDS) } catch { return DEFAULT_CONFIRM_WORDS.slice() }
  }

  _cancelWords() {
    try { return this._wordList(this._getCancelWords ? this._getCancelWords() : null, DEFAULT_CANCEL_WORDS) } catch { return DEFAULT_CANCEL_WORDS.slice() }
  }

  awaitingConfirmation(key) {
    return this._pendingConfirms.has(String(key || ''))
  }

  /**
   * 供以后需要二次确认的语音场景调用：播出口播问题后，该音箱的下一条原始识别文本
   * （不需要唤醒词）若匹配配置的确认词/取消词，就直接走对应的回调。
   */
  async requestConfirmation(key, item, { prompt, onConfirm, onCancel, timeoutMs } = {}) {
    if (!key || typeof prompt !== 'string' || !prompt.trim()) return false
    const spoken = await this._speakText(key, item || { speakerName: '', hardware: '' }, prompt)
    if (!spoken) return false
    this._pendingConfirms.set(String(key), {
      onConfirm: typeof onConfirm === 'function' ? onConfirm : null,
      onCancel: typeof onCancel === 'function' ? onCancel : null,
      expiresAt: this.now() + (Number(timeoutMs) > 0 ? Number(timeoutMs) : this.confirmationTimeoutMs),
    })
    this._confirmationsRequested += 1
    return true
  }

  _speakerBlocked(key) {
    if (this._blocked.has(key)) return true
    if (typeof this._isSpeakerEnabled === 'function') {
      try { return this._isSpeakerEnabled(key) === false } catch { return true }
    }
    return false
  }

  noteLanBlocked(reason = '') {
    this._lanBlocked += 1
    if (reason) this._lastError = '局域网安检未通过：' + String(reason).slice(0, 200)
  }

  _wantsSpeech(key) {
    if (this._closed || this._speakerBlocked(key)) return false
    try { return typeof this._isTtsEnabled === 'function' ? this._isTtsEnabled(key) === true : false } catch { return false }
  }

  _taskBroadcastTimeoutMs() {
    try {
      const minutes = Number(this._getTaskBroadcastTimeoutMinutes ? this._getTaskBroadcastTimeoutMinutes() : DEFAULT_TASK_BROADCAST_MINUTES)
      if (Number.isFinite(minutes) && minutes > 0 && minutes <= 1440) return Math.max(1, Math.round(minutes * 60 * 1000))
    } catch { /* use default */ }
    return DEFAULT_TASK_BROADCAST_MINUTES * 60 * 1000
  }

  _voiceModelSelection() {
    let value = null
    try { value = this._getVoiceModel ? this._getVoiceModel() : null } catch { value = null }
    if (!value || typeof value !== 'object') return null
    const provider = String(value.provider || '').trim()
    const model = String(value.model || '').trim()
    if (!provider || !model) return null
    return { provider, model }
  }

  _voicePromptText() {
    try {
      return String(this._getVoicePrompt ? this._getVoicePrompt() : '').trim().slice(0, 4000)
    } catch {
      return ''
    }
  }

  _wrapVoiceSetup(baseSetup) {
    return async (agentCtx, agent) => {
      const result = typeof baseSetup === 'function' ? await baseSetup(agentCtx, agent) : undefined
      try {
        if (agentCtx && agentCtx.systemPrompt && typeof agentCtx.systemPrompt.section === 'function') {
          agentCtx.systemPrompt.section({
            name: 'xiaoai:voice-prompt',
            order: 10250,
            text: () => this._voicePromptText(),
            interpolate: false,
            replacement: '语音提示词配置已更新。',
            retirement: '语音提示词配置已移除。',
          })
        }
      } catch (error) {
        this._warn('注册语音提示词失败：' + errorText(error))
      }
      return result
    }
  }

  _applyVoiceModel(record) {
    const selection = this._voiceModelSelection()
    if (!selection) return
    try {
      if (record && record.agent && record.agent.model && typeof record.agent.model.select === 'function') {
        record.agent.model.select(selection)
      }
    } catch (error) {
      this._warn('应用语音模型失败：' + errorText(error))
    }
  }

  _clearProgress(task) {
    if (task && task.progressTimer) clearTimeout(task.progressTimer)
    if (task) task.progressTimer = null
  }

  _startProgress(key, item, record, task) {
    if (!task || task.progressTimer || task.suppressSpeech || this._closed) return
    if (!Number.isFinite(this.progressIntervalMs) || this.progressIntervalMs <= 0) return
    task.timeoutMs = this._taskBroadcastTimeoutMs()
    task.timeoutAt = task.startedAt + task.timeoutMs
    task.nextDelayMs = this.progressIntervalMs
    task.timedOut = false
    this._scheduleProgress(key, item, record, task)
  }

  _scheduleProgress(key, item, record, task) {
    if (!task || task.progressTimer || task.suppressSpeech || task.timedOut || this._closed) return
    const now = this.now()
    let wait = Math.max(1, Math.round(task.nextDelayMs))
    if (Number.isFinite(task.timeoutAt)) wait = Math.max(0, Math.min(wait, task.timeoutAt - now))
    task.progressTimer = setTimeout(() => {
      task.progressTimer = null
      void this._progressTick(key, item, record, task)
    }, wait)
    task.progressTimer.unref?.()
  }

  async _progressTick(key, item, record, task) {
    if (!task || task.suppressSpeech || task.progressBusy || task.timedOut || this._closed) return
    const now = this.now()
    if (Number.isFinite(task.timeoutAt) && now >= task.timeoutAt) {
      task.timedOut = true
      task.suppressSpeech = true
      this._clearProgress(task)
      this._taskTimeouts += 1
      if (this._wantsSpeech(key)) {
        const minutes = Math.max(1, Math.round(task.timeoutMs / 60000))
        await this._speakText(key, item, `任务已超过 ${minutes} 分钟，后续不再播报，请到会话查看。`, 45)
      }
      return
    }
    if (!this._wantsSpeech(key)) {
      task.nextDelayMs = nextProgressDelayMs(task.nextDelayMs, this.progressBackoffFactor)
      this._scheduleProgress(key, item, record, task)
      return
    }
    task.progressBusy = true
    try {
      const elapsed = Math.max(1, Math.round((this.now() - task.startedAt) / 1000))
      let toolCount = 0
      try {
        const session = record && record.agent && record.agent.session
        const events = session && typeof session.snapshotEvents === 'function' ? session.snapshotEvents(task.beforeSeq) : []
        toolCount = (events || []).filter((event) => event && event.type === 'tool/call').length
      } catch { toolCount = 0 }
      const message = toolCount > 0
        ? `任务进行中，已用时约 ${elapsed} 秒，已执行 ${toolCount} 步工具操作。`
        : `任务进行中，已用时约 ${elapsed} 秒。`
      if (task.suppressSpeech) return
      if (await this._speakText(key, item, message, 45)) this._progressReports += 1
    } finally {
      task.progressBusy = false
    }
    if (!task.suppressSpeech && !task.timedOut) {
      task.nextDelayMs = nextProgressDelayMs(task.nextDelayMs, this.progressBackoffFactor)
      this._scheduleProgress(key, item, record, task)
    }
  }

  _stopTaskBroadcast(key) {
    this._stopSpeechCommands += 1
    const task = this._activeTasks.get(key) || null
    if (task) {
      task.suppressSpeech = true
      this._clearProgress(task)
    }
    if (!this._wantsSpeech(key) || typeof this._stopSpeaking !== 'function') return
    try {
      Promise.resolve(this._stopSpeaking({ speakerKey: key })).then((result) => {
        if (result && result.ok === false) {
          this._speakErrors += 1
          this._lastSpeakError = String(result.error || '停止任务播报失败').slice(0, 240)
          this._warn(this._lastSpeakError)
        }
      }).catch((error) => {
        this._speakErrors += 1
        this._lastSpeakError = '停止任务播报失败：' + errorText(error)
        this._warn(this._lastSpeakError)
      })
    } catch (error) {
      this._speakErrors += 1
      this._lastSpeakError = '停止任务播报失败：' + errorText(error)
      this._warn(this._lastSpeakError)
    }
  }

  async _speakText(key, item, text, maxChars = 195) {
    if (!this._wantsSpeech(key) || typeof this._speak !== 'function') return false
    const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : 195
    const content = toSpeechText(text, limit)
    if (!content) return false
    try {
      const result = await this._speak({
        speakerKey: key,
        speakerName: item.speakerName,
        hardware: item.hardware,
        text: content,
        maxChars: limit,
      })
      if (result && result.ok === false) {
        this._speakErrors += 1
        this._lastSpeakError = String(result.error || '语音播报失败').slice(0, 240)
        this._warn('语音播报失败：' + this._lastSpeakError)
        return false
      }
      this._spoken += 1
      return true
    } catch (error) {
      this._speakErrors += 1
      this._lastSpeakError = errorText(error)
      this._warn('语音播报失败：' + this._lastSpeakError)
      return false
    }
  }

  _deviceConfirmationPrompt(actions) {
    const items = actions.filter(requiresVoiceConfirmation).map((action) => {
      const name = action.deviceName || action.deviceId || '设备'
      if (action.action === 'set_volume') return '把' + name + '音量调到 ' + Number(action.args && action.args.volume) + '%'
      if (action.action === 'volume_up') return '把' + name + '音量调高到约 ' + Number(action.targetVolume) + '%'
      return name + '音量调到 70% 以上'
    })
    const yes = this._confirmWords()[0] || '确定'
    const no = this._cancelWords()[0] || '取消'
    return '需要确认：' + items.join('；') + '。直接回答「' + yes + '」或「' + no + '」即可，不用唤醒词。'
  }

  async _requestDeviceConfirmation(key, item, route) {
    const prompt = this._deviceConfirmationPrompt(route.actions)
    const armed = await this.requestConfirmation(key, item, {
      prompt,
      onConfirm: async () => {
        await this._tryDeviceIntent(key, item, { route: 'device', actions: route.actions }, null, true)
      },
      onCancel: async () => {
        await this._speakText(key, item, '已取消。')
      },
    })
    if (!armed) {
      this._lastError = '音量确认提示播报失败，操作未执行'
      this._warn(this._lastError)
    }
    return true
  }

  async _tryDeviceIntent(key, item, route, task = null, confirmed = false) {
    if (!route || route.route !== 'device' || !Array.isArray(route.actions) || !route.actions.length) return false
    if (typeof this._executeDeviceIntent !== 'function') return false
    if (!confirmed && route.actions.some(requiresVoiceConfirmation)) {
      if (task && task.suppressSpeech) return true
      return await this._requestDeviceConfirmation(key, item, route)
    }
    this._deviceIntents += 1
    let result = null
    try {
      result = await this._executeDeviceIntent({ actions: route.actions, speakerKey: key, speakerName: item.speakerName })
    } catch (error) {
      this._lastError = '语音设备控制失败：' + errorText(error)
      this._warn(this._lastError)
    }
    if (result && result.ok) {
      this._deviceActions += Number(result.count) || route.actions.length
      if (result.message && !(task && task.suppressSpeech)) await this._speakText(key, item, result.message)
    } else {
      const message = (result && (result.message || result.error)) || '设备控制失败，请稍后再试。'
      this._lastError = String(message)
      if (!(task && task.suppressSpeech)) await this._speakText(key, item, String(message))
    }
    return true
  }

  async _handlePendingConfirmation(key, item, task) {
    const pending = this._pendingConfirms.get(key)
    if (!pending) return false
    const command = commandText(item.text)
    const isConfirm = this._confirmWords().some((word) => commandText(word) === command)
    const isCancel = this._cancelWords().some((word) => commandText(word) === command)
    if (this.now() > pending.expiresAt) {
      this._pendingConfirms.delete(key)
      if (isConfirm || isCancel) {
        if (!(task && task.suppressSpeech)) await this._speakText(key, item, '确认已过期，请重新下达指令。')
        return true
      }
      return !!item.fromWake ? false : true
    }
    if (isConfirm || isCancel) {
      this._pendingConfirms.delete(key)
      if (isConfirm) this._confirmationsConfirmed += 1
      else this._confirmationsCancelled += 1
      const callback = isConfirm ? pending.onConfirm : pending.onCancel
      if (typeof callback === 'function') {
        try {
          await callback({ speakerKey: key, item })
        } catch (error) {
          this._lastError = '语音确认回调失败：' + errorText(error)
          this._warn(this._lastError)
        }
      }
      return true
    }
    if (item.fromWake) {
      this._pendingConfirms.delete(key)
      return false
    }
    return true
  }

  _stopCurrentTask(key, event) {
    const task = this._activeTasks.get(key) || null
    const pending = this._pendingConfirms.get(key)
    if (pending) {
      this._pendingConfirms.delete(key)
      this._confirmationsCancelled += 1
      if (typeof pending.onCancel === 'function') {
        try { void Promise.resolve(pending.onCancel({ speakerKey: key, reason: 'stop-task' })).catch(() => {}) } catch { /* ignore */ }
      }
      if (!task) {
        const item = {
          speakerName: cleanText(event?.speaker?.name, 80),
          hardware: cleanText(event?.speaker?.hardware, 40),
        }
        void this._speakText(key, item, '已取消待确认操作。')
        return true
      }
    }
    if (!task) return false
    if (task.cancelled) return true
    task.suppressSpeech = true
    task.cancelled = true
    this._clearProgress(task)
    this._taskStops += 1
    const record = task.record || this._records.get(key) || null
    try {
      if (record && record.agent && typeof record.agent.cancel === 'function') record.agent.cancel({ kind: 'user' })
    } catch (error) {
      this._warn('停止当前任务失败：' + errorText(error))
    }
    const item = {
      speakerName: cleanText((record && record.speakerName) || event?.speaker?.name, 80),
      hardware: cleanText((record && record.hardware) || event?.speaker?.hardware, 40),
    }
    void (async () => {
      if (this._wantsSpeech(key) && typeof this._stopSpeaking === 'function') {
        try { await this._stopSpeaking({ speakerKey: key }) } catch (error) { this._warn('停止当前任务时停播失败：' + errorText(error)) }
      }
      if (this._wantsSpeech(key)) await this._speakText(key, item, '已停止当前任务。', 45)
    })()
    return true
  }

  async _workspaceForCurrentPath() {
    if (!String(this.workspace || '').trim()) return null
    let registry = null
    try { registry = this._getWorkspaceRegistry ? this._getWorkspaceRegistry() : null } catch { registry = null }
    if (!registry) return null
    const cached = this._workspaces.get(this.workspace)
    if (cached) return cached
    let workspace = null
    if (typeof registry.resolveByPath === 'function') workspace = await registry.resolveByPath(this.workspace)
    if (!workspace && typeof registry.create === 'function') workspace = await registry.create(this.workspace)
    if (workspace) this._workspaces.set(this.workspace, workspace)
    return workspace || null
  }

  async _attachSessionToWorkspace(sessionId) {
    try {
      const workspace = await this._workspaceForCurrentPath()
      if (!workspace || typeof workspace.attachSession !== 'function') return false
      await workspace.attachSession(sessionId)
      return true
    } catch (error) {
      this._lastError = '语音会话加入工作区分组失败：' + errorText(error)
      this._warn(this._lastError)
      return false
    }
  }

  /** 启动时把 speaker-sessions.json 中已经创建、但可能还挂在「未分组」的旧语音会话补挂到当前工作区。 */
  async reconcileWorkspace() {
    let workspace = null
    try { workspace = await this._workspaceForCurrentPath() } catch (error) {
      this._warn('读取工作区分组失败：' + errorText(error))
      return 0
    }
    if (!workspace || typeof workspace.attachSession !== 'function') return 0
    let attached = 0
    for (const saved of Object.values(this._mapping.sessions)) {
      if (!saved || saved.workspace !== this.workspace) continue
      try {
        await workspace.attachSession(saved.sessionId)
        attached += 1
      } catch (error) {
        this._warn(`补挂语音会话 ${saved.sessionId} 到工作区失败：` + errorText(error))
      }
    }
    return attached
  }

  async _composePreset() {
    if (!this._presetPromise) {
      this._presetPromise = (async () => {
        let presets = null
        try { presets = this._getPresets ? this._getPresets() : null } catch { presets = null }
        if (!presets || typeof presets.resolve !== 'function' || typeof presets.mount !== 'function') return {}
        try {
          const resolved = await presets.resolve(this.preset || undefined)
          if (!resolved || resolved.broken || !resolved.id) return {}
          const id = resolved.id
          return {
            agentPreset: id,
            setup: async (agentCtx) => { await presets.mount(agentCtx, id) },
          }
        } catch (error) {
          this._warn('agent preset 不可用，使用宿主默认组合：' + errorText(error))
          return {}
        }
      })()
    }
    return await this._presetPromise
  }

  async _canRecreate(sessionId) {
    let persistence = null
    try { persistence = this._getPersistence ? this._getPersistence() : null } catch { persistence = null }
    if (!persistence || typeof persistence.stat !== 'function') return true
    try {
      const found = await persistence.stat(sessionId)
      return found === undefined || found === null
    } catch {
      return false
    }
  }

  async _createAgent(agents, sessionId, composed) {
    const options = {
      sessionId,
      meta: {
        cwd: this.workspace,
        ...(composed.agentPreset ? { agentPreset: composed.agentPreset } : {}),
      },
    }
    if (composed.setup) options.setup = composed.setup
    const selected = this._voiceModelSelection()
    if (selected) options.agentOptions = selected
    return await agents.create(options)
  }

  _renameNewSession(agent, speakerName) {
    try {
      let title = null
      try { title = this._getTitle ? this._getTitle() : null } catch { title = null }
      if (!title || typeof title.rename !== 'function' || !agent || !agent.session) return
      const name = cleanText(speakerName, 60) || '小爱音箱'
      title.rename(agent.session, '小爱语音 · ' + name)
    } catch (error) {
      this._warn('设置音箱会话标题失败：' + errorText(error))
    }
  }

  async _archiveSession(sessionId) {
    let registry = null
    try { registry = this._getWorkspaceRegistry ? this._getWorkspaceRegistry() : null } catch { registry = null }
    if (!registry || typeof registry.archiveSession !== 'function') {
      throw new Error('DSH workspaceRegistry.archiveSession 不可用')
    }
    try {
      // 归档会写进 DSH 的持久归档集合（不是删除）；旧会话若仍有活动，先要求停止再切走。
      await registry.archiveSession(sessionId, { stopActivity: true })
      return { archived: true, missing: false }
    } catch (error) {
      if (error && error.name === 'WorkspaceUnknownSessionError') return { archived: false, missing: true }
      throw error
    }
  }

  /**
   * 语音明确要求新开对话：先把旧 session 在 DSH 里归档，再卸下它的 live agent、清掉映射并立即建一个空的新 session。
   * 归档失败时保持旧对话原样；旧 session 已不存在时按缺失处理，仍可新开。
   */
  async _startNewSession(key, item) {
    this._newSessionCommands += 1
    const speak = async (text) => {
      if (this._wantsSpeech(key)) await this._speakText(key, item, text)
    }
    if (!String(this.workspace || '').trim()) {
      const message = '还没有配置共享工作区，请在「音响智能」面板选择或填写工作区。'
      this._lastError = message
      await speak(message)
      return false
    }
    const agents = this._agents()
    if (!agents || typeof agents.create !== 'function' || typeof agents.resume !== 'function') {
      const message = '创建新对话失败：DSH agents 服务不可用，旧对话没有改动。'
      this._lastError = message
      await speak(message)
      return false
    }
    const record = this._records.get(key) || null
    const saved = this._mapping.sessions[key] || null
    const oldSessionId = (record && record.sessionId) || (saved && saved.sessionId) || ''
    let archived = false
    let missing = false
    if (oldSessionId) {
      try {
        const result = await this._archiveSession(oldSessionId)
        archived = result.archived
        missing = result.missing
      } catch (error) {
        this._lastError = '归档旧对话失败，旧对话没有改动：' + errorText(error)
        this._warn(this._lastError)
        await speak('归档旧对话失败，旧对话没有改动，请稍后再试。')
        return false
      }
      if (archived) this._archivedSessions += 1
    }
    if (record) {
      this._records.delete(key)
      try { record.agent.cancel({ kind: 'user' }) } catch { /* ignore */ }
      try {
        const disposed = record.handle?.dispose?.()
        if (disposed && typeof disposed.then === 'function') await disposed.catch(() => {})
      } catch (error) {
        this._warn('卸下归档后的旧语音会话失败：' + errorText(error))
      }
    }
    delete this._mapping.sessions[key]
    try { this._saveMapping() } catch (error) { this._warn('清除旧音箱会话映射失败：' + errorText(error)) }
    try {
      await this._openSession(key, item)
    } catch (error) {
      this._lastError = '创建新对话失败：' + errorText(error)
      this._warn(this._lastError)
      await speak(archived
        ? '旧对话已归档，但新对话创建失败，下次说话时会再试。'
        : '新对话创建失败，请稍后再试。')
      return archived
    }
    this._lastError = ''
    await speak(missing
      ? '旧对话已不存在，已开始新对话，请说吧。'
      : archived
        ? '旧对话已归档，新对话已开始，请说吧。'
        : '新对话已开始，请说吧。')
    return true
  }

  _remember(key, record) {
    const old = this._mapping.sessions[key]
    const now = this.now()
    this._mapping.sessions[key] = {
      sessionId: record.sessionId,
      speakerName: record.speakerName,
      hardware: record.hardware,
      workspace: this.workspace,
      createdAt: old && old.createdAt ? old.createdAt : now,
      updatedAt: now,
    }
    try { this._saveMapping() } catch (error) { this._warn('保存音箱会话映射失败：' + errorText(error)) }
  }

  async _openSession(key, item) {
    const agents = this._agents()
    if (!agents || typeof agents.create !== 'function' || typeof agents.resume !== 'function') {
      throw new Error('DSH agents 服务不可用')
    }
    const composedBase = await this._composePreset()
    const composed = { ...composedBase, setup: this._wrapVoiceSetup(composedBase.setup) }
    const old = this._mapping.sessions[key]
    let savedId = old && old.sessionId ? old.sessionId : ''
    if (savedId && old.workspace !== this.workspace) savedId = ''
    let sessionId = savedId
    let agent = null
    let handle = null
    let createdNew = false

    if (sessionId) {
      let live = null
      try { live = typeof agents.get === 'function' ? agents.get(sessionId) : null } catch { live = null }
      if (live && typeof live.followup === 'function') {
        agent = live
        handle = { agent: live, dispose: async () => {} }
      } else {
        try {
          const resumed = await agents.resume({
            resumeSessionId: sessionId,
            ...(composed.setup ? { setup: composed.setup } : {}),
            ...(this._voiceModelSelection() ? { agentOptions: this._voiceModelSelection() } : {}),
          })
          agent = resumed.agent
          handle = resumed
          this._resumed += 1
        } catch (error) {
          if (!(await this._canRecreate(sessionId))) throw error
          this._warn(`会话 ${sessionId} 已无法恢复，将为「${item.speakerName || '小爱音箱'}」新建对话：` + errorText(error))
          sessionId = this._createId()
          const made = await this._createAgent(agents, sessionId, composed)
          agent = made.agent
          handle = made
          createdNew = true
        }
      }
    } else {
      sessionId = this._createId()
      const made = await this._createAgent(agents, sessionId, composed)
      agent = made.agent
      handle = made
      createdNew = true
    }

    if (createdNew) {
      this._created += 1
      this._renameNewSession(agent, item.speakerName)
    }
    const record = {
      speakerKey: key,
      sessionId,
      agent,
      handle,
      speakerName: cleanText(item.speakerName, 80),
      hardware: cleanText(item.hardware, 40),
      workspace: this.workspace,
      lastActivity: this.now(),
    }
    this._records.set(key, record)
    this._remember(key, record)
    await this._attachSessionToWorkspace(sessionId)
    this._info(`${createdNew ? '创建' : '恢复'}音箱会话「${record.speakerName || key}」：${sessionId}（工作区 ${this.workspace}）`)
    return record
  }

  async _getOrCreate(key, item) {
    const live = this._records.get(key)
    if (live) {
      live.lastActivity = this.now()
      return live
    }
    const pending = this._inflight.get(key)
    if (pending) return await pending
    const task = this._openSession(key, item)
    this._inflight.set(key, task)
    try {
      return await task
    } finally {
      if (this._inflight.get(key) === task) this._inflight.delete(key)
    }
  }

  _queueFor(key) {
    let q = this._queues.get(key)
    if (!q) {
      q = { items: [], running: false, task: null }
      this._queues.set(key, q)
    }
    return q
  }

  enqueue(event) {
    if (this._closed) return false
    const key = typeof event?.speakerKey === 'string' ? event.speakerKey : ''
    if (key) {
      let allowed = !this._blocked.has(key)
      if (allowed && typeof this._isSpeakerEnabled === 'function') {
        try { allowed = this._isSpeakerEnabled(key) !== false } catch { allowed = false }
      }
      if (!allowed) {
        this._blockedCount += 1
        return false
      }
    }
    const rawText = cleanText(event?.text)
    const text = parseThinkingTrigger(rawText, this._wakeWord())
    const replyCommand = commandText(rawText)
    const awaitingReply = !!key && this._pendingConfirms.has(key) && (
      this._confirmWords().some((word) => commandText(word) === replyCommand)
      || this._cancelWords().some((word) => commandText(word) === replyCommand)
    )
    if (!key || (!text && !awaitingReply)) {
      if (event?.speakerKey) this._ignored += 1
      return false
    }
    if (text && commandText(text) === commandText(this._stopWord())) {
      this._stopTaskBroadcast(key)
      return true
    }
    if (text && commandText(text) === commandText(this._stopTaskWord())) {
      this._stopCurrentTask(key, event)
      return true
    }
    const q = this._queueFor(key)
    if (q.items.length >= this.maxQueue) {
      q.items.shift()
      this._dropped += 1
      this._warn(`「${event?.speaker?.name || key}」的语音队列已满，丢弃最早一条`)
    }
    q.items.push({
      text: text || rawText,
      fromWake: !!text,
      timestampMs: Number(event.timestampMs) || 0,
      speakerName: cleanText(event?.speaker?.name, 80),
      hardware: cleanText(event?.speaker?.hardware, 40),
    })
    if (!q.running) q.task = this._drain(key).catch((error) => { this._warn('语音队列异常：' + errorText(error)) })
    return true
  }

  async _drain(key) {
    const q = this._queues.get(key)
    if (!q || q.running) return
    q.running = true
    try {
      while (q.items.length && !this._closed) {
        const item = q.items.shift()
        await this._deliver(key, item)
      }
    } finally {
      q.running = false
      q.task = null
      if (!q.items.length && this._queues.get(key) === q) this._queues.delete(key)
    }
  }

  async _deliver(key, item) {
    if (this._closed || this._speakerBlocked(key)) return
    const task = {
      suppressSpeech: false,
      cancelled: false,
      record: null,
      progressTimer: null,
      progressBusy: false,
      startedAt: this.now(),
      beforeSeq: 0,
    }
    this._activeTasks.set(key, task)
    try {
      if (await this._handlePendingConfirmation(key, item, task)) return
      if (task.cancelled) return
      if (typeof this._classifyIntent === 'function') {
        let route = null
        try {
          route = await this._classifyIntent({
            text: item.text,
            speakerKey: key,
            speakerName: item.speakerName,
            hardware: item.hardware,
          })
        } catch (error) {
          this._classifyErrors += 1
          this._warn('语音意图解析失败，按工作类继续：' + errorText(error))
        }
        if (this._closed || this._speakerBlocked(key) || task.cancelled) return
        if (await this._tryDeviceIntent(key, item, route, task)) return
        if (route && route.route === 'new_session') {
          await this._startNewSession(key, item)
          return
        }
        if (route && route.route === 'reply' && typeof route.message === 'string' && route.message.trim() && this._wantsSpeech(key) && !task.suppressSpeech) {
          await this._speakText(key, item, route.message)
          return
        }
      }
      if (!String(this.workspace || '').trim()) {
        const message = '还没有配置共享工作区，请在「音响智能」面板选择或填写工作区。'
        this._lastError = message
        if (this._wantsSpeech(key) && !task.suppressSpeech) await this._speakText(key, item, message)
        return
      }
      if (task.cancelled) return
      let record = null
      try {
        record = await this._getOrCreate(key, item)
      } catch (error) {
        this._lastError = '创建/恢复音箱会话失败：' + errorText(error)
        this._warn(this._lastError)
        return
      }
      record.lastActivity = this.now()
      task.record = record
      this._applyVoiceModel(record)
      if (task.cancelled) return
      try {
        const session = record.agent && record.agent.session
        const beforeSeq = session && typeof session.seq === 'number' ? session.seq : 0
        task.beforeSeq = beforeSeq
        const followup = record.agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: item.text }],
          source: { kind: 'user' },
        })
        if (followup && typeof followup.then === 'function') await followup
        this._delivered += 1
        this._startProgress(key, item, record, task)
        if (typeof record.agent.whenIdle === 'function') await record.agent.whenIdle()
        record.lastActivity = this.now()
        this._lastError = ''
        this._clearProgress(task)
        const reply = extractAssistantReply(record.agent, beforeSeq)
        if (reply && !task.suppressSpeech) {
          this._workReplies += 1
          let speechText = reply
          const cleaned = toSpeechText(reply, 10000)
          if (cleaned.length > SPEECH_SUMMARY_THRESHOLD) {
            if (typeof this._summarizeSpeech === 'function' && !task.suppressSpeech) {
              try {
                const summarized = await this._summarizeSpeech({
                  text: cleaned,
                  speakerKey: key,
                  speakerName: item.speakerName,
                })
                if (typeof summarized === 'string' && summarized.trim()) {
                  speechText = summarized
                  this._speechSummaries += 1
                } else {
                  this._summaryFallbacks += 1
                }
              } catch {
                this._summaryFallbacks += 1
              }
            } else if (!task.suppressSpeech) {
              this._summaryFallbacks += 1
            }
          }
          if (!task.suppressSpeech) await this._speakText(key, item, speechText)
        }
      } catch (error) {
        this._lastError = '语音送入对话失败：' + errorText(error)
        this._warn(this._lastError)
      }
    } finally {
      this._clearProgress(task)
      if (this._activeTasks.get(key) === task) this._activeTasks.delete(key)
    }
  }

  /** 等当前所有已入队消息跑完（主要给测试/诊断用，不在输入轮询里阻塞）。 */
  async flush() {
    for (;;) {
      const tasks = [...this._queues.values()].map((q) => q.task).filter(Boolean)
      if (!tasks.length) return
      await Promise.allSettled(tasks)
      if (![...this._queues.values()].some((q) => q.task)) return
    }
  }

  start() {
    if (this._closed) return
    if (!this._timer && this.idleTimeoutMs > 0) {
      this._timer = setInterval(() => this.sweep(), this.sweepIntervalMs)
      this._timer.unref?.()
    }
    void this.reconcileWorkspace().catch(() => {})
  }

  /**
   * 取消并 dispose 超过闲置阈值、且没有进行中任务的 live 会话；磁盘对话和 speakerKey→sessionId 映射保留。
   * 正在处理/排队/创建中的音箱不算闲置，避免长任务被中途回收。
   */
  sweep(now = this.now()) {
    if (this.idleTimeoutMs <= 0) return 0
    let count = 0
    for (const [key, record] of [...this._records.entries()]) {
      if (this._activeTasks.has(key) || this._inflight.has(key)) continue
      const queue = this._queues.get(key)
      if (queue && (queue.running || queue.items.length)) continue
      if (now - record.lastActivity <= this.idleTimeoutMs) continue
      this._records.delete(key)
      this._evicted += 1
      count += 1
      try { record.agent.cancel({ kind: 'user' }) } catch { /* ignore */ }
      try {
        const disposed = record.handle?.dispose?.()
        if (disposed && typeof disposed.catch === 'function') disposed.catch(() => {})
      } catch { /* ignore */ }
      this._info(`回收闲置音箱会话「${record.speakerName || key}」：${record.sessionId}`)
    }
    return count
  }

  /** 单个音箱的允许/禁止开关：禁止时丢待处理队列并卸下当前 live 会话，映射/磁盘对话保留。 */
  setSpeakerEnabled(key, enabled) {
    const id = String(key || '')
    if (!id) return
    if (enabled) {
      this._blocked.delete(id)
      return
    }
    this._blocked.add(id)
    this._pendingConfirms.delete(id)
    const task = this._activeTasks.get(id)
    if (task) {
      task.suppressSpeech = true
      this._clearProgress(task)
    }
    const q = this._queues.get(id)
    if (q && q.items.length) {
      this._dropped += q.items.length
      q.items = []
    }
    const record = this._records.get(id)
    if (record) {
      this._records.delete(id)
      try { record.agent.cancel({ kind: 'user' }) } catch { /* ignore */ }
      try {
        const disposed = record.handle?.dispose?.()
        if (disposed && typeof disposed.catch === 'function') disposed.catch(() => {})
      } catch { /* ignore */ }
    }
  }

  /** 面板修改共享工作区：卸下旧 live 会话；后续输入按新工作区创建新 session，旧映射不删。 */
  async setWorkspace(workspace) {
    const next = String(workspace || '').trim()
    if (!next) throw new Error('工作区路径为空')
    if (next === this.workspace) return this.workspace
    this.workspace = next
    this._workspaces.clear()
    const records = [...this._records.values()]
    this._records.clear()
    for (const record of records) {
      try { record.agent.cancel({ kind: 'user' }) } catch { /* ignore */ }
    }
    await Promise.allSettled(records.map((record) => {
      try { return Promise.resolve(record.handle?.dispose?.()) } catch { return Promise.resolve() }
    }))
    return this.workspace
  }

  async disposeAll() {
    this._closed = true
    if (this._timer) clearInterval(this._timer)
    this._timer = null
    for (const task of this._activeTasks.values()) {
      task.suppressSpeech = true
      this._clearProgress(task)
    }
    this._activeTasks.clear()
    this._pendingConfirms.clear()
    for (const q of this._queues.values()) q.items = []
    const records = [...this._records.values()]
    this._records.clear()
    for (const record of records) {
      try { record.agent.cancel({ kind: 'user' }) } catch { /* ignore */ }
    }
    await Promise.allSettled(records.map((record) => {
      try { return Promise.resolve(record.handle?.dispose?.()) } catch { return Promise.resolve() }
    }))
  }

  snapshot() {
    const live = this._records
    const sessions = Object.entries(this._mapping.sessions).map(([speakerKey, saved]) => {
      const record = live.get(speakerKey)
      const q = this._queues.get(speakerKey)
      return {
        speakerKey,
        speakerName: (record && record.speakerName) || saved.speakerName || '',
        hardware: (record && record.hardware) || saved.hardware || '',
        sessionId: (record && record.sessionId) || saved.sessionId,
        workspace: (record && record.workspace) || saved.workspace || '',
        live: !!record,
        status: record && record.agent ? (record.agent.status || 'unknown') : 'offline',
        lastActivity: record ? record.lastActivity : (saved.updatedAt || 0),
        queued: q ? q.items.length : 0,
      }
    })
    return {
      workspace: this.workspace,
      idleTimeoutMs: this.idleTimeoutMs,
      sweepIntervalMs: this.sweepIntervalMs,
      maxQueue: this.maxQueue,
      sessions,
      liveCount: live.size,
      queued: [...this._queues.values()].reduce((sum, q) => sum + q.items.length, 0),
      delivered: this._delivered,
      created: this._created,
      resumed: this._resumed,
      evicted: this._evicted,
      dropped: this._dropped,
      blocked: this._blockedCount,
      ignored: this._ignored,
      trigger: this._wakeWord(),
      lastError: this._lastError,
      deviceIntents: this._deviceIntents,
      deviceActions: this._deviceActions,
      newSessionCommands: this._newSessionCommands,
      archivedSessions: this._archivedSessions,
      workReplies: this._workReplies,
      speechSummaries: this._speechSummaries,
      summaryFallbacks: this._summaryFallbacks,
      progressReports: this._progressReports,
      stopSpeechCommands: this._stopSpeechCommands,
      taskTimeouts: this._taskTimeouts,
      lanBlocked: this._lanBlocked,
      taskStops: this._taskStops,
      confirmationsRequested: this._confirmationsRequested,
      confirmationsConfirmed: this._confirmationsConfirmed,
      confirmationsCancelled: this._confirmationsCancelled,
      pendingConfirmations: this._pendingConfirms.size,
      spoken: this._spoken,
      speakErrors: this._speakErrors,
      classifyErrors: this._classifyErrors,
      lastSpeakError: this._lastSpeakError,
    }
  }
}
