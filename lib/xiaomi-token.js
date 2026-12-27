/**
 * 小米 serviceToken 自动续期。
 *
 * 登录时拿到的 micoapi serviceToken 是短效令牌（约一天），过期后
 * MiNA 会直接返回 HTTP 401。这里只用登录时保存的 passToken 走一遍
 * 「serviceLogin → security token service」换新 micoapi 令牌，不接触密码。
 * （xiaomiio 走的是另一套 STS，本模块不处理。）
 *
 * 流程照 vendored MiService 3.0.1 的 miaccount.py：
 *   1. GET https://account.xiaomi.com/pass/serviceLogin?sid=<sid>&_json=true
 *      （Cookie: sdkVersion / deviceId / userId / passToken）
 *   2. GET <location>&clientSign=<base64(sha1("nonce=...&ssecurity..."))>
 *      从响应的 Set-Cookie 里拿 serviceToken
 *
 * passToken 失效时只能重新扫码登录。自动续期失败会抛出带
 * XIAOMI_RELOGIN_REQUIRED 的错误，让上层把状态切到需要登录。
 */
import { createHash, randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'

export const ACCOUNT_BASE = 'https://account.xiaomi.com'
export const UA_LOGIN =
  'APP/com.xiaomi.mihome APPV/11.3.203 iosPassportSDK/4.2.50 iOS/26.3.1 MK/aVBob25lMTcsMg== DEVT/aVBob25l DEVS/aU9T BRA/QXBwbGU= L/zh_CN'

const JSON_PREFIX = '&&&START&&&'
const RENEWABLE_SIDS = ['micoapi']

export class XiaomiAuthError extends Error {
  constructor(message, code = 'XIAOMI_AUTH') {
    super(message)
    this.name = 'XiaomiAuthError'
    this.code = code
  }
}

/** 哪些错误代表「登录态/令牌有问题」，而不是普通网络故障。 */
export function isXiaomiAuthError(error) {
  const code = error && error.code
  return code === 'XIAOMI_AUTH' || code === 'XIAOMI_TOKEN_INVALID' || code === 'XIAOMI_RELOGIN_REQUIRED'
}

export function parseXiaomiJson(text) {
  let raw = String(text ?? '')
  if (raw.startsWith(JSON_PREFIX)) raw = raw.slice(JSON_PREFIX.length)
  try {
    return JSON.parse(raw)
  } catch {
    throw new XiaomiAuthError('小米账号返回了无法解析的响应', 'XIAOMI_BAD_RESPONSE')
  }
}

function cookieHeader(jar) {
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
}

function absorbSetCookies(headers, jar) {
  let list = []
  try {
    list = typeof headers?.getSetCookie === 'function' ? headers.getSetCookie() : []
  } catch {
    list = []
  }
  for (const raw of list) {
    const first = String(raw).split(';')[0]
    const at = first.indexOf('=')
    if (at <= 0) continue
    const name = first.slice(0, at).trim()
    let value = first.slice(at + 1).trim()
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    if (value) jar.set(name, value)
    else jar.delete(name)
  }
}

/**
 * 跟随重定向并维护一个最小 Cookie jar。用 fetch 的 redirect:'manual' 是因为
 * 自动跟随会丢掉中间 3xx 响应上的 Set-Cookie，而 serviceToken 可能正落在那上面。
 */
function briefUrl(value) {
  try {
    const url = new URL(String(value))
    return url.origin + url.pathname
  } catch {
    return 'invalid-url'
  }
}

function describeSetCookie(line) {
  const parts = String(line).split(';')
  const first = parts[0]
  const at = first.indexOf('=')
  const name = (at >= 0 ? first.slice(0, at) : first).trim()
  const attrs = parts.slice(1).map((s) => s.trim()).filter((s) => s && !s.toLowerCase().startsWith('expires='))
  return `${name}(len=${at >= 0 ? first.length - at - 1 : 0}${attrs.length ? '; ' + attrs.join('; ') : ''})`
}

async function requestWithCookies(url, { jar, headers, fetchImpl, timeoutMs, maxRedirects = 5, trace = null }) {
  let current = String(url)
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    trace?.push(`GET ${briefUrl(current)}`)
    const res = await fetchImpl(current, {
      method: 'GET',
      headers: { ...headers, Cookie: cookieHeader(jar) },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    const rawSetCookies = typeof res.headers?.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    trace?.push(`→ HTTP ${res.status}; 收到 set-cookie: ${rawSetCookies.map(describeSetCookie).join(' | ') || '(无)'}`)
    absorbSetCookies(res.headers, jar)
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location) throw new XiaomiAuthError('小米账号返回了缺少 location 的重定向', 'XIAOMI_BAD_RESPONSE')
      current = new URL(location, current).href
      continue
    }
    return res
  }
  throw new XiaomiAuthError('小米账号重定向次数过多', 'XIAOMI_BAD_RESPONSE')
}

/**
 * 用 token 里的 passToken 续一个服务的 serviceToken，返回更新后的 token 副本。
 * 不改入参；失败时抛 XiaomiAuthError。
 */
