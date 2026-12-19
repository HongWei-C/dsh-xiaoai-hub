import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import {
  XiaomiInputService,
  normalizeRecord,
  serviceTokenOf,
  isXiaoaiSpeaker,
} from '../lib/xiaomi-input.js'

function jsonResponse(body) {
  return { ok: true, status: 200, json: async () => body }
}

test('normalizeRecord 从云端 record 取 query/time 并规范成 InputEvent', () => {
  const speaker = { deviceId: 'd1', name: '小爱音箱 Pro', hardware: 'LX06' }
  const event = normalizeRecord({ query: ' 帮我看看今天安排 ', time: 1700000000123, requestId: 'r1' }, speaker)
  assert.equal(event.text, '帮我看看今天安排')
  assert.equal(event.timestampMs, 1700000000123)
  assert.equal(event.id, 'd1:r1')
  assert.deepEqual(event.speaker, { name: '小爱音箱 Pro', hardware: 'LX06' })
  assert.equal(typeof event.speakerKey, 'string')
  assert.equal(event.speakerKey.length, 16)
  const second = normalizeRecord({ query: '第二句', time: 1700000000456, requestId: 'r2' }, speaker)
  assert.equal(second.speakerKey, event.speakerKey, '同一台音箱的 sessionKey 稳定')
  const other = normalizeRecord({ query: '另一台', time: 1700000000789, requestId: 'r3' }, { ...speaker, deviceId: 'd2' })
  assert.notEqual(other.speakerKey, event.speakerKey, '不同音箱不共用 sessionKey')
  assert.equal(normalizeRecord({ query: '', time: 1 }, speaker), null)
})

test('serviceTokenOf 只接受含 micoapi serviceToken 的 token', () => {
  const good = { userId: 42, micoapi: ['ssecurity', 'service-token'], passToken: 'secret' }
  assert.deepEqual(serviceTokenOf(good), { userId: '42', serviceToken: 'service-token' })
  assert.equal(serviceTokenOf({ userId: 42 }), null)
  assert.equal(serviceTokenOf(null), null)
})

test('过滤小爱音箱型号时包含 LX01 / L05C / LX06', () => {
  for (const hw of ['LX01', 'L05C', 'LX06']) assert.equal(isXiaoaiSpeaker({ deviceID: 'x', hardware: hw }), true)
  assert.equal(isXiaoaiSpeaker({ deviceID: 'x', hardware: 'OTHER' }), false)
})

test('首次轮询只设游标；新记录才会作为输入事件回调，且不重复', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-input-test-'))
  try {
    const tokenPath = join(dir, 'mi.token')
    const token = { userId: 'u1', micoapi: ['sec', 'SERVICE_SECRET'], deviceId: 'tok-device' }
    await writeFile(tokenPath, JSON.stringify(token), 'utf8')
    const devices = [
      { deviceID: 'dev-mini', name: '卧室小爱', alias: '小爱音箱mini', hardware: 'LX01', romVersion: '1.0' },
      { deviceID: 'dev-play', name: '书房小爱', hardware: 'L05C' },
      { deviceID: 'dev-pro', name: '客厅小爱', hardware: 'LX06', miotDID: '123' },
      { deviceID: 'not-speaker', name: '加湿器', hardware: 'OTHER' },
    ]
    const records = {
      LX01: [{ query: '旧问题', time: 1000 }],
      L05C: [{ query: '旧问题2', time: 1100 }],
      LX06: [{ query: '之前问的', time: 1200 }],
    }
    const seenUrls = []
    const fetchImpl = async (url, options) => {
      seenUrls.push(String(url))
      assert.ok(options.headers.Cookie.includes('SERVICE_SECRET') || options.headers.Cookie.includes('serviceToken='))
      if (String(url).includes('api2.mina.mi.com')) return jsonResponse({ code: 0, data: devices })
      if (String(url).includes('userprofile.mina.mi.com')) {
        const hw = new URL(url).searchParams.get('hardware')
        return jsonResponse({ code: 0, data: JSON.stringify({ records: records[hw] || [] }) })
      }
      throw new Error('unexpected URL ' + url)
    }
    const events = []
    const svc = new XiaomiInputService({
      tokenPath,
      fetchImpl,
      pollIntervalMs: 60000,
      onEvent: async (e) => { events.push(e) },
    })
    svc._stopped = false // 测试里手动轮询，不走 start 的定时循环

    await svc.pollOnce()
    assert.equal(events.length, 0, '启动前历史不触发')
    assert.equal(svc.snapshot().phase, 'live')
    assert.deepEqual(svc.snapshot().speakers.map((s) => s.hardware).sort(), ['L05C', 'LX01', 'LX06'])
    assert.equal(JSON.stringify(svc.snapshot()).includes('SERVICE_SECRET'), false, '快照不泄露 token')
    assert.equal(JSON.stringify(svc.snapshot()).includes('dev-pro'), false, '快照不泄露 deviceID')

    records.LX06.push({ query: '小爱同学，帮我查一下明天的天气', time: 2000, requestId: 'req-2' })
    await svc.pollOnce()
    assert.equal(events.length, 1)
    assert.equal(events[0].text, '小爱同学，帮我查一下明天的天气')
    assert.equal(events[0].speaker.name, '客厅小爱')
    assert.equal(svc.snapshot().recent[0].text, '小爱同学，帮我查一下明天的天气')

    await svc.pollOnce()
    assert.equal(events.length, 1, '同一条不重复回调')

    // 同一台音箱同轮拿到多条（接口返回新的在前）时，按时间升序进入回调
    records.LX06.push({ query: '更晚的新问题', time: 2500, requestId: 'req-4' })
    records.LX06.push({ query: '稍早的新问题', time: 2400, requestId: 'req-3' })
    await svc.pollOnce()
    assert.deepEqual(events.slice(1).map((e) => e.text), ['稍早的新问题', '更晚的新问题'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('没有 token 时进入未配置状态并给出 loginRequired', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-no-token-'))
  try {
    const svc = new XiaomiInputService({ tokenPath: join(dir, 'mi.token'), pollIntervalMs: 60000 })
    svc._stopped = false
    await svc.pollOnce()
    const snap = svc.snapshot()
    assert.equal(snap.phase, 'unconfigured')
    assert.equal(snap.loginRequired, true)
    assert.equal(snap.error, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
