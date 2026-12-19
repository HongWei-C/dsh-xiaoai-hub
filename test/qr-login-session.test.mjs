import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import { XiaomiQrLoginSession } from '../lib/qr-login-session.js'
import { createFakeChildProcess } from './fake-child-process.js'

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

test('扫码登录会话：二维码事件 → 等待 → 授权/同步 → 保存成功，完成清掉二维码', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-qr-login-test-'))
  try {
    let saved = 0
    const spawnCalls = []
    const scriptPath = join(dir, 'fake_qr_login.py')
    const tokenPath = join(dir, 'mi.token')
    const spawnProcess = (command, args, options) => {
      spawnCalls.push({ command, args, options })
      const child = createFakeChildProcess()
      queueMicrotask(() => {
        child.emitMessage({ type: 'qr', dataUrl: 'data:image/png;base64,iVBORw0KGgo=', expiresAt: 123456789 })
        setTimeout(() => {
          child.emitMessage({ type: 'progress', stage: 'exchanging' })
          child.emitMessage({ type: 'progress', stage: 'syncing' })
          child.emitMessage({ type: 'done', speakers: 2, devices: 10, rooms: 3 })
        }, 150)
      })
      return child
    }
    const session = new XiaomiQrLoginSession({
      tokenPath,
      scriptPath,
      pythonPath: 'fake-python',
      spawnProcess,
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
      assert.equal(spawnCalls.length, 1)
      assert.equal(spawnCalls[0].command, 'fake-python')
      assert.deepEqual(spawnCalls[0].args, ['-u', scriptPath, '--token', tokenPath])
    } finally {
      session.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('扫码登录会话：取消立即回到 idle 并清掉二维码；二维码过期进入可重试 error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-qr-login-cancel-'))
  try {
    const slowChildren = []
    const spawnSlow = () => {
      const child = createFakeChildProcess()
      slowChildren.push(child)
      queueMicrotask(() => {
        child.emitMessage({ type: 'qr', dataUrl: 'data:image/png;base64,AAAA', expiresAt: 1 })
      })
      return child
    }
    const spawnExpired = () => {
      const child = createFakeChildProcess()
      queueMicrotask(() => {
        child.emitMessage({ type: 'qr', dataUrl: 'data:image/png;base64,AAAA', expiresAt: 1 })
        setTimeout(() => {
          child.emitMessage({ type: 'error', code: 'qr_expired', message: '二维码已过期，请重新生成。' })
        }, 20)
      })
      return child
    }
    const base = { tokenPath: join(dir, 'mi.token'), pythonPath: 'fake-python', timeoutMs: 20000 }
    const session = new XiaomiQrLoginSession({ ...base, scriptPath: join(dir, 'slow_qr.py'), spawnProcess: spawnSlow })
    try {
      session.start()
      await waitFor(() => session.snapshot().phase === 'waiting')
      assert.ok(session.snapshot().qrDataUrl)
      const cancelled = session.cancel()
      assert.equal(cancelled.phase, 'idle')
      assert.equal(cancelled.qrDataUrl, null)
      assert.equal(session.isActive(), false)
      assert.equal(slowChildren.length, 1)
      assert.equal(slowChildren[0].killed, true, '取消会结束登录子进程')
    } finally {
      session.dispose()
    }

    const exp = new XiaomiQrLoginSession({ ...base, scriptPath: join(dir, 'expired_qr.py'), spawnProcess: spawnExpired })
    try {
      exp.start()
      await waitFor(() => exp.snapshot().phase === 'error')
      assert.equal(exp.snapshot().message, '二维码已过期，请重新生成。')
      assert.equal(exp.snapshot().qrDataUrl, null)
      assert.equal(exp.isActive(), false)
    } finally {
      exp.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
