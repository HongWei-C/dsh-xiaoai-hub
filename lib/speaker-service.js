/**
 * 小爱音箱真实状态通道：
 *   - 进入界面/点刷新：手动 refreshAll() 统一查询一次 MIoT speaker.volume；
 *   - 写入：MiNA ubus player_set_volume；
 *   - 写入被接受后不立即回读，先乐观显示目标值（statePending=true）；
 *     之后 30 秒窗口内间隔查询 MIoT 对账：读到目标值才清 pending；期间读到旧值
 *     不覆盖显示值。窗口结束后停止自动查询，仍 pending 的值等手动刷新确认；
 *   - 静音：MIoT speaker.mute 云属性不可靠、写音量 0 会固件夹到下限，改用小爱
 *     官方文本指令 execute-text-directive 静默发送「关闭声音 / 打开声音」；
 *   - 只对 model 为 xiaomi.wifispeaker.* 的设备启用，手动改类的其它设备仍走本地状态。
 */
import { MinaClient } from './mina-client.js'
import { MiioClient } from './miio-client.js'
import { fetchXiaomiSpeakers } from './xiaomi-input.js'
import * as speakerType from './device-types/speaker.js'
import { toSpeechText } from './speech-text.js'

const DEVICE_LIST_TTL = 60 * 1000
const VOICE_COMMAND = {
  // 动作 execute-text-directive 在这两个型号里的 siid/aiid。
  'xiaomi.wifispeaker.lx06': { siid: 5, aiid: 5 },
  'xiaomi.wifispeaker.l05c': { siid: 5, aiid: 4 },
}

function friendly(e) {
  return String((e && e.message) || e || '未知错误').replace(/\s+/g, ' ').slice(0, 180)
}

export class SpeakerService {
  constructor({
    store,
    getToken,
    pollIntervalMs = 3000, // 兼容旧配置；现在没有常驻轮询
    logger = console,
    createMina = null,
    speakerFetcher = null,
    createMiio = null,
    volumeQueryCooldownMs = 5000,
    volumeConfirmIntervalMs = 3000,
    volumeConfirmWindowMs = 30000,
  }) {
    this.store = store
    this.getToken = getToken
    this.pollIntervalMs = Math.max(0, Number(pollIntervalMs) || 0)
    this.logger = logger
    this._createMina = createMina || ((token) => new MinaClient({ token }))
    this._createMiio = createMiio || ((token) => new MiioClient({ token }))
    this._fetchSpeakers = speakerFetcher || ((token) => fetchXiaomiSpeakers(token))
    this.volumeQueryCooldownMs = Number.isFinite(Number(volumeQueryCooldownMs))
      ? Math.max(0, Math.round(Number(volumeQueryCooldownMs)))
      : 5000
    this.volumeConfirmIntervalMs = Number.isFinite(Number(volumeConfirmIntervalMs))
      ? Math.max(0, Math.round(Number(volumeConfirmIntervalMs)))
      : 3000
    this.volumeConfirmWindowMs = Number.isFinite(Number(volumeConfirmWindowMs))
      ? Math.max(0, Math.round(Number(volumeConfirmWindowMs)))
      : 30000

    this._stopped = false
    this._busy = false
    this._actionCounts = new Map()
    this._versions = new Map()
    this._locks = new Map()
    this._lastAttemptAt = null
    this._lastSuccessAt = null
    this._lastError = null
    this._minaDevices = []
    this._minaDevicesAt = 0
    this._minaUserId = ''
    this._lastNonZero = new Map()
    this._voiceMuted = new Set()
    // id -> { target, at, deadline }；等待 MIoT 云追上写入的目标音量。
    this._pendingVolume = new Map()
    this._confirmTimers = new Map()
    // 记住本服务刚发出的 DeepSeek TTS 预计还要播多久，避免把排队中的自家输出误判成小爱原生回复。
    this._ownTtsUntil = new Map()
  }

  isNativeSpeaker(device) {
    return !!device && device.kind === 'speaker' && speakerType.supportsNativeSpeaker(device)
  }

