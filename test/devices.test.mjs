import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import { DemoDeviceStore, AC_MAX_TEMP, AC_MIN_TEMP, guessKind } from '../lib/demo-devices.js'

const inventory = {
  count: 7,
  devices: [
    { did: 'ac1', name: '客厅空调', model: 'miir.aircondition.ir02', isOnline: true },
    { did: 'tv1', name: '电视', model: 'miir.tv.ir01', isOnline: true },
    { did: 'sp1', name: '小爱音箱Pro', model: 'xiaomi.wifispeaker.lx06', isOnline: true },
    { did: 'cam1', name: '摄像头', model: 'chuangmi.camera.051a01', isOnline: true },
    { did: 'off1', name: '离线空调', model: 'miir.aircondition.ir02', isOnline: false },
    { did: 'free1', name: '手表', model: 'mijia.watch.n62', isOnline: true },
    { did: 'native1', name: '联网空调', model: 'xiaomi.aircondition.mc1', isOnline: true },
  ],
}
const rooms = {
  rooms: [
    { roomId: 'r1', room: '大厅', home: '我的家', dids: ['ac1', 'tv1', 'sp1', 'cam1', 'off1', 'native1'] },
  ],
}

async function makeStore() {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-devices-test-'))
  const devFile = join(dir, 'xiaomi-devices.json')
  const roomFile = join(dir, 'xiaomi-rooms.json')
  await writeFile(devFile, JSON.stringify(inventory), 'utf8')
  await writeFile(roomFile, JSON.stringify(rooms), 'utf8')
  const store = new DemoDeviceStore(join(dir, 'devices.json'), { devicesFile: devFile, roomsFile: roomFile })
  store.load()
  return { dir, store }
}

