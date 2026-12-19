/** 空调：控制接口（原生 miir.aircondition.ir02 走小米云红外动作，其它走本地状态）。 */
export const kind = 'ac'
export const label = '空调'
export const limits = {
  temperature: { min: 16, max: 30, step: 1 },
  fanLevel: { min: 1, max: 4, step: 1 },
}

export const ai = {
  name: 'xiaoai_ac',
  description: '查看或控制小爱中枢里归类为空调的设备。原生米家红外空调（miir.aircondition.ir02）通过小米云下发真实红外动作/属性；空调是只写设备，不能回读真实运行状态，state 是最后一次成功下发后的本地状态。手动改类的非原生设备仍走本地状态。先用 action=list 找设备和 did；只匹配一台时 device 可省略。',
  actions: ['list', 'status', 'refresh', 'power_on', 'power_off', 'temperature_up', 'temperature_down', 'set_temperature', 'fan_speed_down', 'fan_speed_up', 'mode_auto', 'mode_heat', 'mode_cool'],
  actionDescriptions: {
    list: '列出所有空调设备（含 did、在线状态、当前状态）',
    status: '查看一台空调的状态',
    refresh: '刷新设备在线状态（红外空调的运行状态 write-only，无法回读）',
    power_on: '发送开启指令（turn-on 动作）',
    power_off: '发送关闭指令（turn-off 动作）',
    temperature_up: '目标温度 +1°C',
    temperature_down: '目标温度 -1°C',
    set_temperature: '设置目标温度，需同时传 temperature（16–30）',
    fan_speed_down: '风力降低一档（fan-speed-down 动作）',
    fan_speed_up: '风力升高一档（fan-speed-up 动作）',
    mode_auto: '切到自动模式',
    mode_heat: '切到制热模式',
    mode_cool: '切到制冷模式',
  },
  reference: [
    '{"action":"list"}',
    '{"action":"status","device":"客厅空调"}',
    '{"action":"set_temperature","device":"客厅空调","temperature":26}',
    '{"action":"temperature_up","device":"客厅空调"}',
    '{"action":"fan_speed_up","device":"客厅空调"}',
    '{"action":"mode_cool","device":"客厅空调"}',
    '{"action":"power_on","device":"客厅空调"}',
    '{"action":"power_off","device":"客厅空调"}',
    '{"action":"refresh","device":"客厅空调"}',
  ],
}

export function initialState() {
  return { power: false, mode: 'auto', temperature: 26, fanLevel: limits.fanLevel.min }
}

/** 当前账号的红外空调型号：动作编号按 miir-ir02 的 MIoT 规格映射。 */
export function supportsNativeAc(device) {
  return device?.kind === 'ac' && String(device?.model || '').toLowerCase() === 'miir.aircondition.ir02'
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n))
}

/** 返回 { ok, state?, label?, error? }。state 必须是新对象，不原地修改入参。 */
export function execute(state, action, args = {}) {
  const s = { ...state }
  const setTemp = (value) => {
    s.temperature = clamp(value, limits.temperature.min, limits.temperature.max)
    return `目标温度 ${s.temperature}°C`
  }
  let label = ''
  switch (action) {
    case 'power_on':
      s.power = true
      s.fanLevel = limits.fanLevel.min
      label = '已开启 · 风力 1档'
      break
    case 'power_off':
      if (!s.power) return { ok: true, state: s, label: '已经是关闭状态' }
      s.power = false
      label = '已关闭'
      break
    case 'power_toggle':
      s.power = !s.power
      if (s.power) s.fanLevel = limits.fanLevel.min
      label = s.power ? '已开启' : '已关闭'
      break
    case 'temperature_up':
      label = setTemp(Number(s.temperature) + 1)
      break
    case 'temperature_down':
      label = setTemp(Number(s.temperature) - 1)
      break
    case 'set_temperature': {
      const n = Number(args.temperature)
      if (!Number.isFinite(n)) return { ok: false, error: 'set_temperature 需要数字 temperature（16–30）' }
      label = setTemp(Math.round(n))
      break
    }
    case 'fan_speed_up':
      s.fanLevel = Math.min(limits.fanLevel.max, (Number(s.fanLevel) || limits.fanLevel.min) + 1)
      label = `风力 ${s.fanLevel}档`
      break
    case 'fan_speed_down':
      s.fanLevel = Math.max(limits.fanLevel.min, (Number(s.fanLevel) || limits.fanLevel.min) - 1)
      label = `风力 ${s.fanLevel}档`
      break
    case 'mode_auto':
      s.mode = 'auto'
      label = '已切到自动模式'
      break
    case 'mode_heat':
      s.mode = 'heat'
      label = '已切到制热模式'
      break
    case 'mode_cool':
      s.mode = 'cool'
      label = '已切到制冷模式'
      break
    default:
      return { ok: false, error: '空调不支持操作：' + String(action || '') }
  }
  return { ok: true, state: s, label }
}