  async _isPlaying(mina, minaId) {
    if (typeof mina.playStatus !== 'function') return false
    try {
      const status = await mina.playStatus(minaId)
      return Number(status && status.info && status.info.status) === 1
    } catch {
      return false
    }
  }

  /** 先尝试只停 mibrain TTS，失败再一次性用 mediaplayer stop 兜底。 */
  async _stopMinaSpeech(mina, minaId) {
    let stopped = false
    if (typeof mina.stopTts === 'function') {
      try {
        await mina.stopTts(minaId)
        stopped = true
      } catch { /* 尝试一次播放器 stop 兜底 */ }
    }
    if (!stopped && typeof mina.stopPlayback === 'function') {
      try {
        const result = await mina.stopPlayback(minaId)
        if (!(result && result.code !== undefined && Number(result.code) !== 0)) stopped = true
      } catch { /* 打断失败时仍继续尝试播报 */ }
    }
    return stopped
  }

  /** 通过 MiNA mibrain text_to_speech 让这台原生小爱音箱朗读。 */
  async speak(device, text, options = {}) {
    const content = String(text ?? '').trim()
    if (!content) return { ok: false, error: '播报内容为空' }
    if (!this.isNativeSpeaker(device)) return { ok: false, error: '这台音响不支持真实语音播报' }
    if (device.online === false) return { ok: false, error: '设备离线' }
    try {
      const token = await this.getToken()
      if (!token || !token.micoapi) return { ok: false, error: '尚未登录小米账号' }
      const minaId = await this._minaId(token, device)
      const mina = this._createMina(token)
      if (typeof mina.textToSpeech !== 'function') return { ok: false, error: '当前 MiNA 客户端不支持语音播报' }
      // 先读一次当前播放状态，只在确实有声音时打断；不循环轮询、不设定时器。
      const wasPlaying = await this._isPlaying(mina, minaId)
      const wasOwnPlaying = wasPlaying && Date.now() < (this._ownTtsUntil.get(device.id) || 0)
      let stopped = false
      if (wasPlaying) {
        stopped = await this._stopMinaSpeech(mina, minaId)
        if (stopped) this._ownTtsUntil.delete(device.id)
      }
      const interrupted = stopped && !wasOwnPlaying
      const maxChars = Number.isFinite(Number(options.maxChars)) && Number(options.maxChars) > 0
        ? Math.floor(Number(options.maxChars))
        : 200
      const prefix = interrupted ? '智能介入。' : ''
      let spoken = prefix + content
      if (spoken.length > maxChars) {
        const room = Math.max(0, maxChars - prefix.length)
        spoken = prefix + (room > 0 ? toSpeechText(content, room) : '')
        spoken = spoken.slice(0, maxChars)
      }
      const result = await mina.textToSpeech(minaId, spoken)
      if (result && result.code !== undefined && Number(result.code) !== 0) {
        return { ok: false, error: 'MiNA 播报失败 code=' + result.code }
      }
      this._ownTtsUntil.set(device.id, Date.now() + Math.max(2000, Math.min(90000, spoken.length * 250)))
      return { ok: true, localOnly: false, transport: 'mina-ubus', chars: spoken.length, interrupted }
    } catch (e) {
      return { ok: false, error: '语音播报失败：' + friendly(e) }
    }
  }

  /** 用户语音命令「停止任务播报」：立即静音当前播报，不产生新语音。 */
  async stopSpeaking(device) {
    if (!this.isNativeSpeaker(device)) return { ok: false, error: '这台音响不支持真实语音播报' }
    if (device.online === false) return { ok: false, error: '设备离线' }
    try {
      const token = await this.getToken()
      if (!token || !token.micoapi) return { ok: false, error: '尚未登录小米账号' }
      const minaId = await this._minaId(token, device)
      const mina = this._createMina(token)
      const stopped = await this._stopMinaSpeech(mina, minaId)
      this._ownTtsUntil.delete(device.id)
      return { ok: stopped, localOnly: false, transport: 'mina-ubus', stopped }
    } catch (e) {
      return { ok: false, error: '停止语音播报失败：' + friendly(e) }
    }
  }

