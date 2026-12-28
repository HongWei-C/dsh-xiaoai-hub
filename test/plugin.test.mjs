import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { apply, inject } from '../index.js'

function makeReq({ method = 'GET', url, headers = {}, body = null }) {
  const req = Readable.from(body === null ? [] : [Buffer.from(JSON.stringify(body), 'utf8')])
  req.method = method
  req.url = url
  req.headers = headers
  return req
}

function makeRes() {
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  return {
    status: 0,
    headers: {},
    body: null,
    writeHead(code, headers) {
      this.status = code
      this.headers = headers || {}
    },
    end(data) {
      this.body = data ? String(data) : ''
      resolveDone(this)
    },
    done,
  }
}

test('Host 插件：声明 credentials 依赖，冷启动等凭据服务就绪后再 apply', () => {
  // 只靠 apply 里的 ctx.get('credentials') 在冷启动竞态下会拿到 undefined，导致每次重启都显示未登录。
  assert.ok(inject.includes('credentials'))
  assert.ok(inject.includes('webServer'))
})

test('Host 插件：注册路由、状态接口、演示设备操作与输入轮询生命周期', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-plugin-test-'))
  const oldHome = process.env.XIAOAI_HOME
  process.env.XIAOAI_HOME = dir
  try {
    await writeFile(join(dir, 'xiaomi-devices.json'), JSON.stringify({ devices: [
      { did: 'ac1', name: '客厅空调', model: 'miir.aircondition.ir02', isOnline: true },
      { did: 'tv1', name: '电视', model: 'miir.tv.ir01', isOnline: true },
      { did: 'sp1', name: '小爱音箱Pro', model: 'xiaomi.wifispeaker.lx06', isOnline: true },
      { did: 'cam1', name: '摄像头', model: 'chuangmi.camera.051a01', isOnline: true },
    ] }), 'utf8')
    await writeFile(join(dir, 'xiaomi-rooms.json'), JSON.stringify({ rooms: [
      { roomId: 'r1', room: '大厅', home: '我的家', dids: ['ac1', 'tv1', 'sp1', 'cam1'] },
    ] }), 'utf8')
    let route = null
    const cleanups = []
    const ctx = {
      webServer: {
        register(r) {
          route = r
          return () => {}
        },
      },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
      },
    }
    apply(ctx, {})
    assert.equal(route?.path, '/api/xiaoai-home')
    assert.equal(route?.kind, 'prefix')

    // 等输入轮询至少走完一次（没有 token → unconfigured，不发网络请求）
    await new Promise((resolve) => setTimeout(resolve, 150))

    const reqState = makeReq({ url: '/api/xiaoai-home/state', headers: { host: '127.0.0.1:8156' } })
    const resState = makeRes()
    route.handler(reqState, resState)
    await resState.done
    assert.equal(resState.status, 200)
    const state = JSON.parse(resState.body)
    assert.equal(state.ok, true)
    assert.equal(state.layers.input, 'xiaomi-cloud')
    assert.equal(state.layers.scheduler, 'per-speaker-queue')
    assert.equal(state.layers.decision, 'dsh-agent')
    assert.equal(state.layers.execution, 'mixed')
    assert.equal(state.speakerSessions.workspace, '', '没有配置 workspace 时不再默认用插件所在目录')
    assert.equal(state.voiceSettings.workspace, '')
    assert.equal(state.account.username, '')
    assert.deepEqual(state.speakerSessions.sessions, [])
    assert.equal(state.speakerSync.native, true)
    assert.equal(state.layers.inventory, 'xiaomi-cloud')
    assert.equal(state.login.phase, 'idle')
    assert.equal(state.input.phase, 'unconfigured')
    assert.equal(state.input.loginRequired, true)
    assert.deepEqual(state.xiaomiioAuth, { reauthRequired: false, at: null })
    assert.deepEqual(state.devices.devices.map((d) => d.kind).sort(), ['ac', 'other', 'speaker', 'tv'])
    assert.equal(state.devices.simulated, true)
    assert.equal(state.devices.rooms[0].name, '大厅')
    assert.equal(state.devices.rooms[0].devices.length, 4)

    // MDI 图标映射接口
    const resIcons = makeRes()
    route.handler(makeReq({ url: '/api/xiaoai-home/icons', headers: { host: '127.0.0.1:8156' } }), resIcons)
    await resIcons.done
    assert.equal(resIcons.status, 200)
    const iconData = JSON.parse(resIcons.body)
    assert.equal(iconData.source, 'mdi')
    assert.equal(iconData.mapping.ac, 'mdi:air-conditioner')
    assert.match(iconData.icons.ac, /<svg/)
    assert.match(iconData.icons.speaker, /currentColor/)
    assert.match(iconData.icons.models['chuangmi.camera.051a01'], /<svg/)
    assert.match(iconData.icons.models['miir.aircondition.ir02'], /<svg/)

    // 按需刷新接口（面板进入/刷新按钮）
    const reqRefresh = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/speakers/refresh',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { force: true },
    })
    const resRefresh = makeRes()
    route.handler(reqRefresh, resRefresh)
    await resRefresh.done
    assert.equal(resRefresh.status, 200)
    const refreshed = JSON.parse(resRefresh.body)
    assert.equal(refreshed.ok, true)
    assert.equal(refreshed.state.ok, true)
    assert.equal(refreshed.state.speakerSync.mode, 'on-demand')

    // 单设备刷新入口已注册；测试环境没有凭据，所以空调返回未登录错误而不是崩溃。
    const reqDeviceRefresh = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/devices/refresh',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { id: 'ac1' },
    })
    const resDeviceRefresh = makeRes()
    route.handler(reqDeviceRefresh, resDeviceRefresh)
    await resDeviceRefresh.done
    assert.equal(resDeviceRefresh.status, 400)
    assert.match(JSON.parse(resDeviceRefresh.body).error, /尚未登录/)

    // 测试环境没有凭据、无法确认本机在小爱音箱所在局域网：设备控制先被局域网门拒绝，不改状态。
    const reqAct = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/devices/action',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { id: 'ac1', action: 'power_toggle' },
    })
    const resAct = makeRes()
    route.handler(reqAct, resAct)
    await resAct.done
    assert.equal(resAct.status, 400)
    const acted = JSON.parse(resAct.body)
    assert.equal(acted.ok, false)
    assert.match(acted.error, /局域网安全门未通过/)
    const ac = acted.state.devices.devices.find((d) => d.id === 'ac1')
    assert.equal(ac.state.power, false)
    const onDisk = JSON.parse(await readFile(join(dir, 'devices.json'), 'utf8'))
    assert.notEqual(onDisk.states?.ac1?.state?.power, true)

    // 手动改类别：摄像头 -> 电视
    const reqKind = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/devices/kind',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { id: 'cam1', kind: 'tv' },
    })
    const resKind = makeRes()
    route.handler(reqKind, resKind)
    await resKind.done
    assert.equal(resKind.status, 200)
    const changed = JSON.parse(resKind.body)
    assert.equal(changed.device.kind, 'tv')
    assert.equal(changed.state.devices.devices.find((d) => d.id === 'cam1').kind, 'tv')

    // 跨源拒绝
    const resBad = makeRes()
    const reqBad = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/devices/action',
      headers: { host: '127.0.0.1:8156', origin: 'http://evil.example' },
      body: { id: 'ac1', action: 'power_toggle' },
    })
    route.handler(reqBad, resBad)
    await resBad.done
    assert.equal(resBad.status, 403)

    // 未知 action 不改变状态
    const resInvalid = makeRes()
    const reqInvalid = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/devices/action',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { id: 'tv1', action: 'temperature_up' },
    })
    route.handler(reqInvalid, resInvalid)
    await resInvalid.done
    assert.equal(resInvalid.status, 400)
    assert.equal(JSON.parse(resInvalid.body).ok, false)

    // 退出登录：设备/房间缓存从内存和磁盘清掉，页面状态回到未登录
    const resLogout = makeRes()
    const reqLogout = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/login/logout',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: {},
    })
    route.handler(reqLogout, resLogout)
    await resLogout.done
    assert.equal(resLogout.status, 200)
    const loggedOut = JSON.parse(resLogout.body)
    assert.equal(loggedOut.ok, true)
    assert.equal(loggedOut.state.input.phase, 'unconfigured')
    assert.equal(loggedOut.state.devices.inventoryLoaded, false)
    assert.equal(loggedOut.state.devices.devices.length, 0)
    assert.equal(loggedOut.state.devices.rooms.length, 0)
    assert.equal(await readFile(join(dir, 'xiaomi-devices.json'), 'utf8').then(() => false).catch(() => true), true)
    assert.equal(await readFile(join(dir, 'xiaomi-rooms.json'), 'utf8').then(() => false).catch(() => true), true)

    for (const dispose of cleanups) await dispose()
  } finally {
    if (oldHome === undefined) delete process.env.XIAOAI_HOME
    else process.env.XIAOAI_HOME = oldHome
    await rm(dir, { recursive: true, force: true })
  }
})

