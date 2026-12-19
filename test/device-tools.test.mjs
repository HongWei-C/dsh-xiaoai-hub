import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import { DemoDeviceStore } from '../lib/demo-devices.js'
import { registerDeviceTools } from '../lib/device-tools.js'

test('每种设备类型注册独立 DSH 工具，并能通过同一控制入口操作', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-tools-test-'))
  try {
    const devFile = join(dir, 'xiaomi-devices.json')
    const roomFile = join(dir, 'xiaomi-rooms.json')
    await writeFile(devFile, JSON.stringify({ devices: [
      { did: 'ac1', name: '客厅空调', model: 'miir.aircondition.ir02', isOnline: true },
      { did: 'tv1', name: '电视', model: 'miir.tv.ir01', isOnline: true },
      { did: 'sp1', name: '小爱音箱Pro', model: 'xiaomi.wifispeaker.lx06', isOnline: true },
      { did: 'cam1', name: '摄像头', model: 'chuangmi.camera.051a01', isOnline: true },
    ] }), 'utf8')
    await writeFile(roomFile, JSON.stringify({ rooms: [
      { roomId: 'r1', room: '大厅', home: '我的家', dids: ['ac1', 'tv1', 'sp1', 'cam1'] },
    ] }), 'utf8')
    const store = new DemoDeviceStore(join(dir, 'devices.json'), { devicesFile: devFile, roomsFile: roomFile })
    store.load()

    const registered = new Map()
    const ctx = {
      get(name) {
        if (name !== 'tools') return undefined
        return { register(def) { registered.set(def.name, def); return () => registered.delete(def.name) } }
      },
      effect(fn) { fn() },
    }
    assert.equal(registerDeviceTools(ctx, store), true)
    assert.deepEqual([...registered.keys()].sort(), ['xiaoai_ac', 'xiaoai_speaker', 'xiaoai_tv'])
    const ac = registered.get('xiaoai_ac')
    const tv = registered.get('xiaoai_tv')
    const speaker = registered.get('xiaoai_speaker')
    assert.deepEqual(ac.parameters.required, ['action'])
    assert.ok(ac.parameters.properties.action.enum.includes('set_temperature'))
    assert.ok(ac.parameters.properties.temperature)
    assert.ok(tv.parameters.properties.volume)
    assert.ok(speaker.parameters.properties.volume)
    assert.equal(speaker.parameters.properties.temperature, undefined)

    const list = await ac.execute({ action: 'list' })
    assert.equal(list.ok, true)
    assert.equal(list.localOnly, true)
    assert.equal(list.count, 1)
    assert.equal(list.devices[0].name, '客厅空调')
    assert.equal(list.devices[0].infrared, true)

    const setTemp = await ac.execute({ action: 'set_temperature', device: '客厅空调', temperature: 28 })
    assert.equal(setTemp.ok, true)
    assert.equal(setTemp.device.state.temperature, 28)
    assert.equal(setTemp.message, '客厅空调：目标温度 28°C')
    assert.equal(store.act('ac1', 'power_on').device.state.power, true)
    const status = await ac.execute({ action: 'status', device: 'ac1' })
    assert.equal(status.device.state.power, true)
    assert.equal(status.device.state.temperature, 28)

    const vol = await tv.execute({ action: 'set_volume', device: '电视', volume: 40 })
    assert.equal(vol.ok, true)
    assert.equal(vol.device.state.volume, 40)
    const mute = await speaker.execute({ action: 'mute', device: '小爱音箱Pro' })
    assert.equal(mute.ok, true)
    assert.equal(mute.device.state.muted, true)

    const bad = await ac.execute({ action: 'volume_up', device: '客厅空调' })
    assert.equal(bad.ok, false)
    const missing = await tv.execute({ action: 'set_volume', device: '电视' })
    assert.equal(missing.ok, false)
    // 摄像头是未分类，不在任何类型工具里
    const noSuch = await speaker.execute({ action: 'status', device: '摄像头' })
    assert.equal(noSuch.ok, false)

    // AI 设备工具同样必须先通过局域网安全门；查/写都被拦下，不执行状态变更。
    const denied = new Map()
    const blockedCalls = []
    const deniedCtx = {
      get(name) {
        if (name !== 'tools') return undefined
        return { register(def) { denied.set(def.name, def); return () => denied.delete(def.name) } }
      },
      effect(fn) { fn() },
    }
    registerDeviceTools(deniedCtx, store, null, null, { warn() {} }, async (input) => {
      blockedCalls.push(input.action)
      return { ok: false, error: '局域网安全门未通过：测试拒绝' }
    })
    const deniedAc = denied.get('xiaoai_ac')
    const deniedList = await deniedAc.execute({ action: 'list' })
    assert.equal(deniedList.ok, false)
    assert.match(deniedList.error, /局域网安全门未通过/)
    const tempBefore = store.getDevice('ac1').state.temperature
    const deniedSet = await deniedAc.execute({ action: 'set_temperature', device: 'ac1', temperature: 16 })
    assert.equal(deniedSet.ok, false)
    assert.equal(store.getDevice('ac1').state.temperature, tempBefore)
    assert.deepEqual(blockedCalls, ['list', 'set_temperature'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