  snapshot() {
    return {
      pollIntervalMs: this.pollIntervalMs,
      lastRefreshAt: this._lastSuccessAt,
      lastAttemptAt: this._lastAttemptAt,
      lastError: this._lastError,
      native: true,
      transport: 'mina-ubus',
      mode: 'on-demand',
      volumeQueryCooldownMs: this.volumeQueryCooldownMs,
      volumeConfirmIntervalMs: this.volumeConfirmIntervalMs,
      volumeConfirmWindowMs: this.volumeConfirmWindowMs,
    }
  }

  reset() {
    this._clearAllConfirmTimers()
    this._lastAttemptAt = null
    this._lastSuccessAt = null
    this._lastError = null
    this._minaDevices = []
    this._minaDevicesAt = 0
    this._minaUserId = ''
    this._lastNonZero.clear()
    this._voiceMuted.clear()
    this._actionCounts.clear()
    this._versions.clear()
    this._pendingVolume.clear()
    this._ownTtsUntil.clear()
  }

  start() {
    // 不再启动常驻状态轮询；查询由面板进入/刷新按钮/音量设置后的确认窗口触发。
    this._stopped = false
  }

  async stop() {
    this._stopped = true
    this._clearAllConfirmTimers()
  }

  _clearConfirmTimer(id) {
    const timer = this._confirmTimers.get(id)
    if (timer) clearTimeout(timer)
    this._confirmTimers.delete(id)
  }

  _clearAllConfirmTimers() {
    for (const timer of this._confirmTimers.values()) clearTimeout(timer)
    this._confirmTimers.clear()
  }

  _clearPending(id) {
    this._pendingVolume.delete(id)
    this._clearConfirmTimer(id)
  }

  async _ensureDevices(token) {
    const userId = String(token.userId ?? '')
    if (
      this._minaDevices.length &&
      this._minaUserId === userId &&
      Date.now() - this._minaDevicesAt < DEVICE_LIST_TTL
    ) {
      return this._minaDevices
    }
    const list = await this._fetchSpeakers(token)
    if (!Array.isArray(list)) throw new Error('MiNA 设备列表格式不对')
    this._minaDevices = list
    this._minaDevicesAt = Date.now()
    this._minaUserId = userId
    return list
  }

  async _minaId(token, device) {
    const did = String(device.did || device.id)
    let list = await this._ensureDevices(token)
    let match = list.find((s) => String(s.miotDID || '') === did)
    if (!match) {
      this._minaDevicesAt = 0
      list = await this._ensureDevices(token)
      match = list.find((s) => String(s.miotDID || '') === did)
    }
    if (!match) throw new Error('MiNA 设备列表里找不到该音响')
    return String(match.deviceId)
  }

  async _read(mi, device) {
    const result = await mi.getProps(device.did || device.id, [[2, 1]])
    const volume = result.find((it) => Number(it.siid) === 2 && Number(it.piid) === 1)
    if (!volume || Number(volume.code) !== 0) throw new Error('设备没有返回当前音量')
    const v = Number(volume.value)
    if (!Number.isFinite(v)) throw new Error('小爱音箱没有返回当前音量')
    return Math.max(0, Math.min(100, Math.round(v)))
  }

  _rememberVolume(deviceId, volume) {
    if (Number.isFinite(volume) && volume > 0) this._lastNonZero.set(deviceId, Math.min(100, Math.round(volume)))
  }

  _isMuted(device, volume) {
    return volume <= 0 || this._voiceMuted.has(device.id)
  }

  _isActioning(id) {
    return (this._actionCounts.get(id) || 0) > 0
  }

  _versionOf(id) {
    return this._versions.get(id) || 0
  }

  _bumpVersion(id) {
    this._versions.set(id, this._versionOf(id) + 1)
  }

  /** 同一台音箱的下发串行排队，避免两个拖动请求互相回读成对方的中间值。 */
  _enqueue(id, task) {
    const previous = this._locks.get(id) || Promise.resolve()
    const run = previous.catch(() => {}).then(task)
    const guard = run.catch(() => {})
    this._locks.set(id, guard)
    guard.then(() => {
      if (this._locks.get(id) === guard) this._locks.delete(id)
    })
    return run
  }

