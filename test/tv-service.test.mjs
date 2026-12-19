import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import { DemoDeviceStore } from '../lib/demo-devices.js'
import { TvService } from '../lib/tv-service.js'

test('电视真实控制：开关/音量/静音/信号源映射到 miir.tv.ir01 的 MIoT 动作', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-tv-test-'))
  try {
    const devFile = join(dir, 'xiaomi-devices.json')
    const roomFile = join(dir, 'xiaomi-rooms.json')
    await writeFile(devFile, JSON.stringify({ devices: [
      { did: 'tv1', name: '电视', model: 'miir.tv.ir01', isOnline: true },
    ] }), 'utf8')
    await writeFile(roomFile, JSON.stringify({ rooms: [{ roomId: 'r1', room: '大厅', dids: ['tv1'] }] }), 'utf8')
    const store = new DemoDeviceStore(join(dir, 'devices.json'), { devicesFile: devFile, roomsFile: roomFile })
    store.load()
    const calls = []
    const fake = {
      async action(did, siid, aiid, args) {
        calls.push({ did, siid, aiid, args })
        return { code: 0 }
      },
    }
    const service = new TvService({
      store,
      getToken: async () => ({ xiaomiio: ['sec', 'svc'] }),
      createMiio: () => fake,
    })
    const tv = () => store.getDevice('tv1')

    assert.equal((await service.act(tv(), 'power_on')).ok, true)
    assert.deepEqual(calls.at(-1), { did: 'tv1', siid: 2, aiid: 5, args: [] })
    assert.equal(tv().state.power, true)

    assert.equal((await service.act(tv(), 'volume_up')).ok, true)
    assert.equal(calls.at(-1).aiid, 4)
    assert.equal(tv().state.volume, 25)
    assert.equal((await service.act(tv(), 'volume_down')).ok, true)
    assert.equal(calls.at(-1).aiid, 3)
    assert.equal(tv().state.volume, 20)

    assert.equal((await service.act(tv(), 'mute')).ok, true)
    assert.equal(calls.at(-1).aiid, 7)
    assert.equal(tv().state.muted, true)
    assert.equal((await service.act(tv(), 'mute_toggle')).ok, true)
    assert.equal(calls.at(-1).aiid, 8)
    assert.equal(tv().state.muted, false)
    assert.equal((await service.act(tv(), 'unmute')).ok, true)
    assert.equal(calls.at(-1).aiid, 8)

    const beforeSource = calls.length
    assert.equal((await service.act(tv(), 'input_source_switch')).ok, true)
    assert.deepEqual(calls.at(-1), { did: 'tv1', siid: 2, aiid: 9, args: [] })
    assert.equal(calls.length, beforeSource + 1)
    assert.equal(tv().state.power, true)

    assert.equal((await service.act(tv(), 'set_volume', { volume: 30 })).ok, true)
    assert.equal(tv().state.volume, 30)
    assert.equal(calls.slice(beforeSource + 1).every((c) => c.aiid === 4), true)

    assert.equal((await service.act(tv(), 'power_off')).ok, true)
    assert.equal(calls.at(-1).aiid, 6)
    assert.equal(tv().state.power, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
