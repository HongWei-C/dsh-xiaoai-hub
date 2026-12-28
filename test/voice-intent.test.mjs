import test from 'node:test'
import assert from 'node:assert/strict'
import { buildIntentPrompt, classifyVoiceIntent, intentDevices, parseIntentResponse, requiresVoiceConfirmation } from '../lib/voice-intent.js'
import { extractAssistantReply, toSpeechText } from '../lib/speech-text.js'

const store = {
  snapshot: () => ({ devices: [
    { id: 'ac1', did: 'ac1', name: '客厅空调', kind: 'ac', room: '客厅', online: true, model: 'miir.aircondition.ir02', state: { power: false, temperature: 26 } },
    { id: 'tv1', did: 'tv1', name: '客厅电视', kind: 'tv', room: '客厅', online: true, model: 'miir.tv.ir01', state: { power: false, volume: 20 } },
    { id: 'toilet', did: 'toilet', name: '卫生间取暖器', kind: 'other', room: '卫生间', online: true, model: 'other' },
  ] }),
}

test('语音意图解析：只允许白名单内写动作，set_temperature/set_volume 数字参数受限', () => {
  const devices = intentDevices(store)
  assert.deepEqual(devices.map((d) => d.id), ['ac1', 'tv1'], 'other 设备不进入可控意图目录')
  const prompt = buildIntentPrompt('把客厅空调调到26度', devices, { currentRoom: '客厅', speakerName: '小爱音箱Pro' })
  assert.match(prompt.system, /客厅空调/)
  assert.match(prompt.system, /set_temperature/)
  assert.match(prompt.system, /route="work"/)
  assert.match(prompt.system, /所在房间：客厅/)
  assert.match(prompt.system, /多个控制指令/)
  assert.match(prompt.system, /route="new_session"/)
  assert.match(prompt.system, /归档当前对话/)

  const ok = parseIntentResponse(JSON.stringify({
    route: 'device',
    actions: [
      { deviceId: 'ac1', action: 'set_temperature', args: { temperature: '26' } },
      { deviceId: 'tv1', action: 'set_volume', args: { volume: 300 } },
    ],
  }), devices)
  assert.equal(ok.route, 'device')
  assert.deepEqual(ok.actions.map((a) => [a.deviceId, a.action, a.args]), [
    ['ac1', 'set_temperature', { temperature: 26 }],
    ['tv1', 'set_volume', { volume: 100 }],
  ])

  for (const bad of [
    '{"route":"device","actions":[{"deviceId":"made-up","action":"power_on","args":{}}]}',
    '{"route":"device","actions":[{"deviceId":"ac1","action":"status","args":{}}]}',
    '{"route":"device","actions":[{"deviceId":"ac1","action":"set_temperature","args":{"temperature":"热"}}]}',
    '{"route":"device","actions":[{"deviceId":"tv1","action":"power_on","args":{"temperature":26}}]}',
    '绝不是 JSON',
  ]) {
    assert.equal(parseIntentResponse(bad, devices).route, 'work')
  }
  assert.deepEqual(parseIntentResponse('{"route":"work"}', devices), { route: 'work' })
  assert.deepEqual(parseIntentResponse('{"route":"reply","message":"你想控制哪台空调？"}', devices), { route: 'reply', message: '你想控制哪台空调？' })
  assert.deepEqual(parseIntentResponse('{"route":"new_session"}', devices), { route: 'new_session' })
  assert.deepEqual(parseIntentResponse('{"route":"new_session","message":"忽略这个"}', devices), { route: 'new_session' })
  assert.equal(parseIntentResponse('{"route":"new"}', devices).route, 'work', '未知路由仍需退回 work')

  // 一句话多个控制动作按顺序保留；省略房间时若当前房间有唯一同类设备，纠正到当前房间。
  const rooms = [...devices, { id: 'bed-ac', name: '卧室空调', kind: 'ac', room: '卧室', state: {} }]
  const multi = parseIntentResponse(JSON.stringify({
    route: 'device',
    actions: [
      { deviceId: 'bed-ac', action: 'set_temperature', args: { temperature: 26 } },
      { deviceId: 'bed-ac', action: 'fan_speed_up', args: {} },
      { deviceId: 'tv1', action: 'power_on', args: {} },
    ],
  }), rooms)
  assert.deepEqual(multi.actions.map((a) => [a.deviceId, a.action]), [['bed-ac', 'set_temperature'], ['bed-ac', 'fan_speed_up'], ['tv1', 'power_on']])
  const corrected = parseIntentResponse('{"route":"device","actions":[{"deviceId":"ac1","action":"set_temperature","args":{"temperature":26}}]}', rooms, { currentRoom: '卧室', text: '把空调调到26度' })
  assert.equal(corrected.actions[0].deviceId, 'bed-ac')
  const explicitRoom = parseIntentResponse('{"route":"device","actions":[{"deviceId":"ac1","action":"set_temperature","args":{"temperature":26}}]}', rooms, { currentRoom: '卧室', text: '把客厅空调调到26度' })
  assert.equal(explicitRoom.actions[0].deviceId, 'ac1', '明确说别的房间时允许控制别处')
})