  _scheduleConfirm(id, delay = null) {
    if (this._stopped) return
    this._clearConfirmTimer(id)
    const pending = this._pendingVolume.get(id)
    if (!pending) return
    const remaining = pending.deadline - Date.now()
    if (remaining <= 0) return
    const wanted = delay === null ? this.volumeQueryCooldownMs : delay
    const wait = Math.max(0, Math.min(wanted, remaining))
    const timer = setTimeout(() => {
      this._confirmTimers.delete(id)
      this._confirmTick(id).catch(() => {})
    }, wait)
    if (typeof timer.unref === 'function') timer.unref()
    this._confirmTimers.set(id, timer)
  }

  /** 写入后的确认窗口：间隔查询 MIoT，只有读到目标值才清 pending；旧值直接忽略。 */
  async _confirmTick(id) {
    const pending = this._pendingVolume.get(id)
    if (!pending || this._stopped) return
    if (this._isActioning(id)) {
      this._scheduleConfirm(id, this.volumeConfirmIntervalMs)
      return
    }
    if (Date.now() >= pending.deadline) return
    const device = this.store.getDevice(id)
    if (!device || !this.isNativeSpeaker(device) || !device.online) {
      if (Date.now() < pending.deadline) this._scheduleConfirm(id, this.volumeConfirmIntervalMs)
      return
    }
    const version = this._versionOf(id)
    try {
      const token = await this.getToken()
      if (!token || !token.xiaomiio || !token.xiaomiio[1]) throw new Error('尚未登录小米账号')
      const mi = this._createMiio(token)
      const volume = await this._read(mi, device)
      if (this._pendingVolume.get(id) !== pending) return
      if (this._isActioning(id) || this._versionOf(id) !== version) {
        this._scheduleConfirm(id, this.volumeConfirmIntervalMs)
        return
      }
      if (volume === pending.target) {
        this._pendingVolume.delete(id)
        this._rememberVolume(id, volume)
        this.store.applyReportedState(id, { volume, muted: this._isMuted(device, volume) })
        return
      }
      // 云端仍返回旧音量：保留乐观目标和 pending，继续等下一次。
    } catch (e) {
      // 自动确认超时/网络错误不写进卡片错误，按间隔继续重试到 30 秒窗口结束。
      this._lastError = friendly(e)
    }
    if (this._pendingVolume.get(id) === pending && Date.now() < pending.deadline) {
      this._scheduleConfirm(id, this.volumeConfirmIntervalMs)
    }
  }

  /**
   * 一次性查询：面板进入/刷新按钮调用，或测试调用。
   * force=true（刷新按钮）：无视 pending，直接把设备实际读数当准；
   * pendingOnly=true（写入后的自动确认）：只查询有 pending 目标的音响，查询失败不显示卡片错误。
   */
  async refreshAll(options = {}) {
    const force = options.force === true
    const pendingOnly = options.pendingOnly === true
    if (this._busy) return
    this._busy = true
    this._lastAttemptAt = Date.now()
    try {
      const token = await this.getToken()
      if (!token || !token.xiaomiio || !token.xiaomiio[1]) {
        this._lastError = null
        return
      }
      const mi = this._createMiio(token)
      let speakers = this.store.listByKind('speaker').filter((d) => this.isNativeSpeaker(d))
      if (Array.isArray(options.ids)) {
        const ids = new Set(options.ids.map(String))
        speakers = speakers.filter((d) => ids.has(d.id))
      }
      if (pendingOnly) speakers = speakers.filter((d) => this._pendingVolume.has(d.id))
      let lastError = null
      let any = false
      for (const device of speakers) {
        if (!device.online || this._isActioning(device.id)) continue
        const version = this._versionOf(device.id)
        try {
          const volume = await this._read(mi, device)
          if (this._isActioning(device.id) || this._versionOf(device.id) !== version) continue
          const pending = this._pendingVolume.get(device.id)
          if (pending && !force) {
            if (volume === pending.target) {
              this._pendingVolume.delete(device.id)
              this._rememberVolume(device.id, volume)
              this.store.applyReportedState(device.id, { volume, muted: this._isMuted(device, volume) })
              any = true
            }
            continue
          }
          if (pending && force) this._clearPending(device.id)
          this._rememberVolume(device.id, volume)
          this.store.applyReportedState(device.id, { volume, muted: this._isMuted(device, volume) })
          any = true
        } catch (e) {
          const msg = friendly(e)
          lastError = msg
          if (!pendingOnly) this.store.markStateError(device.id, msg)
        }
      }
      this._lastError = lastError
      if (any || speakers.length === 0) this._lastSuccessAt = Date.now()
    } catch (e) {
      this._lastError = friendly(e)
    } finally {
      this._busy = false
    }
  }

