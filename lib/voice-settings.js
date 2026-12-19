/**
 * 小爱中枢的语音设置：
 *   - workspace：所有音箱共用、可由面板配置的 DSH 工作区（持久化，覆盖插件默认 config.workspace）
 *   - speakers：每个音箱独立的「允许/禁止接入 DeepSeek」「语音播报」开关（key 是稳定的 speakerKey）
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const STORE_VERSION = 1
export const DEFAULT_STOP_TASK_WORD = '停止任务'
export const DEFAULT_CONFIRM_WORDS = ['确定', '确认', '好的', '可以', '是', '好', '对']
export const DEFAULT_CANCEL_WORDS = ['取消', '不', '不用了', '算了', '不要', '否']

function cleanPhrase(raw) {
  return String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 32)
}

function cleanTimeoutMinutes(raw, fallback = 10) {
  const value = Number(raw)
  return Number.isInteger(value) && value >= 1 && value <= 1440 ? value : fallback
}

function cleanWordList(raw, fallback = []) {
  const source = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，、;；\n]+/) : []
  const out = []
  for (const item of source) {
    const word = cleanPhrase(item)
    if (word && !out.includes(word)) out.push(word)
  }
  return out.length ? out.slice(0, 20) : fallback.slice()
}

function cleanPrompt(raw) {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 4000)
}

export class VoiceSettingsStore {
  constructor({ file, defaultWorkspace, defaultEnabled = true, defaultTtsEnabled = false, defaultWakeWord = '思考', defaultStopWord = '停止任务播报', defaultStopTaskWord = DEFAULT_STOP_TASK_WORD, defaultConfirmWords = DEFAULT_CONFIRM_WORDS, defaultCancelWords = DEFAULT_CANCEL_WORDS, defaultTaskBroadcastTimeoutMinutes = 10, logger = console } = {}) {
    this.file = file
    this.defaultWorkspace = String(defaultWorkspace || '')
    this.defaultEnabled = defaultEnabled !== false
    this.defaultTtsEnabled = defaultTtsEnabled === true
    this.defaultWakeWord = cleanPhrase(defaultWakeWord) || '思考'
    this.defaultStopWord = cleanPhrase(defaultStopWord) || '停止任务播报'
    this.defaultStopTaskWord = cleanPhrase(defaultStopTaskWord) || DEFAULT_STOP_TASK_WORD
    this.defaultConfirmWords = cleanWordList(defaultConfirmWords, DEFAULT_CONFIRM_WORDS)
    this.defaultCancelWords = cleanWordList(defaultCancelWords, DEFAULT_CANCEL_WORDS)
    this.defaultTaskBroadcastTimeoutMinutes = cleanTimeoutMinutes(defaultTaskBroadcastTimeoutMinutes)
    this.workspace = this.defaultWorkspace
    this.wakeWord = this.defaultWakeWord
    this.stopWord = this.defaultStopWord
    this.stopTaskWord = this.defaultStopTaskWord
    this.confirmWords = this.defaultConfirmWords.slice()
    this.cancelWords = this.defaultCancelWords.slice()
    this.taskBroadcastTimeoutMinutes = this.defaultTaskBroadcastTimeoutMinutes
    this.voiceModel = null
    this.voicePrompt = ''
    this.speakers = {}
    this.logger = logger
    this.load()
  }

  load() {
    try {
      if (!existsSync(this.file)) return
      const raw = JSON.parse(readFileSync(this.file, 'utf8'))
      if (raw && typeof raw.workspace === 'string' && raw.workspace.trim()) this.workspace = raw.workspace.trim()
      if (raw && typeof raw.wakeWord === 'string') {
        const wake = cleanPhrase(raw.wakeWord)
        if (wake) this.wakeWord = wake
      }
      if (raw && typeof raw.stopWord === 'string') {
        const stop = cleanPhrase(raw.stopWord)
        if (stop) this.stopWord = stop
      }
      if (raw && typeof raw.stopTaskWord === 'string') {
        const word = cleanPhrase(raw.stopTaskWord)
        if (word) this.stopTaskWord = word
      }
      if (raw && Object.prototype.hasOwnProperty.call(raw, 'confirmWords')) {
        this.confirmWords = cleanWordList(raw.confirmWords, this.defaultConfirmWords)
      }
      if (raw && Object.prototype.hasOwnProperty.call(raw, 'cancelWords')) {
        this.cancelWords = cleanWordList(raw.cancelWords, this.defaultCancelWords)
      }
      if (raw && Object.prototype.hasOwnProperty.call(raw, 'taskBroadcastTimeoutMinutes')) {
        this.taskBroadcastTimeoutMinutes = cleanTimeoutMinutes(raw.taskBroadcastTimeoutMinutes, this.defaultTaskBroadcastTimeoutMinutes)
      }
      if (raw && raw.voiceModel && typeof raw.voiceModel === 'object') {
        const provider = String(raw.voiceModel.provider || '').trim().slice(0, 120)
        const model = String(raw.voiceModel.model || '').trim().slice(0, 200)
        if (provider && model) this.voiceModel = { provider, model }
      }
      if (raw && typeof raw.voicePrompt === 'string') this.voicePrompt = cleanPrompt(raw.voicePrompt)
      if (raw && raw.speakers && typeof raw.speakers === 'object') {
        for (const [key, value] of Object.entries(raw.speakers)) {
          if (!/^[0-9a-f]{16}$/.test(key) || !value || typeof value !== 'object') continue
          const enabled = typeof value.enabled === 'boolean' ? value.enabled : this.defaultEnabled
          const ttsEnabled = typeof value.ttsEnabled === 'boolean' ? value.ttsEnabled : this.defaultTtsEnabled
          if (typeof value.enabled === 'boolean' || typeof value.ttsEnabled === 'boolean') {
            this.speakers[key] = { enabled, ttsEnabled, updatedAt: Number(value.updatedAt) || 0 }
          }
        }
      }
    } catch (error) {
      try { this.logger?.warn?.('[dsh-xiaoai-hub] 读取语音设置失败，使用默认值：' + (error?.message || error)) } catch { /* ignore */ }
      this.workspace = this.defaultWorkspace
      this.wakeWord = this.defaultWakeWord
      this.stopWord = this.defaultStopWord
      this.stopTaskWord = this.defaultStopTaskWord
      this.confirmWords = this.defaultConfirmWords.slice()
      this.cancelWords = this.defaultCancelWords.slice()
      this.taskBroadcastTimeoutMinutes = this.defaultTaskBroadcastTimeoutMinutes
      this.voiceModel = null
      this.voicePrompt = ''
      this.speakers = {}
    }
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = this.file + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp'
    writeFileSync(tmp, JSON.stringify({ version: STORE_VERSION, workspace: this.workspace, wakeWord: this.wakeWord, stopWord: this.stopWord, stopTaskWord: this.stopTaskWord, confirmWords: this.confirmWords, cancelWords: this.cancelWords, taskBroadcastTimeoutMinutes: this.taskBroadcastTimeoutMinutes, voiceModel: this.voiceModel, voicePrompt: this.voicePrompt, speakers: this.speakers }, null, 2) + '\n', 'utf8')
    renameSync(tmp, this.file)
  }

  isEnabled(speakerKey) {
    const row = this.speakers[String(speakerKey || '')]
    return row && typeof row.enabled === 'boolean' ? row.enabled : this.defaultEnabled
  }

  isTtsEnabled(speakerKey) {
    const row = this.speakers[String(speakerKey || '')]
    return row && typeof row.ttsEnabled === 'boolean' ? row.ttsEnabled : this.defaultTtsEnabled
  }

  setWorkspace(workspace) {
    const value = String(workspace || '').trim()
    if (!value) throw new Error('工作区路径为空')
    this.workspace = value
    this.save()
    return this.workspace
  }

  clearWorkspace() {
    this.workspace = ''
    this.save()
    return ''
  }

  setSpeakerEnabled(speakerKey, enabled) {
    const key = String(speakerKey || '').trim()
    if (!/^[0-9a-f]{16}$/.test(key)) throw new Error('无效的音箱标识')
    const row = this.speakers[key] || {
      enabled: this.defaultEnabled,
      ttsEnabled: this.defaultTtsEnabled,
      updatedAt: 0,
    }
    this.speakers[key] = { ...row, enabled: enabled === true, updatedAt: Date.now() }
    this.save()
    return this.speakers[key].enabled
  }

  setSpeakerTtsEnabled(speakerKey, enabled) {
    const key = String(speakerKey || '').trim()
    if (!/^[0-9a-f]{16}$/.test(key)) throw new Error('无效的音箱标识')
    const row = this.speakers[key] || {
      enabled: this.defaultEnabled,
      ttsEnabled: this.defaultTtsEnabled,
      updatedAt: 0,
    }
    this.speakers[key] = { ...row, ttsEnabled: enabled === true, updatedAt: Date.now() }
    this.save()
    return this.speakers[key].ttsEnabled
  }

  setWakeWord(wakeWord) {
    const value = cleanPhrase(wakeWord)
    if (!value) throw new Error('唤醒词不能为空')
    this.wakeWord = value
    this.save()
    return this.wakeWord
  }

  setStopWord(stopWord) {
    const value = cleanPhrase(stopWord)
    if (!value) throw new Error('终止播报词不能为空')
    if (value === this.stopTaskWord) throw new Error('终止播报词不能与停止任务词相同')
    this.stopWord = value
    this.save()
    return this.stopWord
  }

  setStopTaskWord(stopTaskWord) {
    const value = cleanPhrase(stopTaskWord)
    if (!value) throw new Error('停止任务词不能为空')
    if (value === this.stopWord) throw new Error('停止任务词不能与终止播报词相同')
    this.stopTaskWord = value
    this.save()
    return this.stopTaskWord
  }

  setConfirmWords(words) {
    const value = cleanWordList(words, [])
    if (!value.length) throw new Error('确认词不能为空')
    if (value.some((word) => this.cancelWords.includes(word))) throw new Error('确认词不能与取消词相同')
    this.confirmWords = value
    this.save()
    return this.confirmWords.slice()
  }

  setCancelWords(words) {
    const value = cleanWordList(words, [])
    if (!value.length) throw new Error('取消词不能为空')
    if (value.some((word) => this.confirmWords.includes(word))) throw new Error('确认词不能与取消词相同')
    this.cancelWords = value
    this.save()
    return this.cancelWords.slice()
  }

  setTaskBroadcastTimeoutMinutes(minutes) {
    const value = Number(minutes)
    if (!Number.isInteger(value) || value < 1 || value > 1440) {
      throw new Error('任务播报时限需为 1–1440 的整数分钟')
    }
    this.taskBroadcastTimeoutMinutes = value
    this.save()
    return this.taskBroadcastTimeoutMinutes
  }

  setVoiceModel(selection) {
    if (selection === null || selection === undefined || selection === '') {
      this.voiceModel = null
      this.save()
      return null
    }
    if (!selection || typeof selection !== 'object') throw new Error('语音模型无效')
    const provider = String(selection.provider || '').trim().slice(0, 120)
    const model = String(selection.model || '').trim().slice(0, 200)
    if (!provider || !model) throw new Error('语音模型需要 provider 和 model')
    this.voiceModel = { provider, model }
    this.save()
    return this.voiceModel
  }

  setVoicePrompt(prompt) {
    this.voicePrompt = cleanPrompt(prompt)
    this.save()
    return this.voicePrompt
  }

  snapshot() {
    const speakers = {}
    const ttsSpeakers = {}
    for (const [key, value] of Object.entries(this.speakers)) {
      speakers[key] = value.enabled
      ttsSpeakers[key] = value.ttsEnabled
    }
    return {
      workspace: this.workspace,
      defaultWorkspace: this.defaultWorkspace,
      wakeWord: this.wakeWord,
      defaultWakeWord: this.defaultWakeWord,
      stopWord: this.stopWord,
      defaultStopWord: this.defaultStopWord,
      stopTaskWord: this.stopTaskWord,
      defaultStopTaskWord: this.defaultStopTaskWord,
      confirmWords: this.confirmWords.slice(),
      cancelWords: this.cancelWords.slice(),
      defaultConfirmWords: this.defaultConfirmWords.slice(),
      defaultCancelWords: this.defaultCancelWords.slice(),
      taskBroadcastTimeoutMinutes: this.taskBroadcastTimeoutMinutes,
      defaultTaskBroadcastTimeoutMinutes: this.defaultTaskBroadcastTimeoutMinutes,
      voiceModel: this.voiceModel ? { ...this.voiceModel } : null,
      voicePrompt: this.voicePrompt,
      defaultEnabled: this.defaultEnabled,
      defaultTtsEnabled: this.defaultTtsEnabled,
      speakers,
      ttsSpeakers,
    }
  }
}