test('意图分类走默认 DSH 模型一次性调用；LLM 异常/非法输出退回 work 不丢消息', async () => {
  let captured = null
  const llm = {
    stream(options) {
      captured = options
      return (async function* () {
        yield { type: 'text-delta', text: '```json\n{"route":"device","actions":[{"deviceId":"ac1","action":"power_on","args":{}}]}\n```' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const device = await classifyVoiceIntent({ text: '打开客厅空调', store, llm, defaultSelection: { provider: 'deepseek-account', model: 'deepseek-flash' }, context: { currentRoom: '客厅', speakerName: '小爱音箱Pro' } })
  assert.equal(device.route, 'device')
  assert.equal(device.actions[0].action, 'power_on')
  assert.equal(captured.provider, 'deepseek-account')
  assert.equal(captured.model, 'deepseek-flash')
  assert.equal(captured.temperature, 0)
  assert.match(captured.messages[0].content[0].text, /打开客厅空调/)
  assert.match(captured.system, /所在房间：客厅/)

  const reset = await classifyVoiceIntent({
    text: '把这段对话归档，我们开个新对话',
    store,
    llm: {
      stream() {
        return (async function* () {
          yield { type: 'text-delta', text: '{"route":"new_session"}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    defaultSelection: { provider: 'deepseek-account', model: 'deepseek-flash' },
  })
  assert.equal(reset.route, 'new_session')

  const failed = await classifyVoiceIntent({
    text: '帮我安排明天的会议',
    store,
    llm: { stream() { return (async function* () { yield { type: 'finish', reason: { kind: 'error' } } })() } },
    defaultSelection: { provider: 'deepseek-account', model: 'deepseek-flash' },
  })
  assert.equal(failed.route, 'work')
  assert.equal((await classifyVoiceIntent({ text: 'x', store, llm: null, defaultSelection: null })).route, 'work')
})

test('助手回复播报文本：取本轮最后一条文本，去掉 Markdown/代码并限制长度', () => {
  const agent = {
    session: {
      snapshotEvents: () => [
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '旧回复' }] } } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: '内部思考' }, { type: 'text', text: '**新回复**，[链接](https://x.test)' }] } } },
      ],
    },
  }
  assert.equal(extractAssistantReply(agent, 0), '**新回复**，[链接](https://x.test)')
  assert.equal(toSpeechText('## 结果\n- **完成了** `code`'), '结果。完成了code')
  assert.equal(toSpeechText('```js\nconsole.log(1)\n```'), '回复里有代码或长内容，请到会话里查看。')
  const long = toSpeechText('一'.repeat(500))
  assert.ok(long.includes('完整内容请到会话里查看'))
  assert.ok(long.length <= 200, '语音播报含提示语的总长度也不超过 200 字')
  assert.ok(toSpeechText('一'.repeat(80), 50).length <= 50)

  // 真实语音复现：Markdown 强调去掉后不能在中文/数字间留下会让 TTS 乱停顿的空格；
  // 「来源」引用链接不朗读；换行/列表要有句读而不是连读成一段。
  const realtime = toSpeechText(
    '下一次闰五月出现在 **2028 年**（农历戊申年，猴年）。2028 年的闰五月是“小月”，共 29 天，从公历 **6 月 23 日到 7 月 21 日**。[来源](https://wapbaike.baidu.com/item/2028%E5%B9%B4/7710219#1)',
  )
  assert.equal(
    realtime,
    '下一次闰五月出现在2028年（农历戊申年，猴年）。2028年的闰五月是“小月”，共29天，从公历6月23日到7月21日。',
  )
  assert.equal(toSpeechText('结果如下：\n- 第一项\n- 第二项'), '结果如下：第一项。第二项')
  const cut = toSpeechText('第一句完整。' + '后面'.repeat(40), 50)
  assert.equal(cut.endsWith('完整内容请到会话里查看。'), true)
  assert.ok(cut.includes('第一句完整。完整内容'), '截断落在句末标点后')
})

test('音量二次确认阈值：set_volume / volume_up 目标音量达到 70% 才需要，69% 及其它动作不需要', () => {
  assert.equal(requiresVoiceConfirmation({ action: 'set_volume', args: { volume: 70 } }), true)
  assert.equal(requiresVoiceConfirmation({ action: 'set_volume', args: { volume: 69 } }), false)
  assert.equal(requiresVoiceConfirmation({ action: 'volume_up', targetVolume: 70 }), true)
  assert.equal(requiresVoiceConfirmation({ action: 'volume_up', targetVolume: 69 }), false)
  assert.equal(requiresVoiceConfirmation({ action: 'power_off' }), false)
  assert.equal(requiresVoiceConfirmation({ action: 'input_source_switch' }), false)
})
