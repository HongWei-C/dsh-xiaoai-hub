/**
 * 小爱输入端点（阶段一）
 *
 * 只做一件事：轮询小米云里「小爱音箱的对话记录」，把用户的识别文本
 * 规范化成 InputEvent。它不接 DeepSeek，不做调度，也不发任何语音。
 *
 * 依据 xiaogpt / MiService 的公开实现：
 *   - 设备列表：MiNA /admin/v2/device_list
 *   - 对话记录：userprofile.mina.mi.com/device_profile/v2/conversation
 *
 * 这里只使用小米账号登录后保存的 micoapi serviceToken，不接触账号密码。
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isXiaomiAuthError } from './xiaomi-token.js'

export const UA_MINA =
  'MiHome/6.0.103 (com.xiaomi.mihome; build:6.0.103.1; iOS 14.4.0) Alamofire/6.0.103 MICO/iOSApp/appStore/6.0.103'

/** 已知的小爱音箱硬件代号（含用户手里的 LX01 / L05C / LX06）。 */
export const KNOWN_SPEAKER_HARDWARE = new Set([
  'LX01', 'LX04', 'LX05', 'LX05A', 'LX5A', 'LX06', 'LX07', 'LX08', 'LX04',
  'L05B', 'L05C', 'L06A', 'L06', 'L07A', 'L09A', 'L15A', 'L17A',
  'S12', 'S12A', 'X08A', 'X08C', 'X08E', 'X10A', 'X6A', 'X4B', 'X8F',
  'OH2', 'OH2P',
])

