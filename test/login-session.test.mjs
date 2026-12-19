import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from './temp-dir.js'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { XiaomiLoginSession } from '../lib/login-session.js'
import { resolvePythonExecutable } from '../lib/python-runtime.js'

const python = resolvePythonExecutable()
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

test('界面登录会话：密码只通过 stdin，OTP 交互、成功回调和状态不带密码', { skip: !python }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xiaoai-login-test-'))
  const fake = join(dir, 'fake_login_stdio.py')
  await writeFile(fake, [
    'import sys, json',
    'def emit(o):',
    '    print(json.dumps(o), flush=True)',
    'msg = json.loads(sys.stdin.readline())',
    'if msg.get("username") != "demo" or msg.get("password") != "s3cret!":',
    '    emit({"type":"error","message":"登录失败"}); raise SystemExit(1)',
    'emit({"type":"progress","stage":"authenticating"})',
    'emit({"type":"otp_required","method":"Phone"})',
    'answer = json.loads(sys.stdin.readline())',
    'if answer.get("code") == "123456":',
    '    emit({"type":"done","speakers":2,"devices":10,"rooms":2})',
    'else:',
    '    emit({"type":"error","message":"验证码不正确，请重试。"}); raise SystemExit(1)',
  ].join('\n'), 'utf8')

  let saved = 0
  let savedUsername = ''
  const session = new XiaomiLoginSession({
    tokenPath: join(dir, 'mi.token'),
    scriptPath: fake,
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
  } finally {
    session.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('密码错误 70016「登录验证失败」不误报成验证码错误', { skip: !python }, () => {
  const source = fileURLToPath(new URL('../bin/xiaoai_login_stdio.py', import.meta.url))
  const code = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("login_stdio", sys.argv[1])',
    'm = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(m)',
    'wrong = "Login auth failed: {\'code\': 70016, \'desc\': \'登录验证失败\'}"',
    'out = [m.classify_login_failure(wrong, False), m.classify_login_failure(wrong, True), m.classify_login_failure("OTP verification failed, no location", True)]',
    'print(json.dumps(out, ensure_ascii=False))',
  ].join('\n')
  const output = execFileSync(python, ['-X', 'utf8', '-c', code, source], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
  })
  const [[code1, message1], [code2], [code3]] = JSON.parse(output)
  assert.equal(code1, 'login_failed')
  assert.match(message1, /账号或密码不正确/)
  assert.doesNotMatch(message1, /验证码/)
  assert.equal(code2, 'login_failed')
  assert.equal(code3, 'otp_failed')
})
