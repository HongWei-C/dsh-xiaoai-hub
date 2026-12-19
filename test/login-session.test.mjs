import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import { XiaomiLoginSession } from '../lib/login-session.js'
import { classifyLoginFailure } from '../lib/login-errors.js'
import { createFakeChildProcess } from './fake-child-process.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(fn, timeout = 8000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    const value = fn()
    if (value) return value
    await sleep(30)
  }
  throw new Error('timed out waiting for condition')
}

/** 进程内假登录脚本：模拟旧 fake_login_stdio.py 的 JSON-lines 协议，不需要真 Python。 */
function fakeLoginSpawn() {
  return (command, args, options) => createFakeChildProcess({
    onInput(message, child) {
      if (message.type === 'credentials') {
        if (message.username !== 'demo' || message.password !== 's3cret!') {
          child.emitMessage({ type: 'error', message: '登录失败' })
          return
        }
        child.emitMessage({ type: 'progress', stage: 'authenticating' })
        child.emitMessage({ type: 'otp_required', method: 'Phone' })
        return
      }
      if (message.type === 'otp') {
        if (message.code === '123456') child.emitMessage({ type: 'done', speakers: 2, devices: 10, rooms: 2 })
        else child.emitMessage({ type: 'error', message: '验证码不正确，请重试。' })
      }
    },
  })
}

test('界面登录会话：密码只通过 stdin，OTP 交互、成功回调和状态不带密码', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-login-test-'))
  try {
    let saved = 0
    let savedUsername = ''
    const spawnCalls = []
    const scriptPath = join(dir, 'fake_login_stdio.py')
    const tokenPath = join(dir, 'mi.token')
    const spawnProcess = (command, args, options) => {
      spawnCalls.push({ command, args, options })
      return fakeLoginSpawn()(command, args, options)
    }
    const session = new XiaomiLoginSession({
      tokenPath,
      scriptPath,
      pythonPath: 'fake-python',
      spawnProcess,
      onTokenReady: async (info) => { saved += 1; savedUsername = info && info.username },
      timeoutMs: 20000,
    })
    try {
      const started = session.start('demo', 's3cret!')
      assert.equal(started.phase, 'working')
      assert.equal(JSON.stringify(session.snapshot()).includes('s3cret!'), false)
      assert.equal(JSON.stringify(session.snapshot()).includes('demo"'), false)
      await waitFor(() => session.snapshot().phase === 'otp_required')
      assert.equal(session.snapshot().method, 'Phone')
      assert.equal(JSON.stringify(session.snapshot()).includes('s3cret!'), false)
      session.submitOtp('123456')
      await waitFor(() => session.snapshot().phase === 'done')
      assert.equal(saved, 1)
      assert.equal(savedUsername, 'demo')
      assert.deepEqual(session.snapshot().summary, { speakers: 2, devices: 10, rooms: 2 })
      assert.equal(session.snapshot().message, null)

      // 错误密码走 error 状态，不把密码带进状态
      const again = session.start('demo', 'wrong-pass')
      assert.equal(again.phase, 'working')
      await waitFor(() => session.snapshot().phase === 'error')
      assert.equal(session.snapshot().message, '登录失败')
      assert.equal(JSON.stringify(session.snapshot()).includes('wrong-pass'), false)
      assert.equal(spawnCalls.length, 2)
      assert.equal(spawnCalls[0].command, 'fake-python')
      assert.deepEqual(spawnCalls[0].args, ['-u', scriptPath, '--token', tokenPath])
      assert.equal(spawnCalls[0].options.stdio[0], 'pipe')
    } finally {
      session.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('密码错误 70016「登录验证失败」不误报成验证码错误', async () => {
  const wrong = "Login auth failed: {'code': 70016, 'desc': '登录验证失败'}"
  const authFailed = classifyLoginFailure(wrong, false)
  assert.equal(authFailed.code, 'login_failed')
  assert.match(authFailed.message, /账号或密码不正确/)
  assert.doesNotMatch(authFailed.message, /验证码/)
  assert.equal(classifyLoginFailure(wrong, true).code, 'login_failed', '已进入过 OTP 流程也不能把密码错误说成验证码错误')
  assert.equal(classifyLoginFailure('OTP verification failed, no location', true).code, 'otp_failed')
  assert.equal(classifyLoginFailure('too many requests: rate limited', false).code, 'rate_limited')

  // Host 收到 Python 的原始失败事件后负责归类，状态快照只保留固定提示文字。
  const session = new XiaomiLoginSession({
    tokenPath: 'unused-token-path',
    pythonPath: 'fake-python',
    spawnProcess: () => createFakeChildProcess({
      onInput(message, child) {
        if (message.type === 'credentials') {
          child.emitMessage({
            type: 'error',
            code: 'login_failed_raw',
            message: '登录失败，请重试。',
            rawError: wrong,
            otpRequested: true,
          })
        }
      },
    }),
  })
  try {
    session.start('demo', 'wrong-pass')
    await waitFor(() => session.snapshot().phase === 'error')
    assert.match(session.snapshot().message, /账号或密码不正确/)
    assert.doesNotMatch(session.snapshot().message, /验证码/)
    assert.equal(JSON.stringify(session.snapshot()).includes('70016'), false, '原始失败文本不进入状态')
  } finally {
    session.dispose()
  }
})
