/**
 * 小爱语音意图路由（DeepSeek 一次性结构化分类）。
 *
 * 路由只有四种：
 *   device      ：明确操作/查询当前已接入设备，返回可直接执行的动作列表
 *   reply       ：明显是设备请求但不支持/目标不明确，返回一句播报
 *   new_session ：明确要求新开对话/重置上下文/归档当前对话
 *   work        ：其它工作类请求，继续交给该音箱的 DSH 对话
 *
 * 分类请求走 DSH llm.stream，不写 session 日志；模型输出必须通过白名单校验，
 * 不把模型编造的 deviceId/action 当作控制指令执行。
 */
import { DEVICE_TYPES, SUPPORTED_KINDS } from './device-types/index.js'

const MAX_ACTIONS = 8
const READ_ONLY_ACTIONS = new Set(['list', 'status', 'refresh'])
// 语音路由的显式白名单：设备类型以后新增动作也不会自动暴露给语音。
export const VOICE_ACTION_ALLOWLIST = Object.freeze({
  ac: ['power_on', 'power_off', 'temperature_up', 'temperature_down', 'set_temperature', 'fan_speed_down', 'fan_speed_up', 'mode_auto', 'mode_heat', 'mode_cool'],
  tv: ['power_on', 'power_off', 'power_toggle', 'volume_up', 'volume_down', 'set_volume', 'mute', 'unmute', 'mute_toggle', 'input_source_switch'],
  speaker: ['volume_up', 'volume_down', 'set_volume', 'mute', 'unmute', 'mute_toggle'],
})

/** 只有把音量调到/调高到 70% 及以上需要二次确认；关闭、切换等其它动作直接执行。 */
export function requiresVoiceConfirmation(action) {
  if (!action) return false
  if (action.action === 'set_volume') return Number(action.args && action.args.volume) >= 70
  if (action.action === 'volume_up') return Number.isFinite(Number(action.targetVolume)) && Number(action.targetVolume) >= 70
  return false
}

function clean(value, max = 240) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

export function intentDevices(store) {
  let snapshot = null
  try { snapshot = store && typeof store.snapshot === 'function' ? store.snapshot() : null } catch { snapshot = null }
  const devices = (snapshot && Array.isArray(snapshot.devices)) ? snapshot.devices : []
  return devices
    .filter((d) => d && SUPPORTED_KINDS.includes(d.kind))
    .map((d) => ({
      id: String(d.id),
      name: String(d.name || ''),
      kind: d.kind,
      kindLabel: (DEVICE_TYPES[d.kind] && DEVICE_TYPES[d.kind].label) || d.kind,
      room: String(d.room || ''),
      online: d.online !== false,
      model: String(d.model || ''),
      state: d.state || {},
      actions: (VOICE_ACTION_ALLOWLIST[d.kind] || []).filter((a) => (DEVICE_TYPES[d.kind]?.ai?.actions || []).includes(a)),
    }))
}

function kindActionText() {
  const lines = []
  for (const kind of SUPPORTED_KINDS) {
    const type = DEVICE_TYPES[kind]
    const actions = (VOICE_ACTION_ALLOWLIST[kind] || [])
      .filter((a) => (type.ai.actions || []).includes(a))
      .map((a) => a + '=' + (type.ai.actionDescriptions?.[a] || a))
      .join('；')
    lines.push(type.label + '(' + kind + ')：' + actions)
  }
  return lines.join('\n')
}