  _clamp(device, n) {
    const range = speakerType.volumeRangeFor(device.model)
    return Math.max(range.min, Math.min(range.max, Math.round(Number(n))))
  }

  _restoreVolume(deviceId, device) {
    const previous = this._lastNonZero.get(deviceId)
    if (Number.isFinite(previous) && previous > 0) return this._clamp(device, previous)
    return this._clamp(device, 30)
  }

  _voiceAction(device) {
    return VOICE_COMMAND[String(device.model || '').toLowerCase()] || null
  }

  /** 发送小爱官方文本指令；返回 true 表示设备已接受动作。 */
  async _sendVoiceMute(token, device, muted) {
    const action = this._voiceAction(device)
    if (!action) throw new Error('该型号暂不支持静音文本指令')
    const mi = this._createMiio(token)
    const result = await mi.action(device.did || device.id, action.siid, action.aiid, [muted ? '关闭声音' : '打开声音', true])
    if (!result || (result.code !== undefined && result.code !== 0)) {
      throw new Error('小爱指令返回 code=' + (result && result.code))
    }
    if (muted) this._voiceMuted.add(device.id)
    else this._voiceMuted.delete(device.id)
    return true
  }

  /**
   * 真实控制入口：action 与 speaker.js 的 AI 动作名一致
   * （volume_up/down/set_volume、mute/unmute/mute_toggle）。
   */
  async act(device, action, args = {}) {
    if (!this.isNativeSpeaker(device)) return { ok: false, error: '这不是原生小爱音箱，不能走真实音量控制' }
    if (!device.online) return { ok: false, error: '设备离线' }
    const id = device.id
    this._bumpVersion(id)
    this._actionCounts.set(id, (this._actionCounts.get(id) || 0) + 1)
    try {
      return await this._enqueue(id, () => this._actNow(device, action, args))
    } finally {
      const left = (this._actionCounts.get(id) || 1) - 1
      if (left <= 0) this._actionCounts.delete(id)
      else this._actionCounts.set(id, left)
      this._bumpVersion(id)
    }
  }

