import test from 'node:test'
import assert from 'node:assert/strict'
import { MiioClient, MIIO_AUTH_EXPIRED_MESSAGE } from '../lib/miio-client.js'

const TOKEN = { userId: 'u1', deviceId: 'D1', xiaomiio: ['c2VjcmV0', 'service-token'] }

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('MiioClient：成功读取通知 onAuthOk，不通知 onAuthError', async () => {
  const events = []
  const client = new MiioClient({
    token: TOKEN,
    fetchImpl: async (url, init) => {
      assert.match(String(url), /\/v2\/miotspec\/prop\/get$/)
      assert.equal(init.method, 'POST')
      return jsonResponse(200, { code: 0, result: [{ siid: 2, piid: 1, code: 0, value: 42 }] })
    },
    onAuthOk: () => events.push('ok'),
    onAuthError: () => events.push('error'),
  })
  const result = await client.getProps('d1', [[2, 1]])
  assert.deepEqual(result, [{ siid: 2, piid: 1, code: 0, value: 42 }])
  assert.deepEqual(events, ['ok'])
})

test('MiioClient：HTTP 401/403 转成需要重新扫码登录的授权错误', async () => {
  for (const status of [401, 403]) {
    const events = []
    const client = new MiioClient({
      token: TOKEN,
      fetchImpl: async () => new Response('unauthorized', { status }),
      onAuthError: () => events.push('error'),
      onAuthOk: () => events.push('ok'),
    })
    await assert.rejects(
      client.deviceList(),
      (error) => error.code === 'XIAOMI_RELOGIN_REQUIRED'
        && error.message === MIIO_AUTH_EXPIRED_MESSAGE
        && error.message.includes('重新扫码登录'),
    )
    assert.deepEqual(events, ['error'], 'HTTP ' + status + ' 应标出授权过期')
  }
})

test('MiioClient：HTTP 200 但业务 code=401 也转成需要重新扫码登录', async () => {
  const events = []
  const client = new MiioClient({
    token: TOKEN,
    fetchImpl: async () => jsonResponse(200, { code: 401, message: 'auth failed' }),
    onAuthError: () => events.push('error'),
  })
  await assert.rejects(
    client.action('d1', 2, 6, []),
    (error) => error.code === 'XIAOMI_RELOGIN_REQUIRED' && error.message === MIIO_AUTH_EXPIRED_MESSAGE,
  )
  assert.deepEqual(events, ['error'])
})

test('MiioClient：普通 500 / 业务错误不算授权过期，也不标 reauth', async () => {
  const events = []
  const httpFail = new MiioClient({
    token: TOKEN,
    fetchImpl: async () => new Response('oops', { status: 500 }),
    onAuthError: () => events.push('error'),
  })
  await assert.rejects(httpFail.deviceList(), (error) => error.code === undefined && /MiIO HTTP 500/.test(error.message))

  const bizFail = new MiioClient({
    token: TOKEN,
    fetchImpl: async () => jsonResponse(200, { code: -704030013, message: 'write-only' }),
    onAuthError: () => events.push('error'),
  })
  await assert.rejects(bizFail.deviceList(), (error) => error.code === undefined && /code=-704030013/.test(error.message))
  assert.deepEqual(events, [])
})

test('MiioClient：授权回调抛错不会盖住授权过期这个原因', async () => {
  const client = new MiioClient({
    token: TOKEN,
    fetchImpl: async () => new Response('unauthorized', { status: 401 }),
    onAuthError: () => { throw new Error('callback boom') },
  })
  await assert.rejects(
    client.deviceList(),
    (error) => error.code === 'XIAOMI_RELOGIN_REQUIRED' && error.message === MIIO_AUTH_EXPIRED_MESSAGE,
  )
})