test('Host 插件：config.workspace 指定所有音箱共享工作区，会话清理参数来自配置', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-plugin-config-test-'))
  const oldHome = process.env.XIAOAI_HOME
  process.env.XIAOAI_HOME = dir
  try {
    let route = null
    const cleanups = []
    const ctx = {
      webServer: {
        register(r) {
          route = r
          return () => {}
        },
      },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
      },
    }
    let nextPick = join(dir, 'picked-by-windows-dialog')
    let pickCalls = 0
    ctx.directoryPicker = {
      capability() {
        return {
          kind: 'native',
          async pick(signal) {
            pickCalls += 1
            assert.ok(signal)
            return nextPick
          },
        }
      },
    }
    const workspace = join(dir, 'custom shared workspace')
    const speakerKey = '0123456789abcdef'
    await writeFile(join(dir, 'speaker-sessions.json'), JSON.stringify({
      version: 1,
      sessions: { [speakerKey]: { sessionId: 'session-test', speakerName: '小爱音箱Pro', hardware: 'LX06', workspace, createdAt: 1, updatedAt: 1 } },
    }), 'utf8')
    apply(ctx, { workspace, sessionIdleTimeout: 123450, sessionSweepIntervalMs: 200000, maxQueue: 7 })
    await new Promise((resolve) => setTimeout(resolve, 80))
    const res = makeRes()
    route.handler(makeReq({ url: '/api/xiaoai-home/state', headers: { host: '127.0.0.1:8156' } }), res)
    await res.done
    const state = JSON.parse(res.body)
    assert.equal(state.speakerSessions.workspace, workspace)
    assert.equal(state.speakerSessions.idleTimeoutMs, 1800000, '低于30分钟的回收配置会自动提升到30分钟')
    assert.equal(state.speakerSessions.sweepIntervalMs, 200000)
    assert.equal(state.speakerSessions.maxQueue, 7)
    assert.equal(state.voiceSettings.workspace, workspace)
    assert.equal(state.voiceSettings.defaultEnabled, true)
    assert.equal(state.speakerSessions.sessions[0].speakerKey, speakerKey)

    const nextWorkspace = join(dir, 'panel workspace')
    const reqWorkspace = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/voice/settings',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { workspace: nextWorkspace },
    })
    const resWorkspace = makeRes()
    route.handler(reqWorkspace, resWorkspace)
    await resWorkspace.done
    assert.equal(resWorkspace.status, 200)
    const savedWorkspace = JSON.parse(resWorkspace.body)
    assert.equal(savedWorkspace.state.voiceSettings.workspace, nextWorkspace)
    assert.equal(savedWorkspace.state.speakerSessions.workspace, nextWorkspace)

    const reqWake = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/voice/settings',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { wakeWord: ' 小助手 ' },
    })
    const resWake = makeRes()
    route.handler(reqWake, resWake)
    await resWake.done
    assert.equal(resWake.status, 200)
    const savedWake = JSON.parse(resWake.body)
    assert.equal(savedWake.state.voiceSettings.wakeWord, '小助手')
    assert.equal(savedWake.state.speakerSessions.trigger, '小助手')

    const reqStop = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/voice/settings',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { stopWord: ' 别说了 ' },
    })
    const resStop = makeRes()
    route.handler(reqStop, resStop)
    await resStop.done
    assert.equal(resStop.status, 200)
    const savedStop = JSON.parse(resStop.body)
    assert.equal(savedStop.state.voiceSettings.stopWord, '别说了')

    const reqWords = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/voice/settings',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { stopTaskWord: '不做了', confirmWords: ['好的', '对的'], cancelWords: ['不要', '算了'] },
    })
    const resWords = makeRes()
    route.handler(reqWords, resWords)
    await resWords.done
    assert.equal(resWords.status, 200)
    const savedWords = JSON.parse(resWords.body)
    assert.equal(savedWords.state.voiceSettings.stopTaskWord, '不做了')
    assert.deepEqual(savedWords.state.voiceSettings.confirmWords, ['好的', '对的'])
    assert.deepEqual(savedWords.state.voiceSettings.cancelWords, ['不要', '算了'])

    const reqTimeout = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/voice/settings',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { taskBroadcastTimeoutMinutes: 7 },
    })
    const resTimeout = makeRes()
    route.handler(reqTimeout, resTimeout)
    await resTimeout.done
    assert.equal(resTimeout.status, 200)
    const savedTimeout = JSON.parse(resTimeout.body)
    assert.equal(savedTimeout.state.voiceSettings.taskBroadcastTimeoutMinutes, 7)

    const reqModel = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/voice/settings',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { voiceModel: { provider: 'deepseek-account', model: 'deepseek-chat' }, voicePrompt: ' 回答先给结论。 ' },
    })
    const resModel = makeRes()
    route.handler(reqModel, resModel)
    await resModel.done
    assert.equal(resModel.status, 200)
    const savedModel = JSON.parse(resModel.body)
    assert.deepEqual(savedModel.state.voiceSettings.voiceModel, { provider: 'deepseek-account', model: 'deepseek-chat' })
    assert.equal(savedModel.state.voiceSettings.voicePrompt, '回答先给结论。')
    assert.ok(Array.isArray(savedModel.state.voiceModels))

    const reqOff = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/voice/settings',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { speakerKey, enabled: false },
    })
    const resOff = makeRes()
    route.handler(reqOff, resOff)
    await resOff.done
    assert.equal(resOff.status, 200)
    const savedOff = JSON.parse(resOff.body)
    assert.equal(savedOff.state.voiceSettings.speakers[speakerKey], false)
    const settingsDisk = JSON.parse(await readFile(join(dir, 'voice-settings.json'), 'utf8'))
    assert.equal(settingsDisk.workspace, nextWorkspace)
    assert.equal(settingsDisk.wakeWord, '小助手')
    assert.equal(settingsDisk.stopWord, '别说了')
    assert.equal(settingsDisk.stopTaskWord, '不做了')
    assert.deepEqual(settingsDisk.confirmWords, ['好的', '对的'])
    assert.deepEqual(settingsDisk.cancelWords, ['不要', '算了'])
    assert.equal(settingsDisk.taskBroadcastTimeoutMinutes, 7)
    assert.deepEqual(settingsDisk.voiceModel, { provider: 'deepseek-account', model: 'deepseek-chat' })
    assert.equal(settingsDisk.voicePrompt, '回答先给结论。')
    assert.equal(settingsDisk.speakers[speakerKey].enabled, false)

    const reqTts = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/voice/settings',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { speakerKey, ttsEnabled: true },
    })
    const resTts = makeRes()
    route.handler(reqTts, resTts)
    await resTts.done
    assert.equal(resTts.status, 200)
    const savedTts = JSON.parse(resTts.body)
    assert.equal(savedTts.state.voiceSettings.ttsSpeakers[speakerKey], true)
    const settingsWithTts = JSON.parse(await readFile(join(dir, 'voice-settings.json'), 'utf8'))
    assert.equal(settingsWithTts.speakers[speakerKey].ttsEnabled, true)
    assert.equal(settingsWithTts.speakers[speakerKey].enabled, false, '开播报不改变接入开关')

    const reqUnknown = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/voice/settings',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { speakerKey: 'ffffffffffffffff', enabled: true },
    })
    const resUnknown = makeRes()
    route.handler(reqUnknown, resUnknown)
    await resUnknown.done
    assert.equal(resUnknown.status, 400)

    const reqPick = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/voice/pick-workspace',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: {},
    })
    const resPick = makeRes()
    route.handler(reqPick, resPick)
    await resPick.done
    assert.equal(resPick.status, 200)
    assert.equal(JSON.parse(resPick.body).workspace, nextPick)
    assert.equal(pickCalls, 1)

    nextPick = null
    const reqPickCancel = makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/voice/pick-workspace',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: {},
    })
    const resPickCancel = makeRes()
    route.handler(reqPickCancel, resPickCancel)
    await resPickCancel.done
    assert.equal(resPickCancel.status, 200)
    assert.equal(JSON.parse(resPickCancel.body).workspace, null)
    assert.equal(pickCalls, 2)
    for (const dispose of cleanups) await dispose()
  } finally {
    if (oldHome === undefined) delete process.env.XIAOAI_HOME
    else process.env.XIAOAI_HOME = oldHome
    await rm(dir, { recursive: true, force: true })
  }
})