  async _actNow(device, action, args = {}) {
    try {
      const token = await this.getToken()
      if (!token || !token.micoapi || !token.micoapi[1] || !token.xiaomiio || !token.xiaomiio[1]) {
        return { ok: false, error: '尚未登录小米账号' }
      }
      const client = this._createMina(token)
      const mi = this._createMiio(token)
      const deviceId = await this._minaId(token, device)
      let actual
      try {
        actual = await this._read(mi, device)
      } catch (e) {
        return { ok: false, error: '读取音箱状态失败：' + friendly(e) }
      }
      let current = actual
      const pendingBefore = this._pendingVolume.get(device.id)
      if (pendingBefore) {
        if (actual === pendingBefore.target) this._clearPending(device.id)
        else current = pendingBefore.target
      }
      const currentMuted = this._isMuted(device, current)
      this._rememberVolume(device.id, current)
      this.store.applyReportedState(device.id, { volume: current, muted: currentMuted }, {
        pending: this._pendingVolume.has(device.id),
      })

      const range = speakerType.volumeRangeFor(device.model)
      const step = speakerType.limits.volume.step
      let target = null
      let wantMute = null
      let label = ''
      let noWrite = false
      let voiceMute = false

      switch (action) {
        case 'volume_up':
          target = this._clamp(device, current + step)
          label = `音量 ${target}`
          break
        case 'volume_down':
          target = this._clamp(device, current - step)
          label = `音量 ${target}`
          break
        case 'set_volume': {
          const n = Number(args.volume)
          if (!Number.isFinite(n)) return { ok: false, error: 'set_volume 需要数字 volume（0–100）' }
          if (n <= 0 && range.min > 0) {
            wantMute = true
            voiceMute = true
            label = '已静音'
          } else {
            target = this._clamp(device, n)
            label = target === 0 ? '已静音' : `音量 ${target}`
          }
          break
        }
        case 'mute':
          if (currentMuted) { noWrite = true; label = '已经是静音' }
          else if (range.min > 0) { wantMute = true; voiceMute = true; label = '已静音' }
          else { target = 0; label = '已静音' }
          break
        case 'unmute':
          if (!currentMuted) { noWrite = true; label = '本来就没有静音' }
          else if (range.min > 0) { wantMute = false; voiceMute = true; label = '取消静音' }
          else { target = this._restoreVolume(device.id, device); label = `取消静音 · 音量 ${target}` }
          break
        case 'mute_toggle':
          if (currentMuted) {
            if (range.min > 0) { wantMute = false; voiceMute = true; label = '取消静音' }
            else { target = this._restoreVolume(device.id, device); label = `取消静音 · 音量 ${target}` }
          } else if (range.min > 0) {
            wantMute = true
            voiceMute = true
            label = '已静音'
          } else {
            target = 0
            label = '已静音'
          }
          break
        default:
          return { ok: false, error: '音响不支持操作：' + String(action || '') }
      }

      const now = Date.now()
      if (noWrite) {
        const updated = this.store.applyReportedState(device.id, { volume: current, muted: currentMuted }, {
          at: now,
          lastAction: { action, label, at: now },
          updatedAt: now,
          pending: this._pendingVolume.has(device.id),
        })
        return { ok: true, localOnly: false, device: updated || device }
      }

      if (wantMute !== null && voiceMute) {
        try {
          await this._sendVoiceMute(token, device, wantMute)
        } catch (e) {
          return { ok: false, error: (wantMute ? '静音' : '取消静音') + '失败：' + friendly(e) }
        }
        const updated = this.store.applyReportedState(device.id, { volume: current, muted: wantMute }, {
          at: now,
          lastAction: { action, label, at: now },
          updatedAt: now,
          pending: this._pendingVolume.has(device.id),
        })
        this._lastSuccessAt = now
        return { ok: true, localOnly: false, device: updated || device }
      }

      try {
        const result = await client.setVolume(deviceId, target)
        if (!result || (result.code !== undefined && result.code !== 0)) {
          throw new Error('MiNA code=' + (result && result.code))
        }
        if (result.data && typeof result.data === 'object' && result.data.code !== undefined && result.data.code !== 0) {
          throw new Error('设备 code=' + result.data.code)
        }
      } catch (e) {
        return { ok: false, error: '写入音箱音量失败：' + friendly(e) }
      }

      // MiNA 已接受写入：先乐观显示目标值；不在这里阻塞回读。
      // 接下来 30 秒内由 _confirmTick 间隔查询 MIoT，只有读到目标值才清 pending。
      const doneAt = Date.now()
      this._pendingVolume.set(device.id, {
        target,
        at: doneAt,
        deadline: doneAt + this.volumeConfirmWindowMs,
      })
      this._rememberVolume(device.id, target)
      const mutedAfter = target <= 0 || this._voiceMuted.has(device.id)
      const updated = this.store.applyReportedState(device.id, { volume: target, muted: mutedAfter }, {
        at: doneAt,
        lastAction: { action, label, at: doneAt },
        updatedAt: doneAt,
        pending: true,
      })
      this._lastSuccessAt = doneAt
      this._scheduleConfirm(device.id)
      return { ok: true, localOnly: false, device: updated || device }
    } finally {
      /* 操作计数和版本号在外层 act 的 finally 里清理。 */
    }
  }
}
