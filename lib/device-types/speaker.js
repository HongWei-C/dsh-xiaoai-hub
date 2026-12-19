/** 音响（小爱音箱）：本地状态控制接口（UI 与 AI 共用）。 */
export const kind = 'speaker'
export const label = '音响'
export const limits = { volume: { min: 0, max: 100, step: 5 } }

export const ai = {
  name: 'xiaoai_speaker',
  description: '查看或控制小爱中枢里归类为音响的设备。原生 Wi-Fi 小爱音箱通过小米 MIoT 实时查询当前音量，通过 MiNA 设置音量。静音/取消静音使用小爱官方文本指令「关闭声音 / 打开声音」（静默执行），不改动当前音量值。手动改类的非原生设备仍走本地状态。先用 action=list 找设备和 did；只匹配一台时 device 可省略。小米接口没有单独的「有线音量」。',
  actions: ['list', 'status', 'refresh', 'volume_up', 'volume_down', 'set_volume', 'mute', 'unmute', 'mute_toggle'],
  actionDescriptions: {
    list: '列出所有音响设备（含 did、在线状态、当前状态）',
    status: '查看一台音响的状态',
    refresh: '按需重新查询这台音响的真实音量',
    volume_up: '音量 +5',
    volume_down: '音量 -5',
    set_volume: '设置音量，需同时传 volume（0–100；0 即静音）',
    mute: '静音',
    unmute: '取消静音',
    mute_toggle: '切换静音状态',
  },
  reference: [
    '{"action":"list"}',
    '{"action":"status","device":"小爱音箱Pro"}',
    '{"action":"refresh","device":"小爱音箱Pro"}',
    '{"action":"set_volume","device":"小爱音箱Pro","volume":45}',
    '{"action":"mute","device":"小爱音箱Pro"}',
    '{"action":"unmute","device":"小爱音箱Pro"}',
  ],
}

export function initialState() {
  return { volume: 30, muted: false }
}

/** 原生 Wi-Fi 小爱音箱可通过小米 MiNA 读写真实媒体音量。 */
export function supportsNativeSpeaker(device) {
  return /^xiaomi\.wifispeaker\./i.test(String(device?.model || ''))
}

/** 页面滑条与设备实际可写范围：LX06 固件下限 6；L05C 规格写 0，但实测写 0 会回落到 5。 */
export function volumeRangeFor(model) {
  if (String(model || '').toLowerCase() === 'xiaomi.wifispeaker.lx06') return { min: 6, max: 100, step: 1 }
  if (String(model || '').toLowerCase() === 'xiaomi.wifispeaker.l05c') return { min: 5, max: 100, step: 1 }
  return { min: 0, max: 100, step: 1 }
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
    default:
      return { ok: false, error: '音响不支持操作：' + String(action || '') }
  }
  return { ok: true, state: s, label }
}