function requestId() {
  return `app_ios_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

function cookieText(values) {
  return Object.entries(values)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

function apiError(message, code) {
  const err = new Error(message)
  if (code) err.code = code
  return err
}

/** 从 miservice 保存的 token 里取出 micoapi 的 serviceToken。 */
export function serviceTokenOf(token) {
  if (!token || typeof token !== 'object') return null
  const micoapi = token.micoapi
  if (!Array.isArray(micoapi) || typeof micoapi[1] !== 'string' || !micoapi[1]) return null
  if (token.userId === undefined || token.userId === null) return null
  return { userId: String(token.userId), serviceToken: micoapi[1] }
}

export function isXiaoaiSpeaker(device) {
  if (!device || !device.deviceID) return false
  return KNOWN_SPEAKER_HARDWARE.has(String(device.hardware || '').toUpperCase())
}

/**
 * 取账号名下的 MiNA 设备，过滤出小爱音箱。
 * 返回对象只带展示和控制轮询需要的字段（不含 serviceToken）。
 */
export async function fetchXiaomiSpeakers(token, fetchImpl = fetch) {
  const auth = serviceTokenOf(token)
  if (!auth) throw apiError('令牌里没有 micoapi 登录信息', 'XIAOMI_TOKEN_INVALID')

  const url =
    'https://api2.mina.mi.com/admin/v2/device_list?master=0&requestId=' +
    encodeURIComponent(requestId())
  const res = await fetchImpl(url, {
    headers: {
      'User-Agent': UA_MINA,
      Cookie: cookieText({ userId: auth.userId, serviceToken: auth.serviceToken }),
    },
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) {
    throw apiError(
      `MiNA 设备列表 HTTP ${res.status}`,
      res.status === 401 || res.status === 403 ? 'XIAOMI_AUTH' : 'XIAOMI_HTTP',
    )
  }
  const body = await res.json()
  if (body?.code !== 0) {
    throw apiError('小米云拒绝了 MiNA 请求，登录可能已失效', 'XIAOMI_AUTH')
  }
  const list = Array.isArray(body?.data) ? body.data : []
  return list.filter(isXiaoaiSpeaker).map((d) => ({
    deviceId: String(d.deviceID),
    name: String(d.name || d.alias || d.hardware || '小爱音箱'),
    alias: String(d.alias || ''),
    hardware: String(d.hardware || '').toUpperCase(),
    miotDID: d.miotDID === undefined ? '' : String(d.miotDID),
    romVersion: d.romVersion ? String(d.romVersion) : '',
  }))
}

/** 把一条云端 record 转成 InputEvent；缺少 query/time 则返回 null。 */
export function normalizeRecord(record, speaker) {
  const text = String(record?.query ?? '').trim()
  const timestamp = Number(record?.time)
  if (!text || !Number.isFinite(timestamp) || timestamp <= 0) return null
  const requestId = String(record?.requestId || record?.request_id || '').trim()
  const fingerprint =
    requestId ||
    `${timestamp}:` +
      createHash('sha1').update(text).digest('hex').slice(0, 12)
  return {
    id: `${speaker.deviceId}:${fingerprint}`,
    // 稳定但不暴露原始 deviceId，用作「每个音箱一个对话」的 sessionKey。
    speakerKey: createHash('sha256').update(String(speaker.deviceId)).digest('hex').slice(0, 16),
    source: 'xiaomi-cloud',
    text,
    timestampMs: timestamp,
    receivedAt: Date.now(),
    requestId: requestId || undefined,
    speaker: {
      name: speaker.name,
      hardware: speaker.hardware,
    },
  }
}

/**
 * 拉取一台小爱音箱的最新对话记录（新的在前，保留接口返回顺序）。
 * 返回规范化后的 InputEvent 数组，调用方负责按游标去重。
 */
export async function fetchConversationRecords(speaker, token, fetchImpl = fetch) {
  const auth = serviceTokenOf(token)
  if (!auth) throw apiError('令牌里没有 micoapi 登录信息', 'XIAOMI_TOKEN_INVALID')
  const url =
    'https://userprofile.mina.mi.com/device_profile/v2/conversation?' +
    `source=dialogu&hardware=${encodeURIComponent(speaker.hardware)}` +
    `&timestamp=${Date.now()}&limit=20`
  const res = await fetchImpl(url, {
    headers: {
      'User-Agent': UA_MINA,
      Cookie: cookieText({
        deviceId: speaker.deviceId,
        serviceToken: auth.serviceToken,
        userId: auth.userId,
      }),
    },
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) {
    throw apiError(
      `小爱对话记录 HTTP ${res.status}`,
      res.status === 401 || res.status === 403 ? 'XIAOMI_AUTH' : 'XIAOMI_HTTP',
    )
  }
  const body = await res.json()
  if (body?.code !== undefined && body.code !== 0) {
    throw apiError('小米云拒绝了对话记录请求，登录可能已失效', 'XIAOMI_AUTH')
  }

  let payload = body?.data
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      throw apiError('对话记录 data 不是合法 JSON', 'XIAOMI_BAD_RESPONSE')
    }
  }
  const records = Array.isArray(payload?.records)
    ? payload.records
    : Array.isArray(body?.records)
      ? body.records
      : []
  return records.map((r) => normalizeRecord(r, speaker)).filter(Boolean)
}

function publicSpeaker(s) {
  return {
    key: createHash('sha256').update(String(s.deviceId)).digest('hex').slice(0, 16),
    name: s.name,
    hardware: s.hardware,
    alias: s.alias || undefined,
    miotDID: s.miotDID || undefined,
    romVersion: s.romVersion || undefined,
  }
}

function publicEvent(e) {
  return {
    // 对外只给一个短摘要，不暴露内部 id（它带 deviceId）。
    id: createHash('sha1').update(e.id).digest('hex').slice(0, 16),
    speakerKey: e.speakerKey,
    source: e.source,
    text: e.text,
    timestampMs: e.timestampMs,
    receivedAt: e.receivedAt,
    speaker: e.speaker,
  }
}

/**
 * 持续轮询的小爱输入源。
 *
 * 生命周期：start() → 每隔 pollIntervalMs 调一次 pollOnce() → stop()。
 * 第一次成功看到某台音箱时只记下当前最新时间（不把历史记录当新输入）。
 * 之后比游标新的记录按时间升序回调 onEvent；重复轮询不会重复回调。
 */
export class XiaomiInputService {
  constructor({
    tokenPath,
    fetchImpl = fetch,
    pollIntervalMs = 1500,
    onEvent = null,
    maxRecent = 30,
    logger = console,
    tokenLoader = null,
    renewToken = null,
  }) {
    this.tokenPath = tokenPath
    this.fetchImpl = fetchImpl
    this.pollIntervalMs = Math.max(500, pollIntervalMs)
    this.onEvent = onEvent
    this.maxRecent = maxRecent
    this.logger = logger
    this.tokenLoader = tokenLoader
    this._renewToken = renewToken

    this._stopped = true
    this._loopPromise = null
    this._speakers = []
    this._primed = new Set()
    this._cursors = new Map()
    this._seen = new Set()
    this._recent = []
    this._lastSuccessAt = null
    this._lastPollAt = null
    this._error = null
    this._phase = 'stopped'
    this._tokenProblem = false
    this._renewals = 0
    this._lastRenewAt = null
    this._lastRenewError = null
  }

  start() {
    if (!this._stopped) return
    this._stopped = false
    this._phase = 'connecting'
    this._loopPromise = this._loop()
  }

  async stop() {
    this._stopped = true
    this._phase = 'stopped'
    if (this._loopPromise) await this._loopPromise.catch(() => {})
    this._loopPromise = null
  }

  async _loop() {
    while (!this._stopped) {
      await this.pollOnce()
      const until = Date.now() + this.pollIntervalMs
      while (!this._stopped && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(250, until - Date.now())))
      }
    }
  }

  async _readToken() {
    // 优先走 DSH credentials 里的记录；没有或不可用时再退回本地 token 文件。
    if (typeof this.tokenLoader === 'function') {
      try {
        const stored = await this.tokenLoader()
        if (stored) {
          if (!serviceTokenOf(stored)) return { token: null, problem: 'token-invalid' }
          return { token: stored, problem: null }
        }
      } catch {
        // credentials 服务异常时继续尝试文件后备。
      }
    }
    let raw
    try {
      raw = await readFile(this.tokenPath, 'utf8')
    } catch (e) {
      if (e && e.code === 'ENOENT') return { token: null, problem: 'no-token' }
      return { token: null, problem: 'token-unreadable' }
    }
    try {
      const token = JSON.parse(raw)
      if (!serviceTokenOf(token)) return { token: null, problem: 'token-invalid' }
      return { token, problem: null }
    } catch {
      return { token: null, problem: 'token-invalid' }
    }
  }

  _setError(error, { tokenProblem = false } = {}) {
    this._error = error ? String(error.message || error) : null
    this._tokenProblem = tokenProblem
    this._phase = error ? 'error' : 'live'
  }

  /** 读 token → 取小爱列表 → 拉每台的对话记录。所有错误都留在状态里，不抛出。 */
  async pollOnce() {
    if (this._stopped) return
    this._lastPollAt = Date.now()
    try {
      const { token, problem } = await this._readToken()
      if (!token) {
        this._speakers = []
        this._primed.clear()
        this._cursors.clear()
        this._phase = 'unconfigured'
        this._tokenProblem = true
        this._error = null
        return
      }

      try {
        await this._fetchAndConsume(token)
      } catch (e) {
        // serviceToken 过期：用 passToken 自动换新令牌后立刻重试一次。
        if (!isXiaomiAuthError(e) || typeof this._renewToken !== 'function') throw e
        let renewed = null
        try {
          renewed = await this._renewToken('micoapi', serviceTokenOf(token).serviceToken)
        } catch (renewError) {
          this._lastRenewError = String((renewError && renewError.message) || renewError).slice(0, 200)
          throw renewError
        }
        if (!renewed) throw e
        this._renewals += 1
        this._lastRenewAt = Date.now()
        this._lastRenewError = null
        await this._fetchAndConsume(renewed)
      }
      this._lastSuccessAt = Date.now()
      this._setError(null)
      if (this._phase !== 'live') this._phase = 'live'
    } catch (e) {
      const tokenProblem = isXiaomiAuthError(e)
      const message = String((e && e.message) || e || '未知错误').replace(/\s+/g, ' ').slice(0, 200)
      this._setError(
        tokenProblem
          ? (message.includes('扫码登录') ? message : `小米登录已失效，请在小爱中枢面板重新扫码登录（${message}）`)
          : `小米云请求失败：${message}`,
        { tokenProblem },
      )
    }
  }

  async _fetchAndConsume(token) {
    const speakers = await fetchXiaomiSpeakers(token, this.fetchImpl)
    this._speakers = speakers
    const alive = new Set(speakers.map((s) => s.deviceId))
    for (const id of [...this._primed]) if (!alive.has(id)) this._primed.delete(id)
    for (const id of [...this._cursors.keys()]) if (!alive.has(id)) this._cursors.delete(id)

    for (const speaker of speakers) {
      if (this._stopped) return
      const events = await fetchConversationRecords(speaker, token, this.fetchImpl)
      await this._consume(speaker, events)
    }
  }

  async _consume(speaker, events) {
    // 接口新的在前。升序处理，一次拿到多条也能按因果顺序进入后面的调度层。
    const ordered = [...events].sort((a, b) => a.timestampMs - b.timestampMs)
    const newest = ordered.length ? ordered[ordered.length - 1].timestampMs : 0

    if (!this._primed.has(speaker.deviceId)) {
      // 首次成功只设游标：不要把启动前的历史语音当成新输入触发。
      this._primed.add(speaker.deviceId)
      this._cursors.set(speaker.deviceId, newest)
      for (const e of ordered) this._rememberSeen(e.id)
      return
    }

    const cursor = this._cursors.get(speaker.deviceId) || 0
    for (const event of ordered) {
      if (event.timestampMs <= cursor || this._seen.has(event.id)) continue
      this._rememberSeen(event.id)
      this._recent.unshift(publicEvent(event))
      if (this._recent.length > this.maxRecent) this._recent.length = this.maxRecent
      this._cursors.set(
        speaker.deviceId,
        Math.max(this._cursors.get(speaker.deviceId) || 0, event.timestampMs),
      )
      if (typeof this.onEvent === 'function') {
        try {
          await this.onEvent(publicEvent(event))
        } catch (err) {
        this.logger.warn?.('[dsh-xiaoai-hub] onEvent 处理失败：' + (err?.message || err))
        }
      }
    }
    // 即使本轮全是重复记录，也把游标推到已知最新，避免回退。
    if (newest > cursor) this._cursors.set(speaker.deviceId, newest)
  }

  _rememberSeen(id) {
    this._seen.add(id)
    if (this._seen.size > 500) {
      const rest = [...this._seen].slice(-250)
      this._seen = new Set(rest)
    }
  }

  /** 退出登录时清空会话相关输入展示；下一次轮询没有 token 会回到 unconfigured。 */
  clearSessionState() {
    this._speakers = []
    this._primed.clear()
    this._cursors.clear()
    this._seen.clear()
    this._recent = []
    this._lastSuccessAt = null
    this._error = null
    this._tokenProblem = true
    this._phase = 'unconfigured'
  }

  /** 给 UI / API 的脱敏快照，不含 token、deviceId、原始 response。 */
  snapshot() {
    return {
      phase: this._phase,
      loginRequired: this._phase === 'unconfigured' || this._tokenProblem,
      tokenPresent: this._phase !== 'unconfigured',
      speakers: this._speakers.map(publicSpeaker),
      recent: this._recent.slice(0, this.maxRecent),
      lastPollAt: this._lastPollAt,
      lastSuccessAt: this._lastSuccessAt,
      error: this._error,
      pollIntervalMs: this.pollIntervalMs,
      renewals: this._renewals,
      lastRenewAt: this._lastRenewAt,
      lastRenewError: this._lastRenewError,
    }
  }
}