export function buildIntentPrompt(text, devices, context = {}) {
  const currentRoom = clean(context.currentRoom || context.room, 60)
  const speakerName = clean(context.speakerName, 80)
  const system = [
    '你是小爱音箱的语音意图路由器。只输出一个 JSON 对象，不要 Markdown、不要解释。',
    '判断用户的语音文本：',
    '1. 如果用户明确要求对“当前设备”里的某台已接入设备执行一个会改变状态/音量的动作，route="device"。问设备状态/设备清单、刷新状态属于查询，选 route="work" 让工作会话处理，不要走 device。',
    '2. 如果用户明确在要求控制设备，但目标没接入、设备类型不支持，或有多台候选且无法确定是哪一台，route="reply"，message 用一句简短中文问清或说明。',
    '3. 其它都是工作类：日程、提醒、写作、翻译、问答、查资料、代码、文件、电脑/手机操作、聊天等，route="work"。不要因为句子里出现“空调/电视/打开”等词就误判成设备控制。',
    '4. 只有用户明确要求开启新对话/新聊天、重新开始一段对话、清空/重置/忘掉当前上下文，或归档当前对话时，route="new_session"。只是讨论“新对话”这个话题、让你写一段对话开场白，或者只说“换个话题”但没有要求重置会话时，仍然 route="work"。new_session 的归档和新建由系统完成，不需要生成回复内容。',
    '5. device 路由只能使用当前设备列表里原样的 id 和该类型允许的 action；不要编造 id/action。一条语音可以包含多个设备动作，用 actions 数组。',
    '6. 一段连续语音里可能有多个控制指令，要按说话顺序全部提取成 actions（例如先调温度再调风档、同时打开空调和电视）；后一句省略设备名时沿用前一句的设备或同房间同类设备。',
    '7. 用户省略房间，或说“这个房间/这里/这台/空调/电视”时，默认选择当前发声音箱所在房间里的对应设备；只有用户明确说出别的房间时才可选其它房间。当前房间没有对应设备或仍有歧义时不要乱选，route="reply" 简短询问。',
    '8. 没有把握时选 route="work"。',
    '设备类型允许的动作（action 必须逐字使用）：\n' + kindActionText(),
    '当前发声音箱：' + (speakerName || '未知') + '；所在房间：' + (currentRoom || '未知') + '。',
    '当前设备 JSON（deviceId 必须原样取自这里的 id，room 是设备所在房间）：\n' + JSON.stringify(devices),
    '只允许以下四种 JSON 形状：',
    '{"route":"device","actions":[{"deviceId":"原样 id","action":"允许的 action","args":{}}]}',
    '{"route":"reply","message":"一句简短中文"}',
    '{"route":"new_session"}',
    '{"route":"work"}',
    'set_temperature 的 args 只能是 {"temperature":16到30的数字}；set_volume 的 args 只能是 {"volume":0到100的数字}；其它 action 的 args 用 {}。',
  ].join('\n')
  return {
    system,
    user: '用户语音文本：\n' + String(text ?? ''),
  }
}

function numericArg(call, key, min, max) {
  const args = call.args && typeof call.args === 'object' && !Array.isArray(call.args)
    ? call.args
    : (call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments) ? call.arguments : {})
  const raw = args[key] ?? call[key]
  const number = Number(raw)
  if (!Number.isFinite(number)) return null
  return Math.max(min, Math.min(max, number))
}