export async function refreshXiaomiServiceToken(token, sid, options = {}) {
  const trace = []
  try {
    return await refreshXiaomiServiceTokenInner(token, sid, options, trace)
  } catch (error) {
    if (error && typeof error === 'object' && !Array.isArray(error.trace)) error.trace = trace
    throw error
  }
}

async function refreshXiaomiServiceTokenInner(token, sid, { fetchImpl = fetch, timeoutMs = 15000 } = {}, trace = []) {
  if (!RENEWABLE_SIDS.includes(sid)) throw new Error('不支持续期的小米服务：' + String(sid))
  if (!token || typeof token !== 'object') throw new XiaomiAuthError('尚未登录小米账号', 'XIAOMI_TOKEN_INVALID')
  if (token.userId === undefined || token.userId === null || !String(token.userId) || !token.passToken) {
    throw new XiaomiAuthError('小米登录凭据里缺少自动续期需要的信息，请重新扫码登录', 'XIAOMI_RELOGIN_REQUIRED')
  }
  const deviceId =
    typeof token.deviceId === 'string' && token.deviceId.trim()
      ? token.deviceId.trim()
      : randomBytes(8).toString('hex').toUpperCase()
  const jar = new Map([
    ['sdkVersion', '3.9'],
    ['deviceId', deviceId],
    ['userId', String(token.userId)],
    ['passToken', String(token.passToken)],
  ])
  const headers = { 'User-Agent': UA_LOGIN, 'Accept-Language': 'zh-CN,zh;q=0.9' }

  let res
  try {
    res = await requestWithCookies(
      `${ACCOUNT_BASE}/pass/serviceLogin?sid=${encodeURIComponent(sid)}&_json=true`,
      { jar, headers, fetchImpl, timeoutMs, trace },
    )
  } catch (e) {
    if (e instanceof XiaomiAuthError) throw e
    throw new XiaomiAuthError('小米账号自动续期请求失败：' + String((e && e.message) || e), 'XIAOMI_HTTP')
  }
  if (!res.ok) {
    throw new XiaomiAuthError(
      `小米账号服务登录 HTTP ${res.status}`,
      res.status === 401 || res.status === 403 ? 'XIAOMI_RELOGIN_REQUIRED' : 'XIAOMI_HTTP',
    )
  }
  let data
  try {
    data = parseXiaomiJson(await res.text())
  } catch (e) {
    if (e instanceof XiaomiAuthError) throw e
    throw new XiaomiAuthError('读取小米账号续期响应失败', 'XIAOMI_HTTP')
  }
  if (Number(data.code) !== 0) {
    throw new XiaomiAuthError('小米登录凭据已失效，自动续期失败，请重新扫码登录', 'XIAOMI_RELOGIN_REQUIRED')
  }
  trace?.push(
    `serviceLogin code=0; userId=${data.userId !== undefined ? '有' : '无'}; location=${data.location ? briefUrl(data.location) : '无'}; passToken=${
      data.passToken && token.passToken && String(data.passToken) !== String(token.passToken) ? '变了' : '未变'
    }`,
  )
  const { location, nonce, ssecurity } = data
  if (!location || !nonce || !ssecurity) {
    throw new XiaomiAuthError('小米账号续期响应不完整，请重新扫码登录', 'XIAOMI_RELOGIN_REQUIRED')
  }
  const clientSign = createHash('sha1').update(`nonce=${nonce}&${ssecurity}`).digest('base64')
  const locationUrl = new URL(String(location), ACCOUNT_BASE).href
  const stsUrl =
    locationUrl + (locationUrl.includes('?') ? '&' : '?') + 'clientSign=' + encodeURIComponent(clientSign)
  let sts
  try {
    sts = await requestWithCookies(stsUrl, { jar, headers, fetchImpl, timeoutMs, trace })
  } catch (e) {
    if (e instanceof XiaomiAuthError) throw e
    throw new XiaomiAuthError('小米服务令牌续期请求失败：' + String((e && e.message) || e), 'XIAOMI_HTTP')
  }
  if (!sts.ok) {
    trace?.push(`STS 最终状态 HTTP ${sts.status}; 当前 jar cookie 名: ${[...jar.keys()].join(',')}`)
    // STS 的 401/5xx 常是小米侧的瞬时状态（同一天的多轮尝试里可能先 401 后成功），
    // 不直接判成「登录失效」；轮询会继续自动重试。passToken 真失效在 serviceLogin 那步才报。
    throw new XiaomiAuthError(`小米服务令牌续期 HTTP ${sts.status}`, 'XIAOMI_HTTP')
  }
  const serviceToken = jar.get('serviceToken')
  if (!serviceToken) {
    throw new XiaomiAuthError('小米服务没有返回新的 serviceToken，请重新扫码登录', 'XIAOMI_RELOGIN_REQUIRED')
  }
  return {
    ...token,
    deviceId,
    userId: data.userId === undefined || data.userId === null ? token.userId : data.userId,
    passToken: data.passToken ? String(data.passToken) : token.passToken,
    [sid]: [String(ssecurity), serviceToken],
  }
}

