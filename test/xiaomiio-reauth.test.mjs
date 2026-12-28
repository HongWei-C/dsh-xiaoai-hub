import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { apply } from '../index.js'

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

test('Host 插件：xiaomiio 401 置 reauthRequired，下次 Miio 成功自动清掉', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-xiaomiio-reauth-test-'))
  const oldHome = process.env.XIAOAI_HOME
  const originalFetch = globalThis.fetch
  process.env.XIAOAI_HOME = dir
  let route = null
  const cleanups = []
  const token = { userId: 'u1', deviceId: 'D1', xiaomiio: ['io-sec', 'io-svc'] }
  let record = { kind: 'grant', payload: token }
  let miioMode = 'expired'
  const miioCalls = []
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('api.io.mi.com/app')) {
      miioCalls.push({ url: u, method: init && init.method })
      if (miioMode === 'expired') {
        return new Response(JSON.stringify({ code: 401, message: 'auth expired' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({
        code: 0,
        result: { list: [{ did: 'ac1', name: '空调', isOnline: true }] },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ code: -1, message: 'mock' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    await writeFile(join(dir, 'xiaomi-devices.json'), JSON.stringify({ devices: [
      { did: 'ac1', name: '空调', model: 'miir.aircondition.ir02', isOnline: false },
    ] }), 'utf8')
    await writeFile(join(dir, 'xiaomi-rooms.json'), JSON.stringify({ rooms: [
      { roomId: 'r1', room: '大厅', home: '我的家', dids: ['ac1'] },
    ] }), 'utf8')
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
      get(name) {
        if (name !== 'credentials') return null
        return {
          async readRecord() { return record },
          async modifyRecord(_key, updater) { record = await updater(record); return record },
          async deleteRecord() { record = null },
        }
      },
    }
    apply(ctx, { pollIntervalMs: 3600000, sessionSweepIntervalMs: 3600000 })
    assert.ok(route)
    await new Promise((resolve) => setTimeout(resolve, 100))

    const refresh = async () => {
      const req = makeReq({
        method: 'POST',
        url: '/api/xiaoai-home/devices/refresh',
        headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
        body: { id: 'ac1' },
      })
      const res = makeRes()
      route.handler(req, res)
      await res.done
      return { status: res.status, json: JSON.parse(res.body) }
    }

    // 第一次：MiIO 业务 code=401 -> 授权过期错误 + 快照置位
    const expired = await refresh()
    assert.equal(expired.status, 400)
    assert.equal(expired.json.ok, false)
    assert.match(expired.json.error, /全屋设备授权已过期，请在小爱中枢面板重新扫码登录/)
    assert.equal(expired.json.state.xiaomiioAuth.reauthRequired, true)
    assert.equal(typeof expired.json.state.xiaomiioAuth.at, 'number')
    assert.equal(miioCalls.length, 1)
    assert.match(miioCalls[0].url, /\/app\/home\/device_list$/)

    // 第二次：Miio 正常返回 -> 同一次刷新里成功回调清掉 reauthRequired
    miioMode = 'ok'
    const recovered = await refresh()
    assert.equal(recovered.status, 200)
    assert.equal(recovered.json.ok, true)
    assert.equal(recovered.json.state.xiaomiioAuth.reauthRequired, false)
    assert.equal(recovered.json.state.xiaomiioAuth.at, null)
    const ac = recovered.json.state.devices.devices.find((d) => d.id === 'ac1')
    assert.equal(ac.online, true)
    assert.equal(miioCalls.length, 2)
  } finally {
    for (const dispose of cleanups) await dispose()
    globalThis.fetch = originalFetch
    if (oldHome === undefined) delete process.env.XIAOAI_HOME
    else process.env.XIAOAI_HOME = oldHome
    await rm(dir, { recursive: true, force: true })
  }
})