test('自动分类：空调 / 电视 / 音响 / 未分类，红外标记与房间分组', async () => {
  assert.equal(guessKind({ name: '客厅空调', model: 'miir.aircondition.ir02' }), 'ac')
  assert.equal(guessKind({ name: '电视', model: 'miir.tv.ir01' }), 'tv')
  assert.equal(guessKind({ name: '小爱音箱Pro', model: 'xiaomi.wifispeaker.lx06' }), 'speaker')
  assert.equal(guessKind({ name: '摄像头', model: 'chuangmi.camera.051a01' }), 'other')
  const { dir, store } = await makeStore()
  try {
    const snap = store.snapshot()
    assert.equal(snap.simulated, true)
    assert.equal(snap.inventoryLoaded, true)
    assert.equal(snap.inventoryCount, 7)
    assert.deepEqual(snap.rooms.map((r) => r.name), ['大厅', '未分配'])
    assert.equal(snap.rooms[0].devices.length, 6)
    const devices = Object.fromEntries(snap.devices.map((d) => [d.id, d]))
    assert.equal(devices.ac1.kind, 'ac')
    assert.equal(devices.tv1.kind, 'tv')
    assert.equal(devices.sp1.kind, 'speaker')
    assert.equal(devices.cam1.kind, 'other')
    assert.equal(devices.off1.kind, 'ac')
    assert.equal(devices.free1.kind, 'other')
    assert.equal(devices.native1.kind, 'ac')
    assert.equal(devices.ac1.infrared, true)
    assert.equal(devices.tv1.infrared, true)
    assert.equal(devices.sp1.infrared, false)
    assert.equal(devices.native1.infrared, false)
    assert.match(devices.ac1.stateDescription, /红外设备/)
    assert.match(devices.ac1.stateDescription, /上次操作/)
    assert.match(devices.sp1.stateDescription, /非红外设备/)
    assert.match(devices.sp1.stateDescription, /查询/)
    assert.equal(devices.free1.room, '未分配')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('各类型控制接口：空调/电视/音响独立动作，高低边界与离线/未分类拒绝', async () => {
  const { dir, store } = await makeStore()
  try {
    assert.equal(store.act('ac1', 'temperature_up').device.state.temperature, 27)
    assert.equal(store.act('ac1', 'set_temperature', { temperature: 29 }).device.state.temperature, 29)
    assert.equal(store.act('ac1', 'power_on').device.state.power, true)
    for (let i = 0; i < 8; i++) store.act('ac1', 'temperature_up')
    assert.equal(store.act('ac1', 'temperature_up').device.state.temperature, AC_MAX_TEMP)
    for (let i = 0; i < 40; i++) store.act('ac1', 'temperature_down')
    assert.equal(store.act('ac1', 'temperature_down').device.state.temperature, AC_MIN_TEMP)
    assert.equal(store.act('ac1', 'power_off').device.state.power, false)

    assert.equal(store.act('tv1', 'volume_up').device.state.volume, 25)
    assert.equal(store.act('tv1', 'set_volume', { volume: 70 }).device.state.volume, 70)
    assert.equal(store.act('tv1', 'mute_toggle').device.state.muted, true)
    assert.equal(store.act('tv1', 'unmute').device.state.muted, false)

    assert.equal(store.act('sp1', 'volume_up').device.state.volume, 35)
    assert.equal(store.act('sp1', 'set_volume', { volume: 10 }).device.state.volume, 10)
    assert.equal(store.act('sp1', 'mute_toggle').device.state.muted, true)
    assert.equal(store.act('sp1', 'power_toggle').ok, false)

    assert.equal(store.act('off1', 'power_toggle').ok, false)
    assert.equal(store.act('off1', 'power_toggle').error, '设备离线')
    assert.equal(store.act('cam1', 'power_toggle').ok, false)
    assert.equal(store.act('tv1', 'temperature_up').ok, false)
    assert.equal(store.act('ac1', 'volume_up').ok, false)
    assert.equal(store.act('nope', 'power_toggle').ok, false)
    assert.equal(store.act('ac1', 'set_temperature', {}).ok, false)
    assert.equal(store.act('tv1', 'set_volume', {}).ok, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AI 工具目标解析 list/resolveDevice；手动改类别持久化', async () => {
  const { dir, store } = await makeStore()
  try {
    assert.equal(store.listByKind('ac').length, 3)
    assert.equal(store.resolveDevice('ac', '客厅空调').device.id, 'ac1')
    assert.equal(store.resolveDevice('tv', '').device.id, 'tv1')
    assert.equal(store.resolveDevice('ac', '').ok, false)
    assert.equal(store.resolveDevice('speaker', '不存在').ok, false)

    const changed = store.setKind('cam1', 'speaker')
    assert.equal(changed.device.kind, 'speaker')
    assert.deepEqual(changed.device.state, { volume: 30, muted: false })
    assert.equal(store.act('cam1', 'volume_down').device.state.volume, 25)
    assert.equal(store.act('cam1', 'volume_up').device.state.volume, 30)

    assert.equal(store.setKind('sp1', 'tv').device.kind, 'tv')
    assert.equal(store.setKind('tv1', 'ac').device.kind, 'ac')
    assert.equal(store.setKind('tv1', 'bogus').ok, false)
    assert.equal(store.setKind('nope', 'ac').ok, false)
    // 红外标签只用于空调/电视：把红外设备改成音响类别后不再标红外
    const acAsSpeaker = store.setKind('ac1', 'speaker').device
    assert.equal(acAsSpeaker.infrared, false)
    assert.match(acAsSpeaker.stateDescription, /非红外设备/)

    const offline = store.setDeviceOnline('ac1', false)
    assert.equal(offline.online, false)
    assert.equal(store.getDevice('ac1').online, false)
    assert.equal(store.setDeviceOnline('nope', true), null)

    const saved = JSON.parse(await readFile(join(dir, 'devices.json'), 'utf8'))
    assert.equal(saved.version, 2)
    assert.equal(saved.assignments.cam1, 'speaker')

    const again = new DemoDeviceStore(join(dir, 'devices.json'), {
      devicesFile: join(dir, 'xiaomi-devices.json'),
      roomsFile: join(dir, 'xiaomi-rooms.json'),
    })
    again.load()
    const snap = again.snapshot()
    assert.equal(snap.devices.find((d) => d.id === 'cam1').kind, 'speaker')
    assert.equal(snap.devices.find((d) => d.id === 'cam1').state.volume, 30)
    assert.equal(snap.devices.find((d) => d.id === 'tv1').kind, 'ac')
    assert.equal(snap.devices.find((d) => d.id === 'sp1').kind, 'tv')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
