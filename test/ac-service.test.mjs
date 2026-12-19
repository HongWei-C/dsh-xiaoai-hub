import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import { DemoDeviceStore } from '../lib/demo-devices.js'
import { AcService } from '../lib/ac-service.js'

test('空调真实控制：开关用 turn-on/turn-off、温度/模式写属性、风力用 fan-speed 动作', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-ac-test-'))
  try {
    const devFile = join(dir, 'xiaomi-devices.json')
    const roomFile = join(dir, 'xiaomi-rooms.json')
    await writeFile(devFile, JSON.stringify({ devices: [
      { did: 'ac1', name: '客厅空调', model: 'miir.aircondition.ir02', isOnline: true },
    ] }), 'utf8')
    await writeFile(roomFile, JSON.stringify({ rooms: [{ roomId: 'r1', room: '大厅', dids: ['ac1'] }] }), 'utf8')
    const store = new DemoDeviceStore(join(dir, 'devices.json'), { devicesFile: devFile, roomsFile: roomFile })
    store.load()
    const calls = []
    const fake = {
      async action(did, siid, aiid, args) {
        calls.push({ type: 'action', did, siid, aiid, args })
        return { code: 0 }
      },
      async setProps(did, triples) {
        calls.push({ type: 'setProps', did, triples })
        return triples.map(() => ({ code: 0 }))
      },
    }
    const service = new AcService({
      store,
      getToken: async () => ({ xiaomiio: ['sec', 'svc'] }),
      createMiio: () => fake,
    })
    const ac = () => store.getDevice('ac1')
    assert.equal(ac().state.mode, 'auto')
    assert.equal(ac().state.fanLevel, 1)

    assert.equal((await service.act(ac(), 'power_on')).ok, true)
    assert.deepEqual(calls.at(-1), { type: 'action', did: 'ac1', siid: 2, aiid: 6, args: [] })
    assert.equal(ac().state.power, true)

    assert.equal((await service.act(ac(), 'power_off')).ok, true)
    assert.equal(calls.at(-1).aiid, 5)
    assert.equal(ac().state.power, false)

    assert.equal((await service.act(ac(), 'temperature_up')).ok, true)
    assert.deepEqual(calls.at(-1).triples, [[2, 2, 27]])
    assert.equal(ac().state.temperature, 27)

    assert.equal((await service.act(ac(), 'set_temperature', { temperature: 29 })).ok, true)
    assert.deepEqual(calls.at(-1).triples, [[2, 2, 29]])
    assert.equal(ac().state.temperature, 29)

    assert.equal((await service.act(ac(), 'temperature_down')).ok, true)
    assert.deepEqual(calls.at(-1).triples, [[2, 2, 28]])
    assert.equal(ac().state.temperature, 28)

    assert.equal((await service.act(ac(), 'fan_speed_down')).ok, true)
    assert.equal(calls.at(-1).type, 'action')
    assert.equal(calls.at(-1).aiid, 1)
    assert.equal(ac().state.fanLevel, 1)
    assert.equal((await service.act(ac(), 'fan_speed_up')).ok, true)
    assert.equal(calls.at(-1).aiid, 2)
    assert.equal(ac().state.fanLevel, 2)
    assert.equal((await service.act(ac(), 'fan_speed_down')).ok, true)
    assert.equal(ac().state.fanLevel, 1)
    assert.equal((await service.act(ac(), 'fan_speed_up')).ok, true)
    assert.equal(ac().state.fanLevel, 2)
    // 每次发送开启命令都把显示的风力档位重置为最小 1 档。
    assert.equal((await service.act(ac(), 'power_on')).ok, true)
    assert.equal(calls.at(-1).aiid, 6)
    assert.equal(ac().state.power, true)
    assert.equal(ac().state.fanLevel, 1)

    assert.equal((await service.act(ac(), 'mode_auto')).ok, true)
    assert.deepEqual(calls.at(-1).triples, [[2, 1, 0]])
    assert.equal(ac().state.mode, 'auto')
    assert.equal((await service.act(ac(), 'mode_cool')).ok, true)
    assert.deepEqual(calls.at(-1).triples, [[2, 1, 1]])
    assert.equal(ac().state.mode, 'cool')
    assert.equal((await service.act(ac(), 'mode_heat')).ok, true)
    assert.deepEqual(calls.at(-1).triples, [[2, 1, 3]])
    assert.equal(ac().state.mode, 'heat')

    const before = calls.length
    assert.equal((await service.act(ac(), 'power_toggle')).ok, false)
    assert.equal(calls.length, before)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