function errorText(error) {
  return String((error && error.message) || error || '未知错误').replace(/\s+/g, ' ').slice(0, 180)
}

/**
 * 令牌管理器：读/写都走 DSH credentials；遇到 401 调 renew()。
 * 并发调用共享同一次续期；只续请求的那个服务（语音输入是 micoapi）。
 * 状态只记时间、错误文字和脱敏的续期步骤，不含 token。
 */
export class XiaomiTokenManager {
  constructor({
    readToken,
    writeToken,
    fetchImpl = fetch,
    timeoutMs = 15000,
    logger = console,
    now = Date.now,
    statusFile = '',
  }) {
    this._readToken = readToken
    this._writeToken = writeToken
    this._fetchImpl = fetchImpl
    this._timeoutMs = timeoutMs
    this._logger = logger
    this._now = now
    this._statusFile = statusFile
    this._inflight = null
    this._attempts = 0
    this._successes = 0
    this._lastAttemptAt = 0
    this._lastSuccessAt = 0
    this._lastError = ''
    this._lastRefreshed = []
    this._lastTrace = []
    // 重载后先落一份初始状态，避免 work/token-refresh.json 里留着上一次运行的结果让人误会。
    this._persistStatus()
  }

  snapshot() {
    return {
      attempts: this._attempts,
      successes: this._successes,
      lastAttemptAt: this._lastAttemptAt || null,
      lastSuccessAt: this._lastSuccessAt || null,
      lastError: this._lastError || null,
      lastRefreshed: this._lastRefreshed.slice(),
      lastTrace: this._lastTrace.slice(),
    }
  }

  _persistStatus() {
    if (!this._statusFile) return
    try {
      writeFileSync(this._statusFile, JSON.stringify(this.snapshot(), null, 2) + '\n', 'utf8')
    } catch {
      /* 状态文件只是诊断用途，写不了不影响续期 */
    }
  }

  /**
   * @param {string} sid 触发续期的服务（目前只支持 micoapi）
   * @param {string} [failedServiceToken] 刚刚被 401 拒绝的旧 serviceToken；
   *   如果当前 token 已经不是它（别的调用刚续过），直接返回新 token。
   */
  async renew(sid = 'micoapi', failedServiceToken = '') {
    if (this._inflight) return await this._inflight
    const run = this._doRenew(sid, failedServiceToken)
    this._inflight = run
    try {
      return await run
    } finally {
      if (this._inflight === run) this._inflight = null
    }
  }

  async _doRenew(sid, failedServiceToken) {
    const current = await this._readToken()
    if (!current || typeof current !== 'object') {
      throw new XiaomiAuthError('尚未登录小米账号，请在小爱中枢面板扫码登录', 'XIAOMI_TOKEN_INVALID')
    }
    const oldServiceToken = Array.isArray(current[sid]) ? String(current[sid][1] || '') : ''
    if (failedServiceToken && oldServiceToken && oldServiceToken !== String(failedServiceToken)) {
      return current
    }

    this._attempts += 1
    this._lastAttemptAt = this._now()
    let next = current
    let primaryError = null
    const refreshed = []
    const trace = []
    try {
      next = await refreshXiaomiServiceToken(current, sid, {
        fetchImpl: this._fetchImpl,
        timeoutMs: this._timeoutMs,
      })
      refreshed.push(sid)
    } catch (error) {
      if (Array.isArray(error?.trace)) trace.push(...error.trace)
      primaryError = error
    }
    if (primaryError) {
      this._lastError = errorText(primaryError)
      this._lastRefreshed = refreshed
      this._lastTrace = trace.slice(-40)
      this._persistStatus()
      try { this._logger?.warn?.('[dsh-xiaoai-hub] 小米令牌自动续期失败：' + this._lastError) } catch { /* ignore */ }
      throw primaryError
    }
    // 续期期间如果发生了重新登录/终端 token 被接管，credentials 已经换了新令牌：
    // 不能用基于旧登录态续出来的结果覆盖它。
    const latest = await this._readToken()
    const latestServiceToken = Array.isArray(latest && latest[sid]) ? String(latest[sid][1] || '') : ''
    if (latestServiceToken === '') {
      throw new XiaomiAuthError('登录状态已改变，请重试', 'XIAOMI_TOKEN_INVALID')
    }
    if (latestServiceToken !== oldServiceToken) return latest
    try {
      await this._writeToken(next)
    } catch (error) {
      const wrapped = new XiaomiAuthError('新的小米令牌保存失败：' + errorText(error), 'XIAOMI_TOKEN_SAVE_FAILED')
      this._lastError = errorText(wrapped)
      this._lastRefreshed = []
      this._lastTrace = trace.slice(-40)
      this._persistStatus()
      throw wrapped
    }
    this._successes += 1
    this._lastSuccessAt = this._now()
    this._lastError = ''
    this._lastRefreshed = refreshed
    this._lastTrace = []
    this._persistStatus()
    try {
      this._logger?.info?.('[dsh-xiaoai-hub] 小米令牌已自动续期：' + (refreshed.join(' + ') || sid))
    } catch {
      /* ignore */
    }
    return next
  }
}
