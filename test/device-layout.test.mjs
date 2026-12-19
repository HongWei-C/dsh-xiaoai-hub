import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import { DeviceLayoutStore } from '../lib/device-layout.js'
import { DemoDeviceStore } from '../lib/demo-devices.js'

test('卡片布局按账号隔离持久化，去重并保留顺序', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-layout-test-'))
  try {
    const file = join(dir, 'device-layouts.json')
    const first = new DeviceLayoutStore(file)
    first.load()
    assert.deepEqual(first.getOrder('1001'), [])
    first.setOrder('1001', ['b', 'a', 'b'])
    first.setOrder('2002', ['x', 'y'])
    assert.deepEqual(first.getUi('1001'), { settingsOpen: true, devicesOpen: true, roomTab: 'all' })
    first.setUi('1001', { settingsOpen: false, devicesOpen: false, roomTab: 'room:b' })

    const again = new DeviceLayoutStore(file)
    again.load()
    assert.deepEqual(again.getOrder('1001'), ['b', 'a'])
    assert.deepEqual(again.getOrder('2002'), ['x', 'y'])
    assert.deepEqual(again.getOrder('3003'), [])
    assert.equal(again.setOrder('', ['a']), null)

    first.setTabOrder('1001', ['room:b', 'all', 'room:b'])
    again.load()
    assert.deepEqual(again.getTabOrder('1001'), ['room:b', 'all'])
    assert.deepEqual(again.getOrder('1001'), ['b', 'a'])
    assert.deepEqual(again.getTabOrder('2002'), [])
    assert.equal(again.setTabOrder('', ['all']), null)
    assert.deepEqual(again.getUi('1001'), { settingsOpen: false, devicesOpen: false, roomTab: 'room:b' })
    assert.deepEqual(again.getUi('2002'), { settingsOpen: true, devicesOpen: true, roomTab: 'all' })
    assert.equal(again.setUi('', { settingsOpen: false }), null)
    again.setUi('1001', { settingsOpen: true })
    assert.deepEqual(again.getUi('1001'), { settingsOpen: true, devicesOpen: false, roomTab: 'room:b' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('设备快照按自定义顺序排列，同时保持房间分组', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-layout-snapshot-'))
  try {
    const devFile = join(dir, 'xiaomi-devices.json')
    const roomFile = join(dir, 'xiaomi-rooms.json')
    await writeFile(devFile, JSON.stringify({ devices: [
      { did: 'ac1', name: '空调1', model: 'miir.aircondition.ir02', isOnline: true },
      { did: 'ac2', name: '空调2', model: 'miir.aircondition.ir02', isOnline: true },
      { did: 'ac3', name: '空调3', model: 'miir.aircondition.ir02', isOnline: true },
      { did: 'tv1', name: '电视', model: 'miir.tv.ir01', isOnline: true },
    ] }), 'utf8')
    await writeFile(roomFile, JSON.stringify({ rooms: [
      { roomId: 'r1', room: '大厅', dids: ['ac1', 'ac2', 'ac3'] },
      { roomId: 'r2', room: '主卧', dids: ['tv1'] },
    ] }), 'utf8')
    const store = new DemoDeviceStore(join(dir, 'devices.json'), { devicesFile: devFile, roomsFile: roomFile })
    store.load()
    const snap = store.snapshot(['ac3', 'ac1', 'tv1'])
    assert.deepEqual(snap.devices.map((d) => d.id), ['ac3', 'ac1', 'tv1', 'ac2'])
    assert.deepEqual(snap.rooms.find((r) => r.name === '大厅').devices.map((d) => d.id), ['ac3', 'ac1', 'ac2'])
    assert.deepEqual(snap.rooms.find((r) => r.name === '主卧').devices.map((d) => d.id), ['tv1'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
