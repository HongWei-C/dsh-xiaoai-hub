import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import { DemoDeviceStore } from '../lib/demo-devices.js'
import { SpeakerService } from '../lib/speaker-service.js'
import { MinaClient } from '../lib/mina-client.js'

test('音响真实控制通道：MIoT 读音量、MiNA 写音量、两声箱文本指令静音与本地兜底', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-speaker-test-'))
  try {
    const devFile = join(dir, 'xiaomi-devices.json')
    const roomFile = join(dir, 'xiaomi-rooms.json')
    await writeFile(devFile, JSON.stringify({ devices: [
      { did: '900000001', name: '小爱音箱Pro', model: 'xiaomi.wifispeaker.lx06', isOnline: true },
      { did: '900000002', name: 'Play增强版', model: 'xiaomi.wifispeaker.l05c', isOnline: true },
      { did: 'notsp', name: '改类设备', model: 'chuangmi.camera.051a01', isOnline: true },
    ] }), 'utf8')
    await writeFile(roomFile, JSON.stringify({ rooms: [{ roomId: 'r1', room: '大厅', dids: ['900000001', '900000002', 'notsp'] }] }), 'utf8')
    const store = new DemoDeviceStore(join(dir, 'devices.json'), { devicesFile: devFile, roomsFile: roomFile })
    store.load()
    store.setKind('notsp', 'speaker')

    const volumes = { 'mina-pro': 42, 'mina-play': 30 }
    const written = []
    const fakeMina = {
      async playStatus(deviceId) {
        if (!(deviceId in volumes)) throw new Error('unknown device')
        return { code: 0, data: { code: 0, info: { status: 0, volume: volumes[deviceId] } }, info: { status: 0, volume: volumes[deviceId] } }
      },
      async setVolume(deviceId, volume) {
        written.push({ deviceId, volume })
        volumes[deviceId] = volume
        return { code: 0, data: { code: 0 } }
      },
    }
    const voiceCalls = []
    const minaIdByDid = { '900000001': 'mina-pro', '900000002': 'mina-play' }
    const fakeMiio = {
      async getProps(did) {
        return [{ siid: 2, piid: 1, code: 0, value: volumes[minaIdByDid[did]] }]
      },
      async action(did, siid, aiid, args) {
        voiceCalls.push({ did, siid, aiid, args })
        return { code: 0 }
      },
    }
    const service = new SpeakerService({
      store,
      getToken: async () => ({ userId: 'u1', micoapi: ['ignored', 'svc'], xiaomiio: ['sec', 'svc'] }),
      createMina: () => fakeMina,
      createMiio: () => fakeMiio,
      speakerFetcher: async () => [
        { deviceId: 'mina-pro', miotDID: '900000001', name: '小爱音箱Pro', hardware: 'LX06' },
        { deviceId: 'mina-play', miotDID: '900000002', name: 'Play增强版', hardware: 'L05C' },
      ],
      pollIntervalMs: 60000,
      volumeQueryCooldownMs: 60000,
    })

    await service.refreshAll()
    assert.equal(store.getDevice('900000001').state.volume, 42)
    assert.equal(store.getDevice('900000001').state.muted, false)
    assert.equal(store.getDevice('900000002').state.volume, 30)
    assert.ok(store.getDevice('900000001').stateReadAt > 0)

    const pro = () => store.getDevice('900000001')
    const set = await service.act(pro(), 'set_volume', { volume: 67 })
    assert.equal(set.ok, true)
    assert.equal(set.localOnly, false)
    assert.equal(volumes['mina-pro'], 67)
    assert.equal(pro().state.volume, 67)
    assert.equal(set.device.lastAction.label, '音量 67')

    const up = await service.act(pro(), 'volume_up')
    assert.equal(up.ok, true)
    assert.equal(volumes['mina-pro'], 72)

    // LX06 下限 6、MIoT mute 属性不可靠：静音走「关闭声音」文本指令，不改音量。
    const mute = await service.act(pro(), 'mute_toggle')
    assert.equal(mute.ok, true)
    assert.equal(volumes['mina-pro'], 72)
    assert.equal(pro().state.volume, 72)
    assert.equal(pro().state.muted, true)
    assert.equal(voiceCalls.at(-1).siid, 5)
    assert.equal(voiceCalls.at(-1).aiid, 5)
    assert.deepEqual(voiceCalls.at(-1).args, ['关闭声音', true])

    const again = await service.act(pro(), 'mute')
    assert.equal(again.ok, true)
    assert.equal(again.device.lastAction.label, '已经是静音')
    assert.equal(voiceCalls.at(-1).args[0], '关闭声音')

    await service.refreshAll()
    assert.equal(pro().state.volume, 72)
    assert.equal(pro().state.muted, true)

    const unmute = await service.act(pro(), 'unmute')
    assert.equal(unmute.ok, true)
    assert.equal(volumes['mina-pro'], 72)
    assert.equal(pro().state.volume, 72)
    assert.equal(pro().state.muted, false)
    assert.deepEqual(voiceCalls.at(-1).args, ['打开声音', true])
    assert.equal(unmute.device.lastAction.label, '取消静音')

    const zero = await service.act(pro(), 'set_volume', { volume: 0 })
    assert.equal(zero.ok, true)
    assert.equal(pro().state.volume, 72)
    assert.equal(pro().state.muted, true)
    assert.equal(zero.device.lastAction.label, '已静音')
    assert.equal(voiceCalls.at(-1).args[0], '关闭声音')
    const restored = await service.act(pro(), 'unmute')
    assert.equal(restored.ok, true)
    assert.equal(pro().state.muted, false)
    assert.equal(volumes['mina-pro'], 72)

    assert.equal((await service.act(pro(), 'set_volume', { volume: 999 })).ok, true)
    assert.equal(volumes['mina-pro'], 100)
    assert.equal((await service.act(pro(), 'set_volume', { volume: 'abc' })).ok, false)
    assert.equal((await service.act(store.getDevice('notsp'), 'set_volume', { volume: 40 })).ok, false)

    // 连续拖动：同一台音箱的下发串行执行，最后一个值生效且不把中间回读误报成错误。
    const [firstDrag, lastDrag] = await Promise.all([
      service.act(pro(), 'set_volume', { volume: 80 }),
      service.act(pro(), 'set_volume', { volume: 85 }),
    ])
    assert.equal(firstDrag.ok, true)
    assert.equal(lastDrag.ok, true)
    assert.equal(volumes['mina-pro'], 85)
    assert.equal(pro().state.volume, 85)
    assert.equal(pro().stateError, null)

    // L05C 实测 0 会回落到 5，所以静音同样走文本指令（其 aiid 是 4，与 LX06 不同）。
    const play = () => store.getDevice('900000002')
    const playMute = await service.act(play(), 'mute')
    assert.equal(playMute.ok, true)
    assert.equal(volumes['mina-play'], 30)
    assert.equal(play().state.volume, 30)
    assert.equal(play().state.muted, true)
    assert.equal(voiceCalls.at(-1).aiid, 4)
    assert.equal(voiceCalls.at(-1).siid, 5)
    assert.deepEqual(voiceCalls.at(-1).args, ['关闭声音', true])
    const playUnmute = await service.act(play(), 'unmute')
    assert.equal(playUnmute.ok, true)
    assert.equal(volumes['mina-play'], 30)
    assert.equal(play().state.volume, 30)
    assert.equal(play().state.muted, false)
    assert.deepEqual(voiceCalls.at(-1).args, ['打开声音', true])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('音响语音播报：通过 MiNA mibrain text_to_speech 朗读，非原生/离线音箱拒绝', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-speaker-tts-test-'))
  try {
    const devFile = join(dir, 'xiaomi-devices.json')
    const roomFile = join(dir, 'xiaomi-rooms.json')
    await writeFile(devFile, JSON.stringify({ devices: [
      { did: '900000001', name: '小爱音箱Pro', model: 'xiaomi.wifispeaker.lx06', isOnline: true },
      { did: 'offline', name: '离线音箱', model: 'xiaomi.wifispeaker.lx06', isOnline: false },
      { did: 'fake', name: '改类设备', model: 'chuangmi.camera.051a01', isOnline: true },
    ] }), 'utf8')
    await writeFile(roomFile, JSON.stringify({ rooms: [] }), 'utf8')
    const store = new DemoDeviceStore(join(dir, 'devices.json'), { devicesFile: devFile, roomsFile: roomFile })
    store.load()
    store.setKind('fake', 'speaker')
    const calls = []
    let stopTtsOk = true
    let playing = false
    const fakeMina = {
      async playStatus() { return { info: { status: playing ? 1 : 0 } } },
      async stopTts(deviceId) { calls.push(['stop_tts', deviceId]); if (!stopTtsOk) throw new Error('MiNA 错误 code=101'); playing = false; return { code: 0 } },
      async stopPlayback(deviceId) { calls.push(['player_stop', deviceId]); playing = false; return { code: 0, data: { code: 0 } } },
      async textToSpeech(deviceId, text) { calls.push(['text_to_speech', deviceId, text]); playing = true; return { code: 0, data: { code: 0 } } },
    }
    const service = new SpeakerService({
      store,
      getToken: async () => ({ userId: 'u1', micoapi: ['ignored', 'svc'] }),
      createMina: () => fakeMina,
      speakerFetcher: async () => [{ deviceId: 'mina-pro', miotDID: '900000001', name: '小爱音箱Pro', hardware: 'LX06' }],
    })
    playing = true
    const result = await service.speak(store.getDevice('900000001'), '今天有三项安排。')
    assert.equal(result.ok, true)
    assert.equal(result.localOnly, false)
    assert.equal(result.interrupted, true)
    assert.deepEqual(calls, [
      ['stop_tts', 'mina-pro'],
      ['text_to_speech', 'mina-pro', '智能介入。今天有三项安排。'],
    ], '每次真正播报前只打断一次原生 TTS，不乱轮询')
    stopTtsOk = false
    service._ownTtsUntil.clear()
    playing = true
    calls.length = 0
    const fallback = await service.speak(store.getDevice('900000001'), '兜底打断。')
    assert.equal(fallback.ok, true)
    assert.equal(fallback.interrupted, true)
    assert.deepEqual(calls, [
      ['stop_tts', 'mina-pro'],
      ['player_stop', 'mina-pro'],
      ['text_to_speech', 'mina-pro', '智能介入。兜底打断。'],
    ], 'stop_tts 不支持时只兜底一次 player_stop，再播报')

    // 没有原生语音在播时：不打断、不加“智能介入”，直接输出。
    playing = false
    service._ownTtsUntil.clear()
    calls.length = 0
    const quiet = await service.speak(store.getDevice('900000001'), '排队输出。')
    assert.equal(quiet.interrupted, false)
    assert.deepEqual(calls, [['text_to_speech', 'mina-pro', '排队输出。']])

    // 上一条 DeepSeek 语音还在播时的新输出：可停掉旧播放，但不标“智能介入”。
    calls.length = 0
    const queued = await service.speak(store.getDevice('900000001'), '下一条排队输出。')
    assert.equal(queued.interrupted, false)
    assert.equal(calls.at(-1)[2], '下一条排队输出。')

    // 过程播报走 50 字总上限（含“智能介入。”前缀）。
    service._ownTtsUntil.clear()
    playing = true
    calls.length = 0
    const progress = await service.speak(store.getDevice('900000001'), '任务进行中，已用时约 40 秒，已经执行了很多步工具操作并继续处理。', { maxChars: 50 })
    assert.equal(progress.ok, true)
    assert.equal(progress.interrupted, true)
    assert.equal(calls.at(-1)[2].slice(0, 5), '智能介入。')
    assert.ok(calls.at(-1)[2].length <= 50)

    assert.equal((await service.speak(store.getDevice('offline'), '你好')).ok, false)
    assert.equal((await service.speak(store.getDevice('fake'), '你好')).ok, false)
    await service.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MinaClient 语音播报请求：mibrain stop_tts / player_stop / text_to_speech 三个 ubus 调用', async () => {
  const requests = []
  const client = new MinaClient({
    token: { userId: 'u1', micoapi: ['ignored', 'svc'] },
    fetchImpl: async (url, options) => {
      requests.push({ url, options })
      return { ok: true, json: async () => ({ code: 0, data: { code: 0 } }) }
    },
  })
  await client.stopTts('mina-pro')
  await client.stopPlayback('mina-pro')
  const result = await client.textToSpeech('mina-pro', '下午两点开会')
  assert.deepEqual(result, { code: 0, data: { code: 0 } })
  assert.equal(requests.length, 3)
  const stopForm = new URLSearchParams(requests[0].options.body)
  assert.equal(stopForm.get('method'), 'stop_tts')
  assert.equal(stopForm.get('path'), 'mibrain')
  assert.deepEqual(JSON.parse(stopForm.get('message')), {})
  const playbackForm = new URLSearchParams(requests[1].options.body)
  assert.equal(playbackForm.get('method'), 'player_play_operation')
  assert.equal(playbackForm.get('path'), 'mediaplayer')
  assert.deepEqual(JSON.parse(playbackForm.get('message')), { action: 'stop', media: 'app_ios' })
  const captured = requests[2]
  assert.match(captured.url, /api2\.mina\.mi\.com\/remote\/ubus/)
  assert.equal(captured.options.method, 'POST')
  const form = new URLSearchParams(captured.options.body)
  assert.equal(form.get('deviceId'), 'mina-pro')
  assert.equal(form.get('method'), 'text_to_speech')
  assert.equal(form.get('path'), 'mibrain')
  assert.deepEqual(JSON.parse(form.get('message')), { text: '下午两点开会' })
})

test('拖动期间晚到的旧轮询结果不会覆盖新音量或制造不一致提醒', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-speaker-race-'))
  try {
    const devFile = join(dir, 'xiaomi-devices.json')
    const roomFile = join(dir, 'xiaomi-rooms.json')
    await writeFile(devFile, JSON.stringify({ devices: [
      { did: '900000001', name: '小爱音箱Pro', model: 'xiaomi.wifispeaker.lx06', isOnline: true },
    ] }), 'utf8')
    await writeFile(roomFile, JSON.stringify({ rooms: [{ roomId: 'r1', room: '主卧', dids: ['900000001'] }] }), 'utf8')
    const store = new DemoDeviceStore(join(dir, 'devices.json'), { devicesFile: devFile, roomsFile: roomFile })
    store.load()

    const actual = { volume: 45 }
    let blocked = false
    let release
    const fakeMiio = {
      async getProps() {
        if (!blocked) {
          blocked = true
          const snapshot = actual.volume
          await new Promise((resolve) => { release = resolve })
          return [{ siid: 2, piid: 1, code: 0, value: snapshot }]
        }
        return [{ siid: 2, piid: 1, code: 0, value: actual.volume }]
      },
      async action() { return { code: 0 } },
    }
    const fakeMina = {
      async setVolume(_deviceId, volume) {
        actual.volume = volume
        return { code: 0, data: { code: 0 } }
      },
    }
    const service = new SpeakerService({
      store,
      getToken: async () => ({ userId: 'u1', micoapi: ['ignored', 'svc'], xiaomiio: ['sec', 'svc'] }),
      createMina: () => fakeMina,
      createMiio: () => fakeMiio,
      speakerFetcher: async () => [{ deviceId: 'mina-pro', miotDID: '900000001', name: '小爱音箱Pro', hardware: 'LX06' }],
      pollIntervalMs: 60000,
    })

    const polling = service.refreshAll()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(typeof release, 'function')
    const result = await service.act(store.getDevice('900000001'), 'set_volume', { volume: 60 })
    assert.equal(result.ok, true)
    assert.equal(actual.volume, 60)
    release()
    await polling
    // 旧轮询抓到的 45 晚到了，但它开始读取时版本较旧，必须被丢弃。
    assert.equal(store.getDevice('900000001').state.volume, 60)
    assert.equal(store.getDevice('900000001').stateError, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('按需查询：无常驻轮询，设置后30秒窗口内间隔确认，force 刷新覆盖 pending', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-speaker-cooldown-'))
  try {
    const devFile = join(dir, 'xiaomi-devices.json')
    const roomFile = join(dir, 'xiaomi-rooms.json')
    await writeFile(devFile, JSON.stringify({ devices: [
      { did: '900000001', name: '小爱音箱Pro', model: 'xiaomi.wifispeaker.lx06', isOnline: true },
    ] }), 'utf8')
    await writeFile(roomFile, JSON.stringify({ rooms: [{ roomId: 'r1', room: '主卧', dids: ['900000001'] }] }), 'utf8')
    const store = new DemoDeviceStore(join(dir, 'devices.json'), { devicesFile: devFile, roomsFile: roomFile })
    store.load()

    const actual = { volume: 45 }
    let reported = 45
    let reads = 0
    const fakeMiio = {
      async getProps() {
        reads += 1
        return [{ siid: 2, piid: 1, code: 0, value: reported }]
      },
      async action() { return { code: 0 } },
    }
    const fakeMina = {
      async setVolume(_deviceId, volume) {
        actual.volume = volume
        return { code: 0, data: { code: 0 } }
      },
    }
    const service = new SpeakerService({
      store,
      getToken: async () => ({ userId: 'u1', micoapi: ['ignored', 'svc'], xiaomiio: ['sec', 'svc'] }),
      createMina: () => fakeMina,
      createMiio: () => fakeMiio,
      speakerFetcher: async () => [{ deviceId: 'mina-pro', miotDID: '900000001', name: '小爱音箱Pro', hardware: 'LX06' }],
      pollIntervalMs: 60000,
      volumeQueryCooldownMs: 20,
      volumeConfirmIntervalMs: 20,
      volumeConfirmWindowMs: 500,
    })

    await service.refreshAll()
    assert.equal(reads, 1)
    service.start()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(reads, 1, 'start() 不应再启动常驻状态轮询')
    const readsBeforeSet = reads
    const set = await service.act(store.getDevice('900000001'), 'set_volume', { volume: 60 })
    assert.equal(set.ok, true)
    const readsAfterSet = reads
    assert.equal(readsAfterSet, readsBeforeSet + 1, '写入被接受后不应立刻用可能滞后的 MIoT 回读判定失败')
    assert.equal(store.getDevice('900000001').statePending, true)
    assert.equal(store.getDevice('900000001').stateError, null)
    const waitUntil = async function (check, timeout = 1500) {
      const started = Date.now()
      while (Date.now() - started < timeout) {
        if (check()) return true
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      return false
    }
    // 确认窗口里第一次查询仍可能读到旧值：不覆盖目标、不报错，继续间隔重试。
    reported = 45
    assert.equal(await waitUntil(function () { return reads > readsAfterSet }, 600), true)
    assert.equal(store.getDevice('900000001').state.volume, 60)
    assert.equal(store.getDevice('900000001').statePending, true)
    assert.equal(store.getDevice('900000001').stateError, null)
    assert.equal(actual.volume, 60)

    // MIoT 追到目标值后才确认并清 pending，之后停止该设备的查询。
    reported = 60
    assert.equal(await waitUntil(function () { return store.getDevice('900000001').statePending === false }, 600), true)
    assert.equal(store.getDevice('900000001').state.volume, 60)
    assert.equal(store.getDevice('900000001').stateError, null)
    const readsAtConfirmed = reads
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(reads, readsAtConfirmed, '确认成功后应停止该设备的间隔查询')

    // 刷新图标走 force：无视 pending，重新获取并采用设备实际读数。
    reported = 60
    const again = await service.act(store.getDevice('900000001'), 'set_volume', { volume: 70 })
    assert.equal(again.ok, true)
    assert.equal(store.getDevice('900000001').state.volume, 70)
    assert.equal(store.getDevice('900000001').statePending, true)
    await service.refreshAll({ force: true })
    assert.equal(store.getDevice('900000001').state.volume, 60)
    assert.equal(store.getDevice('900000001').statePending, false)
    const readsAfterForce = reads
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(reads, readsAfterForce, 'force 刷新已清 pending，旧的确认定时器不应继续查询')
    await service.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
