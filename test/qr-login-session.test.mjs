import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import { XiaomiQrLoginSession } from '../lib/qr-login-session.js'
import { resolvePythonExecutable } from '../lib/python-runtime.js'

const python = resolvePythonExecutable()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(fn, timeout = 8000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    const value = fn()
    if (value) return value
    await sleep(25)
  }
  throw new Error('timed out waiting for condition')
}

test('扫码登录会话：二维码事件 → 等待 → 授权/同步 → 保存成功，完成清掉二维码', { skip: !python }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-qr-login-test-'))
  const fake = join(dir, 'fake_qr_login.py')
  await writeFile(fake, [
    'import time, json, sys',
    'def emit(o): print(json.dumps(o), flush=True)',
    'emit({"type":"qr","dataUrl":"data:image/png;base64,iVBORw0KGgo=","expiresAt":123456789})',
    'time.sleep(0.15)',
    'emit({"type":"progress","stage":"exchanging"})',
    'emit({"type":"progress","stage":"syncing"})',
    'emit({"type":"done","speakers":2,"devices":10,"rooms":3})',
  ].join('\n'), 'utf8')
  let saved = 0
  const session = new XiaomiQrLoginSession({
    tokenPath: join(dir, 'mi.token'),
    scriptPath: fake,
    onTokenReady: async () => { saved += 1 },
    timeoutMs: 20000,
  })
  try {
    const started = session.start()
    assert.equal(started.phase, 'starting')
    assert.equal(session.isActive(), true)
    await waitFor(() => session.snapshot().phase === 'waiting')
    assert.equal(session.snapshot().qrDataUrl, 'data:image/png;base64,iVBORw0KGgo=')
    assert.equal(session.snapshot().expiresAt, 123456789)
    await waitFor(() => session.snapshot().phase === 'done')
    assert.equal(saved, 1)
    assert.deepEqual(session.snapshot().summary, { speakers: 2, devices: 10, rooms: 3 })
    assert.equal(session.snapshot().qrDataUrl, null)
    assert.equal(session.isActive(), false)
  } finally {
    session.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('扫码登录会话：取消立即回到 idle 并清掉二维码；二维码过期进入可重试 error', { skip: !python }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-qr-login-cancel-'))
  const slow = join(dir, 'slow_qr.py')
  const expired = join(dir, 'expired_qr.py')
  await writeFile(slow, [
    'import time, json',
    'print(json.dumps({"type":"qr","dataUrl":"data:image/png;base64,AAAA","expiresAt":1}), flush=True)',
    'time.sleep(30)',
  ].join('\n'), 'utf8')
  await writeFile(expired, [
    'import json',
    'print(json.dumps({"type":"qr","dataUrl":"data:image/png;base64,AAAA","expiresAt":1}), flush=True)',
    'print(json.dumps({"type":"error","code":"qr_expired","message":"二维码已过期，请重新生成。"}), flush=True)',
  ].join('\n'), 'utf8')
  const base = { tokenPath: join(dir, 'mi.token'), pythonPath: python, timeoutMs: 20000 }
  try {
    const session = new XiaomiQrLoginSession({ ...base, scriptPath: slow })
    session.start()
    await waitFor(() => session.snapshot().phase === 'waiting')
    assert.ok(session.snapshot().qrDataUrl)
    const cancelled = session.cancel()
    assert.equal(cancelled.phase, 'idle')
    assert.equal(cancelled.qrDataUrl, null)
    assert.equal(session.isActive(), false)

    const exp = new XiaomiQrLoginSession({ ...base, scriptPath: expired })
    exp.start()
    await waitFor(() => exp.snapshot().phase === 'error')
    assert.equal(exp.snapshot().message, '二维码已过期，请重新生成。')
    assert.equal(exp.snapshot().qrDataUrl, null)
    assert.equal(exp.isActive(), false)
    exp.dispose()
    await rm(dir, { recursive: true, force: true })
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
})
