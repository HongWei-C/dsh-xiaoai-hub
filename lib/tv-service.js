/**
 * 米家红外电视（miir.tv.ir01）真实下发。
 *
 * 公开 MIoT 规格的 IR TV Control 服务 siid=2：
 *   - turn-on aiid=5 / turn-off aiid=6
 *   - volume-down aiid=3 / volume-up aiid=4
 *   - mute-on aiid=7 / mute-off aiid=8
 *   - input-source-switch aiid=9（无参数、无返回，不能指定具体 HDMI/TV 接口）
 *
 * 这款红外遥控没有可读的电源/音量/信号源属性；本地 state 只是成功下发后的记录。
 */
import { MiioClient } from './miio-client.js'
import * as tvType from './device-types/tv.js'

const ACTION_BY_NAME = {
  power_on: { aiid: 5, label: '电视已开启' },
  power_off: { aiid: 6, label: '电视已关闭' },
  volume_down: { aiid: 3, label: '音量已调低' },
  volume_up: { aiid: 4, label: '音量已调高' },
  mute: { aiid: 7, label: '电视已静音' },
  unmute: { aiid: 8, label: '电视取消静音' },
  input_source_switch: { aiid: 9, label: '已发送信号源切换' },
}

function friendly(e) {
  return String((e && e.message) || e || '未知错误').replace(/\s+/g, ' ').slice(0, 180)
}

export class TvService {
  constructor({ store, getToken, createMiio = null }) {
    this.store = store
    this.getToken = getToken
    this._createMiio = createMiio || ((token) => new MiioClient({ token }))
  }

  isNativeTv(device) {
    return tvType.supportsNativeTv(device)
  }

  async act(device, action, args = {}) {
    if (!this.isNativeTv(device)) return { ok: false, error: '这不是原生米家红外电视' }
    if (!device.online) return { ok: false, error: '设备离线' }
    const current = this.store.getDevice(device.id) || device
    const did = device.did || device.id
    let aiids = []
    let label = ''
    let localAction = action
    let localArgs = args

    if (ACTION_BY_NAME[action]) {
      aiids = [ACTION_BY_NAME[action].aiid]
      label = ACTION_BY_NAME[action].label
    } else if (action === 'power_toggle') {
      aiids = [current.state.power ? ACTION_BY_NAME.power_off.aiid : ACTION_BY_NAME.power_on.aiid]
      label = current.state.power ? ACTION_BY_NAME.power_off.label : ACTION_BY_NAME.power_on.label
    } else if (action === 'mute_toggle') {
      aiids = [current.state.muted ? ACTION_BY_NAME.unmute.aiid : ACTION_BY_NAME.mute.aiid]
      label = current.state.muted ? ACTION_BY_NAME.unmute.label : ACTION_BY_NAME.mute.label
    } else if (action === 'set_volume') {
      const n = Number(args.volume)
      if (!Number.isFinite(n)) return { ok: false, error: 'set_volume 需要数字 volume（0–100）' }
      const step = tvType.limits.volume.step
      const target = Math.max(tvType.limits.volume.min, Math.min(tvType.limits.volume.max, Math.round(n / step) * step))
      const currentVolume = Number(current.state.volume) || 0
      const steps = Math.round(Math.abs(target - currentVolume) / step)
      const aiid = target >= currentVolume ? ACTION_BY_NAME.volume_up.aiid : ACTION_BY_NAME.volume_down.aiid
      aiids = Array.from({ length: steps }, () => aiid)
      localAction = 'set_volume'
      localArgs = { volume: target }
      label = '目标音量 ' + target
    } else {
      return { ok: false, error: '电视不支持操作：' + String(action || '') }
    }

    try {
      const token = await this.getToken()
      if (!token || !token.xiaomiio || !token.xiaomiio[1]) return { ok: false, error: '尚未登录小米账号' }
      const mi = this._createMiio(token)
      for (const aiid of aiids) {
        const result = await mi.action(did, 2, aiid, [])
        if (!result || (result.code !== undefined && result.code !== 0)) {
          throw new Error('米家动作返回 code=' + (result && result.code))
        }
      }
    } catch (e) {
      return { ok: false, error: '电视红外下发失败：' + friendly(e) }
    }

    // 红外动作无回读；云端接受后更新最后一次成功下发的本地状态。
    const local = this.store.act(device.id, localAction, localArgs)
    if (!local.ok) return local
    return { ok: true, localOnly: false, device: local.device, label }
  }
}
