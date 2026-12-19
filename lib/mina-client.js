/**
 * 小爱音箱 MiNA（ubus）客户端：用于即时查询/设置媒体音量。
 * 只有 micoapi 的 serviceToken；设备 deviceId 在小米账号里通常与 miot did 相同。
 */
import { UA_MINA, serviceTokenOf } from './xiaomi-input.js'

function requestId() {
  return `app_ios_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

export class MinaClient {
  constructor({ token, fetchImpl = fetch, timeoutMs = 15000 }) {
    const auth = serviceTokenOf(token)
    if (!auth) throw new Error('令牌里没有 micoapi 登录信息')
    this.auth = auth
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
  }

  async _request(uri, data) {
    let url = 'https://api2.mina.mi.com' + uri
    const headers = {
      'User-Agent': UA_MINA,
      Cookie: `userId=${this.auth.userId}; serviceToken=${this.auth.serviceToken}`,
      accept: 'application/json',
    }
    let method = 'GET'
    let body
    if (data) {
      method = 'POST'
      headers['content-type'] = 'application/x-www-form-urlencoded'
      body = new URLSearchParams({ ...data, requestId: requestId() }).toString()
    } else {
      url += (uri.includes('?') ? '&' : '?') + 'requestId=' + encodeURIComponent(requestId())
    }
    const res = await this.fetchImpl(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    let json = null
    try { json = await res.json() } catch { json = null }
    if (!res.ok || !json) throw new Error('MiNA HTTP ' + res.status)
    if (json.code !== undefined && json.code !== 0) {
      const detail = json.message || json.msg || json.info || ''
      throw new Error('MiNA 错误 code=' + json.code + (detail ? ' ' + String(detail).slice(0, 120) : ''))
    }
    return json
  }

  async _ubus(deviceId, method, path, message) {
    return this._request('/remote/ubus', {
      deviceId: String(deviceId),
      message: JSON.stringify(message),
      method,
      path,
    })
  }

  async playStatus(deviceId) {
    const result = await this._ubus(deviceId, 'player_get_play_status', 'mediaplayer', { media: 'app_ios' })
    let data = result && result.data
    if (typeof data === 'string') {
      try { data = JSON.parse(data) } catch { /* 保留原始值 */ }
    }
    let info = data && data.info
    if (typeof info === 'string') {
      try { info = JSON.parse(info) } catch { /* 保留原始值 */ }
    }
    return { raw: result, data, info }
  }

  async setVolume(deviceId, volume) {
    return this._ubus(deviceId, 'player_set_volume', 'mediaplayer', { volume, media: 'app_ios' })
  }

  /** 让指定小爱音箱通过官方 mibrain 通道朗读文本（MiNA 的 text_to_speech）。 */
  async textToSpeech(deviceId, text) {
    return this._ubus(deviceId, 'text_to_speech', 'mibrain', { text: String(text ?? '') })
  }

  /** 打断当前的小爱原生/插件 mibrain TTS（不是 mediaplayer 音乐）；调用一次，不轮询。 */
  async stopTts(deviceId) {
    return this._ubus(deviceId, 'stop_tts', 'mibrain', {})
  }

  /** 兼容不支持 mibrain.stop_tts 的型号：经 mediaplayer 的停止动作打断当前播放（含原生 TTS）。 */
  async stopPlayback(deviceId) {
    return this._ubus(deviceId, 'player_play_operation', 'mediaplayer', { action: 'stop', media: 'app_ios' })
  }
}