/** 把模型文本解析成经过白名单校验的意图；任何不合规的控制动作都退回 work，不直接执行。 */
export function parseIntentResponse(raw, devices, context = {}) {
  const text = String(raw ?? '').trim()
  if (!text) return { route: 'work', reason: 'empty_response' }
  let parsed = null
  try {
    let value = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim()
    const first = value.indexOf('{')
    const last = value.lastIndexOf('}')
    if (first >= 0 && last >= first) value = value.slice(first, last + 1)
    parsed = JSON.parse(value)
  } catch {
    return { route: 'work', reason: 'invalid_json' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { route: 'work', reason: 'invalid_shape' }
  if (parsed.route === 'work') return { route: 'work' }
  if (parsed.route === 'new_session') return { route: 'new_session' }
  if (parsed.route === 'reply') {
    const message = clean(parsed.message, 240)
    return message ? { route: 'reply', message } : { route: 'work', reason: 'empty_reply' }
  }
  if (parsed.route !== 'device') return { route: 'work', reason: 'unknown_route' }
  if (!Array.isArray(parsed.actions) || !parsed.actions.length || parsed.actions.length > MAX_ACTIONS) {
    return { route: 'work', reason: 'invalid_actions' }
  }
  const byId = new Map((devices || []).map((d) => [String(d.id), d]))
  const byName = new Map()
  for (const device of byId.values()) {
    const name = String(device.name || '').trim().toLowerCase()
    if (!name) continue
    if (!byName.has(name)) byName.set(name, [])
    byName.get(name).push(device)
  }
  const currentRoom = clean(context.currentRoom || context.room, 60)
  const spokenText = String(context.text || '')
  const rooms = [...new Set([...byId.values()].map((d) => clean(d.room, 60)).filter(Boolean))]
  const namesAnotherRoom = !!currentRoom && rooms.some((room) => room !== currentRoom && spokenText.includes(room))
  const actions = []
  for (const rawCall of parsed.actions) {
    if (!rawCall || typeof rawCall !== 'object') return { route: 'work', reason: 'invalid_action' }
    const call = rawCall
    let device = byId.get(String(call.deviceId ?? call.device ?? call.deviceName ?? ''))
    if (!device) {
      const named = byName.get(String(call.deviceId ?? call.device ?? call.deviceName ?? '').trim().toLowerCase()) || []
      if (named.length === 1) device = named[0]
    }
    if (!device && currentRoom && SUPPORTED_KINDS.includes(String(call.kind || ''))) {
      const sameKind = [...byId.values()].filter((d) => d.room === currentRoom && d.kind === call.kind)
      if (sameKind.length === 1) device = sameKind[0]
    }
    if (!device) return { route: 'work', reason: 'unknown_device' }
    // 用户没有点名其它房间时，省略房间的指令不能被模型带到别处：
    // 如果当前房间恰好只有一台同类设备，就纠正为它。
    if (currentRoom && !namesAnotherRoom && device.room && device.room !== currentRoom) {
      const inRoom = [...byId.values()].filter((d) => d.room === currentRoom && d.kind === device.kind)
      if (inRoom.length === 1) device = inRoom[0]
    }
    const type = DEVICE_TYPES[device.kind]
    const action = String(call.action || '')
    if (!type || !type.ai || !type.ai.actions.includes(action) || READ_ONLY_ACTIONS.has(action) || !(VOICE_ACTION_ALLOWLIST[device.kind] || []).includes(action)) {
      return { route: 'work', reason: 'unknown_action' }
    }
    const args = {}
    const suppliedArgs = call.args && typeof call.args === 'object' && !Array.isArray(call.args)
      ? call.args
      : (call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments) ? call.arguments : {})
    if (action === 'set_temperature') {
      if (device.kind !== 'ac') return { route: 'work', reason: 'invalid_args' }
      const value = numericArg(call, 'temperature', type.limits.temperature.min, type.limits.temperature.max)
      if (value === null) return { route: 'work', reason: 'invalid_args' }
      args.temperature = Math.round(value)
    } else if (action === 'set_volume') {
      if (device.kind !== 'tv' && device.kind !== 'speaker') return { route: 'work', reason: 'invalid_args' }
      const value = numericArg(call, 'volume', type.limits.volume.min, type.limits.volume.max)
      if (value === null) return { route: 'work', reason: 'invalid_args' }
      args.volume = Math.round(value)
    } else if (Object.keys(suppliedArgs).length) {
      return { route: 'work', reason: 'invalid_args' }
    }
    let targetVolume
    if (action === 'set_volume') targetVolume = args.volume
    else if (action === 'volume_up' || action === 'volume_down') {
      const current = Number(device.state && device.state.volume)
      if (Number.isFinite(current)) {
        targetVolume = Math.max(0, Math.min(100, current + (action === 'volume_up' ? 5 : -5)))
      }
    }
    actions.push({
      deviceId: String(device.id),
      deviceName: device.name || String(device.id),
      kind: device.kind,
      action,
      args,
      ...(targetVolume === undefined ? {} : { targetVolume }),
    })
  }
  return { route: 'device', actions }
}

/**
 * 调一次 DSH 默认模型（当前配置的 DeepSeek）做分类。
 * 任何服务/超时/格式故障都安全退回 work，让原 DSH 会话继续处理，不丢语音。
 */
export async function classifyVoiceIntent({ text, store, llm, defaultSelection, context = null, timeoutMs = 25000 }) {
  const devices = intentDevices(store)
  if (!llm || typeof llm.stream !== 'function') return { route: 'work', reason: 'llm_unavailable', devices }
  let selection = null
  try {
    selection = typeof defaultSelection === 'function' ? defaultSelection() : defaultSelection
  } catch { selection = null }
  if (!selection || !selection.provider || !selection.model) return { route: 'work', reason: 'model_unavailable', devices }
  const prompt = buildIntentPrompt(text, devices, context || {})
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 25000))
  let raw = ''
  let finish = null
  try {
    for await (const chunk of llm.stream({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      system: prompt.system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
      temperature: 0,
      maxTokens: 1200,
      signal: controller.signal,
    })) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason || null
    }
  } catch {
    return { route: 'work', reason: 'llm_error', devices }
  } finally {
    clearTimeout(timer)
  }
  if (finish && finish.kind && finish.kind !== 'stop') return { route: 'work', reason: 'llm_' + String(finish.kind), devices }
  const result = parseIntentResponse(raw, devices, { ...(context || {}), text })
  return { ...result, devices }
}
