/**
 * 把三种设备类型的控制接口注册成 DSH Agent 工具。
 * 每个类型一个工具：xiaoai_ac / xiaoai_tv / xiaoai_speaker。
 * 工具和网页卡片调用同一个 DemoDeviceStore.act()，动作实现只在 device-types/<type>.js。
 */
import { DEVICE_TYPES } from './device-types/index.js'

const TOOL_TYPES = [DEVICE_TYPES.ac, DEVICE_TYPES.tv, DEVICE_TYPES.speaker]

export function summarizeDevice(d) {
  return {
    id: d.id,
    name: d.name,
    model: d.model,
    kind: d.kind,
    online: d.online,
    infrared: !!d.infrared,
    room: d.room,
    stateDescription: d.stateDescription || '',
    state: { ...d.state },
    stateReadAt: d.stateReadAt || null,
    statePending: !!d.statePending,
    stateError: d.stateError || null,
  }
}

function buildTool(type, store, actImpl = null, beforeRead = null, authorize = null) {
  const kind = type.kind
  const actionText = type.ai.actions
    .map((a) => a + '=' + (type.ai.actionDescriptions[a] || ''))
    .join('；')
  const referenceText = Array.isArray(type.ai.reference) && type.ai.reference.length
    ? ' 参考调用（action/device 等参数）：' + type.ai.reference.join('；')
    : ''
  const properties = {
    action: {
      type: 'string',
      enum: type.ai.actions,
      description: '动作：' + actionText,
    },
    device: {
      type: 'string',
      description: '设备名称或 did（来自 action=list）。list 可省略；其他动作在只有一台该类型设备时可省略，多台时必须指定。',
    },
  }
  if (kind === 'ac') {
    properties.temperature = {
      type: 'number',
      minimum: type.limits.temperature.min,
      maximum: type.limits.temperature.max,
      description: '目标温度 °C，仅 set_temperature 时必填。',
    }
  }
  if (kind === 'tv' || kind === 'speaker') {
    properties.volume = {
      type: 'number',
      minimum: type.limits.volume.min,
      maximum: type.limits.volume.max,
      description: '音量 0–100，仅 set_volume 时必填。',
    }
  }

  return {
    name: type.ai.name,
    description:
      type.ai.description +
      (kind === 'speaker'
        ? ' 原生 Wi-Fi 小爱音箱（xiaomi.wifispeaker.*）通过 MiNA 写音量、MIoT 读音量，静音用官方文本指令，返回 localOnly=false；其它被手动归为音响的设备仍是本地状态。'
        : kind === 'ac'
          ? ' 原生米家红外空调（miir.aircondition.ir02）通过小米云下发真实红外动作/属性，返回 localOnly=false；开关必须用 power_on / power_off（不要用切换），风力用 fan_speed_up / fan_speed_down，模式用 mode_auto / mode_heat / mode_cool。红外属性 write-only，不能回读真实运行状态，state 只是最后一次成功下发后的本地记录。'
          : kind === 'tv'
            ? ' 原生米家红外电视（miir.tv.ir01）通过小米云下发真实红外动作，返回 localOnly=false；input_source_switch 只触发遥控器的信号源键循环切换（无参数，不能指定 HDMI/TV 接口）；电源/音量/静音没有回读属性，state 是最后一次成功下发后的本地记录。未登录或其它电视型号仍回退 localOnly=true 的本地状态。'
            : ' 状态语义：红外设备显示的是上次操作之后的状态，不能回读真实设备；当前本类型真实查询/下发尚未接入，返回 localOnly=true 表示只更新本地状态。') +
      referenceText,
    parameters: {
      type: 'object',
      properties,
      additionalProperties: false,
      required: ['action'],
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_args, value) => [{
        type: 'text',
        text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
      }],
    },
    async execute(args = {}) {
      if (typeof authorize === 'function') {
        let gate = null
        try {
          gate = await authorize({ kind, action: String(args.action || '') })
        } catch (error) {
          gate = { ok: false, error: '局域网安全门检查失败：' + String((error && error.message) || error).slice(0, 160) }
        }
        if (!gate || gate.ok !== true) {
          return { ok: false, error: (gate && gate.error) || '本机不在小爱音箱所在的局域网，已拒绝 AI 设备操作。' }
        }
      }
      const action = String(args.action || '')
      if (!type.ai.actions.includes(action)) {
        return { ok: false, error: type.label + '不支持动作：' + action }
      }
      if (action === 'list') {
        if (beforeRead) {
          try { await beforeRead(kind, action) } catch { /* 查询失败时仍列出已有状态 */ }
        }
        const items = store.listByKind(kind)
        return {
          ok: true,
          localOnly: kind !== 'speaker',
          kind,
          label: type.label,
          count: items.length,
          devices: items.map(summarizeDevice),
        }
      }
      const resolved = store.resolveDevice(kind, args.device)
      if (!resolved.ok) return { ok: false, error: resolved.error }
      const device = resolved.device
      if (action === 'status') {
        if (beforeRead) {
          try { await beforeRead(kind, action) } catch { /* 查询失败时仍返回已有状态 */ }
        }
        return { ok: true, localOnly: kind !== 'speaker', device: summarizeDevice(device) }
      }
      const callArgs = {}
      if (action === 'set_temperature') callArgs.temperature = args.temperature
      if (action === 'set_volume') callArgs.volume = args.volume
      const result = actImpl
        ? await actImpl(device.id, action, callArgs)
        : store.act(device.id, action, callArgs)
      if (!result.ok) return { ok: false, error: result.error }
      const d = result.device
      return {
        ok: true,
        localOnly: result.localOnly !== false,
        action,
        message: d.name + '：' + ((d.lastAction && d.lastAction.label) || '已执行'),
        device: summarizeDevice(d),
      }
    },
  }
}

/** 注册三种类型工具；无 tools 服务时安静跳过。 */
export function registerDeviceTools(ctx, store, actImpl = null, beforeRead = null, logger = console, authorize = null) {
  let tools = null
  try {
    tools = (typeof ctx.get === 'function' ? ctx.get('tools') : undefined) || ctx.tools
  } catch {
    tools = null
  }
  if (!tools || typeof tools.register !== 'function') {
    logger.warn?.('[dsh-xiaoai-hub] 没有 tools 服务，AI 控制工具未注册')
    return false
  }
  for (const type of TOOL_TYPES) {
    if (!type.ai || !type.ai.name) continue
    ctx.effect(() => {
      const reg = tools.register(buildTool(type, store, actImpl, beforeRead, authorize))
      return () => {
        try {
          if (typeof reg === 'function') reg()
        } catch {
          /* ignore */
        }
      }
    }, 'dsh-xiaoai-hub: ' + type.ai.name + ' 工具')
  }
  return true
}
