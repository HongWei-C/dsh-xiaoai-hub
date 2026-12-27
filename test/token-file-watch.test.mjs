import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile, utimes, access } from 'node:fs/promises'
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

test('插件运行中会接管终端登录留下的 mi.token，接管后可按账号保存卡片布局', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-token-watch-test-'))
  const oldHome = process.env.XIAOAI_HOME
  const oldFetch = globalThis.fetch
  process.env.XIAOAI_HOME = dir
  globalThis.fetch = async () => { throw new Error('unexpected network in token watch test') }
  const cleanups = []
  try {
    await writeFile(join(dir, 'xiaomi-devices.json'), JSON.stringify({
      devices: [{ did: 'dev1', name: '小爱音箱Pro', model: 'xiaomi.wifispeaker.lx06', isOnline: true }],
    }), 'utf8')

    let record = null
    const credentials = {
      async readRecord() { return record },
      async modifyRecord(key, mutate) { record = await mutate(record); return record },
      async deleteRecord() { record = null },
    }
    let route = null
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
        if (name === 'credentials') return credentials
        return undefined
      },
    }
    apply(ctx, { pollIntervalMs: 60000 })
    assert.ok(route)

    // 模拟：插件已经在运行，然后主人用终端备用脚本登录，只留下 work/mi.token。
    const tokenFile = join(dir, 'mi.token')
    await writeFile(tokenFile, JSON.stringify({
      userId: 'watch-user',
      username: 'watch-user-name',
      deviceId: 'watch-device',
      passToken: 'watch-pass',
      micoapi: ['watch-ssec', 'NEW-MICOAPI'],
      xiaomiio: ['watch-io-ssec', 'NEW-XIAOMIIO'],
    }), 'utf8')
    const old = new Date(Date.now() - 5000)
    await utimes(tokenFile, old, old)

    let waited = 0
    while (!record && waited < 5000) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      waited += 100
    }
    assert.ok(record, '运行中的插件应在 watcher 的下一轮接管 mi.token')
    assert.equal(record.kind, 'grant')
    assert.equal(record.payload.userId, 'watch-user')
    assert.equal(record.payload.username, 'watch-user-name')
    assert.equal(record.payload.micoapi[1], 'NEW-MICOAPI')
    await assert.rejects(() => access(tokenFile), '接管后删掉明文 token 文件')

    // 接管之前这是「尚未登录小米账号」的来源；接管后同一个 /layout 能正常按账号保存。
    const resState = makeRes()
    route.handler(makeReq({ url: '/api/xiaoai-home/state', headers: { host: '127.0.0.1:8156' } }), resState)
    await resState.done
    const state = JSON.parse(resState.body)
    assert.equal(state.account.id, 'watch-user')
    assert.equal(state.account.username, 'watch-user-name')

    const resLayout = makeRes()
    route.handler(makeReq({
      method: 'POST',
      url: '/api/xiaoai-home/layout',
      headers: { host: '127.0.0.1:8156', origin: 'http://127.0.0.1:8156' },
      body: { order: ['dev1'] },
    }), resLayout)
    await resLayout.done
    assert.equal(resLayout.status, 200)
    assert.equal(JSON.parse(resLayout.body).ok, true)
    const saved = JSON.parse(await readFile(join(dir, 'device-layouts.json'), 'utf8'))
    assert.deepEqual(saved.accounts['watch-user'].order, ['dev1'])
  } finally {
    for (const dispose of cleanups) await dispose()
    globalThis.fetch = oldFetch
    if (oldHome === undefined) delete process.env.XIAOAI_HOME
    else process.env.XIAOAI_HOME = oldHome
    await rm(dir, { recursive: true, force: true })
  }
})
