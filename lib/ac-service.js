/**
 * 米家红外空调控制器（miir.aircondition.ir02）真实下发：
 *   - 开关：MIoT action turn-on(aiid=6) / turn-off(aiid=5)，不用切换命令；
 *   - 温度：绝对目标通过 ir-temperature 属性写（siid=2 piid=2），±按钮由本地目标 ±1 后下发；
 *   - 模式：ir-mode 属性写（siid=2 piid=1）：auto=0 / cool=1 / heat=3；
 *   - 风力：MIoT action fan-speed-up(aiid=2) / fan-speed-down(aiid=1)。
 *
 * 该型号的 ir-mode / ir-temperature 是 write-only，实机 prop/get 返回 -704030013，
 * 所以这是“最后一次成功下发后的本地状态”，不能代表真实空调当前状态。
 */
import { MiioClient } from './miio-client.js'
import * as acType from './device-types/ac.js'

const ACTION_BY_NAME = {
  power_on: { aiid: 6, label: '已开启' },
  power_off: { aiid: 5, label: '已关闭' },
  fan_speed_down: { aiid: 1, label: '风力已调低' },
  fan_speed_up: { aiid: 2, label: '风力已调高' },
}
const MODE_VALUES = {
  mode_auto: { mode: 'auto', value: 0 },
  mode_cool: { mode: 'cool', value: 1 },
  mode_heat: { mode: 'heat', value: 3 },
}

function friendly(e) {
  return String((e && e.message) || e || '未知错误').replace(/\s+/g, ' ').slice(0, 180)
}

function clampTemp(n) {
  return Math.max(acType.limits.temperature.min, Math.min(acType.limits.temperature.max, Math.round(n)))
}

export class AcService {
  constructor({ store, getToken, createMiio = null }) {
    this.store = store
    this.getToken = getToken
    this._createMiio = createMiio || ((token) => new MiioClient({ token }))
  }

  isNativeAc(device) {
    return acType.supportsNativeAc(device)
  }

  _okPropResult(result) {
    return Array.isArray(result) && result.length > 0 && result.every((it) => Number(it.code) === 0)
  }

  async act(device, action, args = {}) {
    if (!this.isNativeAc(device)) return { ok: false, error: '这不是原生米家红外空调' }
    if (!device.online) return { ok: false, error: '设备离线' }
    const current = this.store.getDevice(device.id) || device
    const did = device.did || device.id
    let request = null
    let label = ''

    if (ACTION_BY_NAME[action]) {
      const def = ACTION_BY_NAME[action]
      label = def.label
      request = async (mi) => {
        const result = await mi.action(did, 2, def.aiid, [])
        if (!result || (result.code !== undefined && result.code !== 0)) {
          throw new Error('米家动作返回 code=' + (result && result.code))
        }
      }
    } else if (MODE_VALUES[action]) {
      const def = MODE_VALUES[action]
      label = `已切到${def.mode === 'auto' ? '自动' : def.mode === 'heat' ? '制热' : '制冷'}模式`
      request = async (mi) => {
        const result = await mi.setProps(did, [[2, 1, def.value]])
        if (!this._okPropResult(result)) throw new Error('ir-mode 写入失败')
      }
    } else if (action === 'temperature_up' || action === 'temperature_down' || action === 'set_temperature') {
      let target
      if (action === 'set_temperature') {
        const n = Number(args.temperature)
        if (!Number.isFinite(n)) return { ok: false, error: 'set_temperature 需要数字 temperature（16–30）' }
        target = clampTemp(n)
      } else {
        target = clampTemp(Number(current.state.temperature) + (action === 'temperature_up' ? 1 : -1))
      }
      label = `目标温度 ${target}°C`
      request = async (mi) => {
        const result = await mi.setProps(did, [[2, 2, target]])
        if (!this._okPropResult(result)) throw new Error('ir-temperature 写入失败')
      }
    } else {
      return { ok: false, error: '空调不支持操作：' + String(action || '') }
    }

    try {
      const token = await this.getToken()
      if (!token || !token.xiaomiio || !token.xiaomiio[1]) return { ok: false, error: '尚未登录小米账号' }
      const mi = this._createMiio(token)
      await request(mi)
    } catch (e) {
      return { ok: false, error: '空调红外下发失败：' + friendly(e) }
    }

    // 云端接受后更新本地“最后一次成功下发”的状态；不是真实回读。
    const local = this.store.act(device.id, action, args)
    if (!local.ok) return local
    return { ok: true, localOnly: false, device: local.device, label }
  }
}
