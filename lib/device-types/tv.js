/** 电视：原生米家红外电视可真实下发；未登录/其它型号仍保留本地状态控制接口。 */
export const kind = 'tv'
export const label = '电视'
export const limits = { volume: { min: 0, max: 100, step: 5 } }

export const ai = {
  name: 'xiaoai_tv',
  description: '查看或控制小爱中枢里归类为电视的设备。原生米家红外电视 miir.tv.ir01 通过小米云下发真实红外动作（信号源切换是循环切换，不能指定具体 HDMI/TV 接口，状态和音量是本地记录）；其它电视或无凭据时仍只改本地状态。先用 action=list 找设备和 did；只匹配一台时 device 可省略。',
  actions: ['list', 'status', 'power_on', 'power_off', 'power_toggle', 'volume_up', 'volume_down', 'set_volume', 'mute', 'unmute', 'mute_toggle', 'input_source_switch'],
  actionDescriptions: {
    list: '列出所有电视设备（含 did、在线状态、当前状态）',
    status: '查看一台电视的状态',
    power_on: '打开电视',
    power_off: '关闭电视',
    power_toggle: '切换电视开关',
    volume_up: '音量 +5',
    volume_down: '音量 -5',
    set_volume: '设置音量，需同时传 volume（0–100）',
    mute: '静音',
    unmute: '取消静音',
    mute_toggle: '切换静音状态',
    input_source_switch: '发送一次信号源切换（相当于遥控器信号源键，只能循环切换，不能指定某一接口）',
  },
  reference: [
    '{"action":"list"}',
    '{"action":"status","device":"电视"}',
    '{"action":"set_volume","device":"电视","volume":30}',
    '{"action":"mute","device":"电视"}',
    '{"action":"unmute","device":"电视"}',
    '{"action":"input_source_switch","device":"电视"}',
  ],
}

/** 只有公开规格里带 input-source-switch 的这款红外电视接真实下发。 */
export function supportsNativeTv(device) {
  return device?.kind === 'tv' && String(device?.model || '').toLowerCase() === 'miir.tv.ir01'
}

export function initialState() {
  return { power: false, volume: 20, muted: false }
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n))
}

export function execute(state, action, args = {}) {
  const s = { ...state }
  const setVol = (value) => {
    s.volume = clamp(value, limits.volume.min, limits.volume.max)
    return `音量 ${s.volume}`
  }
  let label = ''
  switch (action) {
    case 'power_on':
      if (s.power) return { ok: true, state: s, label: '已经是开启状态' }
      s.power = true
      label = '已开启'
      break
    case 'power_off':
      if (!s.power) return { ok: true, state: s, label: '已经是关闭状态' }
      s.power = false
      label = '已关闭'
      break
    case 'power_toggle':
      s.power = !s.power
      label = s.power ? '已开启' : '已关闭'
      break
    case 'volume_up':
      label = setVol(Number(s.volume) + limits.volume.step)
      break
    case 'volume_down':
      label = setVol(Number(s.volume) - limits.volume.step)
      break
    case 'set_volume': {
      const n = Number(args.volume)
      if (!Number.isFinite(n)) return { ok: false, error: 'set_volume 需要数字 volume（0–100）' }
      label = setVol(Math.round(n))
      break
    }
    case 'mute':
      if (s.muted) return { ok: true, state: s, label: '已经是静音' }
      s.muted = true
      label = '已静音'
      break
    case 'unmute':
      if (!s.muted) return { ok: true, state: s, label: '本来就没有静音' }
      s.muted = false
      label = '取消静音'
      break
    case 'mute_toggle':
      s.muted = !s.muted
      label = s.muted ? '已静音' : '取消静音'
      break
    case 'input_source_switch':
      // 红外电视只有无参数的切换动作，没有可读信号源属性，本地不伪造具体接口。
      label = '已发送信号源切换'
      break
    default:
      return { ok: false, error: '电视不支持操作：' + String(action || '') }
  }
  return { ok: true, state: s, label }
}
