import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import {
  XiaomiTokenManager,
  refreshXiaomiServiceToken,
} from '../lib/xiaomi-token.js'
import { XiaomiInputService } from '../lib/xiaomi-input.js'

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function xiaomiAccountResponse(body) {
  return new Response('&&&START&&&' + JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/**
 * 假的小米账号：serviceLogin 依照 cookie 里的 passToken 判断成功，
 * STS 用 302 的 Set-Cookie 下发新 serviceToken（真实接口可能这样下）。
 */
function makeXiaomiAccountMock({ validPassToken = 'pass-1' } = {}) {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    const href = String(url)
    calls.push({ url: href, cookie: String(options.headers?.Cookie || '') })
    if (href.startsWith('https://account.xiaomi.com/pass/serviceLogin')) {
      const sid = new URL(href).searchParams.get('sid')
      if (!String(options.headers?.Cookie || '').includes(`passToken=${validPassToken}`)) {
        return xiaomiAccountResponse({ code: 70016, desc: 'passToken invalid' })
      }
      return xiaomiAccountResponse({
        code: 0,
        userId: 'u1',
        passToken: validPassToken,
        nonce: 'nonce-' + sid,
        ssecurity: 'ssec-' + sid,
        location: 'https://sts.api.io.mi.com/sts?sign=' + sid,
      })
    }
    if (href.startsWith('https://sts.api.io.mi.com/sts/result')) {
      return new Response('ok', { status: 200 })
    }
    if (href.startsWith('https://sts.api.io.mi.com/sts')) {
      const sign = new URL(href).searchParams.get('sign')
      return new Response('', {
        status: 302,
        headers: {
          location: `https://sts.api.io.mi.com/sts/result?sign=${sign}`,
          'set-cookie': `serviceToken=NEW-${sign}; Path=/; Domain=.mi.com; HttpOnly`,
        },
      })
    }
    throw new Error('unexpected account URL ' + href)
  }
  return { fetchImpl, calls }
}

test('refreshXiaomiServiceToken 用 passToken 换新 serviceToken，并正确处理 302 上的 Set-Cookie', async () => {
  const { fetchImpl, calls } = makeXiaomiAccountMock()
  const token = {
    userId: 'u1',
    passToken: 'pass-1',
    deviceId: 'DEV-1',
    username: '小米账号u1',
    micoapi: ['old-ssec', 'OLD-MI'],
    xiaomiio: ['old-io-ssec', 'OLD-IO'],
  }
  const next = await refreshXiaomiServiceToken(token, 'micoapi', { fetchImpl })
  assert.equal(next.micoapi[0], 'ssec-micoapi')
  assert.equal(next.micoapi[1], 'NEW-micoapi')
  assert.equal(next.xiaomiio[1], 'OLD-IO', '别的服务令牌不动')
  assert.equal(next.passToken, 'pass-1')
  assert.equal(next.userId, 'u1')
  assert.equal(next.deviceId, 'DEV-1')
  assert.equal(next.username, '小米账号u1')
  assert.equal(token.micoapi[1], 'OLD-MI', '不改入参')
  assert.equal(calls.length, 3, 'serviceLogin → STS(302) → STS result')
  assert.match(calls[0].url, /sid=micoapi/)
  assert.match(calls[0].cookie, /deviceId=DEV-1/)
  assert.match(calls[0].cookie, /passToken=pass-1/)
  const clientSign = new URL(calls[1].url).searchParams.get('clientSign')
  const expected = createHash('sha1').update('nonce=nonce-micoapi&ssec-micoapi').digest('base64')
  assert.equal(clientSign, expected)
})

test('passToken 失效 / 缺失时明确要求重新扫码登录，且不发多余请求', async () => {
  const { fetchImpl, calls } = makeXiaomiAccountMock({ validPassToken: 'other' })
  const token = { userId: 'u1', passToken: 'pass-1', deviceId: 'DEV-1', micoapi: ['s', 'OLD'] }
  await assert.rejects(
    () => refreshXiaomiServiceToken(token, 'micoapi', { fetchImpl }),
    (error) => error.code === 'XIAOMI_RELOGIN_REQUIRED' && error.message.includes('扫码登录'),
  )
  assert.equal(calls.length, 1)

  let called = false
  await assert.rejects(
    () => refreshXiaomiServiceToken({ userId: 'u1', micoapi: ['s', 'OLD'] }, 'micoapi', {
      fetchImpl: async () => { called = true; return jsonResponse({}) },
    }),
    (error) => error.code === 'XIAOMI_RELOGIN_REQUIRED',
  )
  assert.equal(called, false, '没有 passToken 时不该发网络请求')
})

test('XiaomiTokenManager 并发续期只跑一次，只换 micoapi 并保存', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-token-test-'))
  try {
    const { fetchImpl, calls } = makeXiaomiAccountMock()
    let stored = {
      userId: 'u1',
      passToken: 'pass-1',
      deviceId: 'DEV-1',
      micoapi: ['old', 'OLD-MI'],
      xiaomiio: ['old', 'OLD-IO'],
    }
    let writes = 0
    const statusFile = join(dir, 'token-refresh.json')
    const manager = new XiaomiTokenManager({
      readToken: async () => structuredClone(stored),
      writeToken: async (next) => { writes += 1; stored = structuredClone(next) },
      fetchImpl,
      statusFile,
      logger: { info() {}, warn() {} },
    })
    const [a, b] = await Promise.all([
      manager.renew('micoapi', 'OLD-MI'),
      manager.renew('micoapi', 'OLD-MI'),
    ])
    assert.equal(a.micoapi[1], 'NEW-micoapi')
    assert.equal(b.micoapi[1], 'NEW-micoapi')
    assert.equal(stored.micoapi[1], 'NEW-micoapi')
    assert.equal(stored.xiaomiio[1], 'OLD-IO', '不碰设备控制用的 xiaomiio 令牌')
    assert.equal(writes, 1, '只保存一次')
    assert.equal(manager.snapshot().attempts, 1)
    assert.equal(manager.snapshot().successes, 1)
    assert.deepEqual(manager.snapshot().lastRefreshed, ['micoapi'])
    const status = JSON.parse(await readFile(statusFile, 'utf8'))
    assert.equal(status.successes, 1)
    assert.equal(JSON.stringify(status).includes('NEW-'), false, '状态文件不含令牌')
    assert.equal(calls.filter((c) => c.url.includes('serviceLogin')).length, 1)

    // 别的调用刚续过：拿着旧令牌再来，不再打小米账号接口
    const again = await manager.renew('micoapi', 'OLD-MI')
    assert.equal(again.micoapi[1], 'NEW-micoapi')
    assert.equal(calls.filter((c) => c.url.includes('serviceLogin')).length, 1)
    assert.equal(manager.snapshot().attempts, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** 账密之外的一套假云：MiNA 只接受 NEW-micoapi，其余 401。 */
function makeCloudFetch() {
  const account = makeXiaomiAccountMock()
  const hits = { mina: 0, conversation: 0, account: account.calls }
  const devices = [{ deviceID: 'dev-1', name: '小爱音箱Pro', hardware: 'LX06', miotDID: 'sp1' }]
  const fetchImpl = async (url, options = {}) => {
    const href = String(url)
    if (href.startsWith('https://account.xiaomi.com') || href.startsWith('https://sts.api.io.mi.com')) {
      return account.fetchImpl(url, options)
    }
    const cookie = String(options.headers?.Cookie || '')
    if (href.startsWith('https://api2.mina.mi.com/admin/v2/device_list')) {
      hits.mina += 1
      if (!cookie.includes('serviceToken=NEW-micoapi')) return new Response('unauthorized', { status: 401 })
      return jsonResponse({ code: 0, data: devices })
    }
    if (href.startsWith('https://userprofile.mina.mi.com/device_profile/v2/conversation')) {
      hits.conversation += 1
      if (!cookie.includes('serviceToken=NEW-micoapi')) return new Response('unauthorized', { status: 401 })
      return jsonResponse({ code: 0, data: JSON.stringify({ records: [{ query: '旧记录', time: 1000, requestId: 'r0' }] }) })
    }
    throw new Error('unexpected cloud URL ' + href)
  }
  return { fetchImpl, hits }
}

test('输入轮询遇到 401 自动续期并立即重试成功；下一轮不再续期', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-input-renew-test-'))
  try {
    const { fetchImpl, hits } = makeCloudFetch()
    let stored = {
      userId: 'u1',
      passToken: 'pass-1',
      deviceId: 'DEV-1',
      micoapi: ['old-ssec', 'OLD-MI'],
      xiaomiio: ['io-ssec', 'OLD-IO'],
    }
    const manager = new XiaomiTokenManager({
      readToken: async () => structuredClone(stored),
      writeToken: async (next) => { stored = structuredClone(next) },
      fetchImpl,
      logger: { info() {}, warn() {} },
    })
    const events = []
    const svc = new XiaomiInputService({
      tokenPath: join(dir, 'mi.token'),
      tokenLoader: async () => structuredClone(stored),
      renewToken: (sid, old) => manager.renew(sid, old),
      fetchImpl,
      pollIntervalMs: 60000,
      onEvent: async (event) => { events.push(event) },
    })
    svc._stopped = false
    await svc.pollOnce()
    let snap = svc.snapshot()
    assert.equal(snap.phase, 'live')
    assert.equal(snap.error, null)
    assert.equal(snap.loginRequired, false)
    assert.equal(snap.renewals, 1)
    assert.equal(typeof snap.lastRenewAt, 'number')
    assert.equal(stored.micoapi[1], 'NEW-micoapi')
    assert.equal(stored.xiaomiio[1], 'OLD-IO')
    assert.equal(events.length, 0, '恢复后的首轮只设游标，不把旧记录当新输入')
    assert.equal(hits.mina, 2, '第一次 401 + 续期后成功 1 次')
    assert.equal(hits.account.length, 3, '续期 micoapi 共 3 个请求')
    assert.equal(JSON.stringify(snap).includes('NEW-micoapi'), false, '快照不泄露令牌')

    await svc.pollOnce()
    snap = svc.snapshot()
    assert.equal(snap.phase, 'live')
    assert.equal(snap.renewals, 1)
    assert.equal(hits.account.length, 3, '令牌有效时不再打账号接口')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('自动续期也失败时进入 loginRequired，并提示重新扫码登录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-input-renew-fail-test-'))
  try {
    const account = makeXiaomiAccountMock({ validPassToken: 'other' })
    const fetchImpl = async (url, options = {}) => {
      if (String(url).startsWith('https://account.xiaomi.com')) return account.fetchImpl(url, options)
      return new Response('unauthorized', { status: 401 })
    }
    let stored = { userId: 'u1', passToken: 'pass-1', deviceId: 'DEV-1', micoapi: ['s', 'OLD'], xiaomiio: ['s', 'OLD-IO'] }
    const manager = new XiaomiTokenManager({
      readToken: async () => structuredClone(stored),
      writeToken: async (next) => { stored = next },
      fetchImpl,
      logger: { info() {}, warn() {} },
    })
    const svc = new XiaomiInputService({
      tokenPath: join(dir, 'mi.token'),
      tokenLoader: async () => structuredClone(stored),
      renewToken: (sid, old) => manager.renew(sid, old),
      fetchImpl,
      pollIntervalMs: 60000,
    })
    svc._stopped = false
    await svc.pollOnce()
    const snap = svc.snapshot()
    assert.equal(snap.phase, 'error')
    assert.equal(snap.loginRequired, true)
    assert.match(snap.error, /扫码登录/)
    assert.equal(snap.renewals, 0)
    assert.equal(stored.micoapi[1], 'OLD', '失败时不覆盖旧令牌')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('非鉴权的 500 不触发续期，仍按普通小米云错误显示', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-input-500-test-'))
  try {
    let renewCalls = 0
    const svc = new XiaomiInputService({
      tokenPath: join(dir, 'mi.token'),
      tokenLoader: async () => ({ userId: 'u1', micoapi: ['s', 'TOKEN'] }),
      renewToken: async () => { renewCalls += 1; return null },
      fetchImpl: async () => new Response('boom', { status: 500 }),
      pollIntervalMs: 60000,
    })
    svc._stopped = false
    await svc.pollOnce()
    const snap = svc.snapshot()
    assert.equal(snap.phase, 'error')
    assert.equal(snap.loginRequired, false)
    assert.match(snap.error, /小米云请求失败：MiNA 设备列表 HTTP 500/)
    assert.equal(renewCalls, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('STS 瞬时 401 不判成登录失效；下一轮自动续期成功后恢复', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-input-sts-retry-test-'))
  try {
    const account = makeXiaomiAccountMock()
    let stsFailuresLeft = 1
    const fetchImpl = async (url, options = {}) => {
      const href = String(url)
      if (href.startsWith('https://sts.api.io.mi.com/sts?') && new URL(href).searchParams.get('sign')) {
        if (stsFailuresLeft > 0) {
          stsFailuresLeft -= 1
          return new Response('', { status: 401 })
        }
      }
      if (href.startsWith('https://account.xiaomi.com') || href.startsWith('https://sts.api.io.mi.com')) {
        return account.fetchImpl(url, options)
      }
      const cookie = String(options.headers?.Cookie || '')
      if (href.startsWith('https://api2.mina.mi.com/admin/v2/device_list')) {
        if (!cookie.includes('serviceToken=NEW-micoapi')) return new Response('unauthorized', { status: 401 })
        return jsonResponse({ code: 0, data: [{ deviceID: 'dev-1', name: '小爱音箱Pro', hardware: 'LX06', miotDID: 'sp1' }] })
      }
      if (href.startsWith('https://userprofile.mina.mi.com/device_profile/v2/conversation')) {
        return jsonResponse({ code: 0, data: JSON.stringify({ records: [] }) })
      }
      throw new Error('unexpected URL ' + href)
    }
    let stored = {
      userId: 'u1',
      passToken: 'pass-1',
      deviceId: 'DEV-1',
      micoapi: ['old-ssec', 'OLD-MI'],
      xiaomiio: ['io-ssec', 'OLD-IO'],
    }
    const manager = new XiaomiTokenManager({
      readToken: async () => structuredClone(stored),
      writeToken: async (next) => { stored = structuredClone(next) },
      fetchImpl,
      logger: { info() {}, warn() {} },
    })
    const svc = new XiaomiInputService({
      tokenPath: join(dir, 'mi.token'),
      tokenLoader: async () => structuredClone(stored),
      renewToken: (sid, old) => manager.renew(sid, old),
      fetchImpl,
      pollIntervalMs: 60000,
    })
    svc._stopped = false
    await svc.pollOnce()
    let snap = svc.snapshot()
    assert.equal(snap.phase, 'error')
    assert.equal(snap.loginRequired, false, '瞬时 401 不弹重新登录')
    assert.match(snap.error, /小米服务令牌续期 HTTP 401/)
    assert.equal(stored.micoapi[1], 'OLD-MI', '失败不覆盖旧令牌')
    assert.equal(snap.renewals, 0)

    await svc.pollOnce()
    snap = svc.snapshot()
    assert.equal(snap.phase, 'live')
    assert.equal(snap.error, null)
    assert.equal(snap.loginRequired, false)
    assert.equal(snap.renewals, 1)
    assert.equal(stored.micoapi[1], 'NEW-micoapi')
    assert.equal(manager.snapshot().attempts, 2)
    assert.equal(manager.snapshot().successes, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('续期期间重新登录换了 token，旧续期结果不会覆盖新登录', async () => {
  const account = makeXiaomiAccountMock()
  let stored = {
    userId: 'u1',
    passToken: 'pass-1',
    deviceId: 'DEV-1',
    micoapi: ['old', 'OLD-MI'],
    xiaomiio: ['old', 'OLD-IO'],
  }
  let releaseGate
  let reachedGate
  const gate = new Promise((resolve) => { releaseGate = resolve })
  const reached = new Promise((resolve) => { reachedGate = resolve })
  let gated = false
  const fetchImpl = async (url, options = {}) => {
    const href = String(url)
    if (href.includes('sts.api.io.mi.com/sts?') && !href.includes('/result') && !gated) {
      gated = true
      reachedGate()
      await gate
    }
    return account.fetchImpl(url, options)
  }
  let writes = 0
  const manager = new XiaomiTokenManager({
    readToken: async () => structuredClone(stored),
    writeToken: async (next) => { writes += 1; stored = structuredClone(next) },
    fetchImpl,
    logger: { info() {}, warn() {} },
  })
  const pending = manager.renew('micoapi', 'OLD-MI')
  await reached
  stored = { ...stored, micoapi: ['login-ssec', 'LOGIN-MICOAPI'] }
  releaseGate()
  const result = await pending
  assert.equal(result.micoapi[1], 'LOGIN-MICOAPI')
  assert.equal(stored.micoapi[1], 'LOGIN-MICOAPI')
  assert.equal(writes, 0, '不能用旧登录态续出来的结果覆盖新登录')
})
