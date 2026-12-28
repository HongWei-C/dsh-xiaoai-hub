/**
 * 轻量 MiIO/MIoT 云客户端（只实现读/写设备属性）。
 * 签名算法来自 MiService 3.0.1 的 MiIOService.sign_data / sign_nonce；
 * token 只在本机 Host 内存里使用，不写日志、不返回给浏览器。
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { XiaomiAuthError } from './xiaomi-token.js'

const UA_MIIO =
  'iOS-18.5-9.6.603-iPhone12,3--D7744744F7AF32F0544445285880DD63E47D9BE9-8816080-84A3F44E137B71AE-iPhone'

/** xiaomiio 过了授权期时给主人看的固定提示（不做自动续期，直接重新扫码登录）。 */
export const MIIO_AUTH_EXPIRED_MESSAGE = '全屋设备授权已过期，请在小爱中枢面板重新扫码登录'

export class MiioClient {
  constructor({ token, fetchImpl = fetch, timeoutMs = 15000, onAuthError = null, onAuthOk = null }) {
    if (!token || !token.userId || !token.deviceId || !Array.isArray(token.xiaomiio)) {
      throw new Error('缺少 xiaomiio 登录信息')
    }
    this.token = token
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this._onAuthError = typeof onAuthError === 'function' ? onAuthError : null
    this._onAuthOk = typeof onAuthOk === 'function' ? onAuthOk : null
    this.base = 'https://api.io.mi.com/app'
    this.ssecurity = String(token.xiaomiio[0] || '')
    this.serviceToken = String(token.xiaomiio[1] || '')
    if (!this.ssecurity || !this.serviceToken) throw new Error('xiaomiio token 不完整')
  }

  _sign(uri, data) {
    const dataText = JSON.stringify(data)
    const nonceBuf = Buffer.alloc(12)
    randomBytes(8).copy(nonceBuf, 0)
    nonceBuf.writeUInt32BE(Math.floor(Date.now() / 60000), 8)
    const nonce = nonceBuf.toString('base64')
    const snonce = createHash('sha256')
      .update(Buffer.from(this.ssecurity, 'base64'))
      .update(Buffer.from(nonce, 'base64'))
      .digest('base64')
    const msg = `${uri}&${snonce}&${nonce}&data=${dataText}`
    const signature = createHmac('sha256', Buffer.from(snonce, 'base64')).update(msg).digest('base64')
    return { _nonce: nonce, data: dataText, signature }
  }

  async _request(uri, data) {
    const fields = this._sign(uri, data)
    const body = new URLSearchParams(fields).toString()
    const token = this.token
    const cookie = [
      `userId=${token.userId}`,
      `serviceToken=${this.serviceToken}`,
      `PassportDeviceId=${token.deviceId}`,
    ].join('; ')
    const res = await this.fetchImpl(this.base + uri, {
      method: 'POST',
      headers: {
        'User-Agent': UA_MIIO,
        'x-xiaomi-protocal-flag-cli': 'PROTOCAL-HTTP2',
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        cookie,
      },
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    let json = null
    try {
      json = await res.json()
    } catch {
      json = null
    }
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) this._authExpired()
      throw new Error('MiIO HTTP ' + res.status)
    }
    if (!json || json.code !== 0) {
      const code = json && json.code !== undefined ? json.code : '?'
      if (Number(code) === 401 || Number(code) === 403) this._authExpired()
      const message = (json && (json.message || json.msg)) || ''
      throw new Error('MiIO 错误 code=' + code + (message ? ': ' + message : ''))
    }
    try {
      this._onAuthOk?.()
    } catch {
      /* 状态回调出错不能影响设备请求 */
    }
    return json.result
  }

  /** xiaomiio 不做自动续期：401/403 直接标成需要重新扫码登录。 */
  _authExpired() {
    try {
      this._onAuthError?.()
    } catch {
      /* 状态回调出错不能盖住授权过期这个原因 */
    }
    throw new XiaomiAuthError(MIIO_AUTH_EXPIRED_MESSAGE, 'XIAOMI_RELOGIN_REQUIRED')
  }

  async getProps(did, pairs) {
    const params = pairs.map(([siid, piid]) => ({ did: String(did), siid, piid }))
    // 官方 Xiaomi Home 集成使用 /app/v2/miotspec/prop/get（datasource=1）。
    const result = await this._request('/v2/miotspec/prop/get', { datasource: 1, params })
    return Array.isArray(result) ? result : []
  }

  async setProps(did, triples) {
    const params = triples.map(([siid, piid, value]) => ({ did: String(did), siid, piid, value }))
    // 旧 /app/miotspec/prop/set 会返回 code=0 但实测不生效；官方已走 v2。
    const result = await this._request('/v2/miotspec/prop/set', { params })
    return Array.isArray(result) ? result : []
  }

  async action(did, siid, aiid, args = []) {
    const result = await this._request('/v2/miotspec/action', {
      params: { did: String(did), siid, aiid, in: args },
    })
    return result
  }

  /** 只读取账号设备清单里的基础在线信息；调用方不要透传 token 等字段。 */
  async deviceList() {
    const result = await this._request('/home/device_list', {
      getVirtualModel: true,
      getHuamiDevices: 0,
    })
    return Array.isArray(result?.list) ? result.list : []
  }
}
