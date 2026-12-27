/**
 * 界面登录会话：浏览器只把账号密码交给本机 Host，Host 通过 stdin 转给
 * Python 子进程完成小米 Passport 登录；密码不落盘、不进日志、不进状态快照。
 *
 * Python 的 stdout 是 JSON-lines 协议（见 bin/xiaoai_login_stdio.py）。
 * 登录成功后 Python 会写 mi.token + 设备/房间清单，再由 Host 的 onTokenReady
 * 把 token 存进 DSH credentials 并删除临时 token 文件。
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolvePythonExecutable } from './python-runtime.js'
import { classifyLoginFailure } from './login-errors.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN = join(HERE, '..')
const SCRIPT = join(PLUGIN, 'bin', 'xiaoai_login_stdio.py')
const ACTIVE = new Set(['working', 'otp_required', 'saving'])

export class XiaomiLoginSession {
  constructor({ tokenPath, onTokenReady = null, timeoutMs = 5 * 60 * 1000, logger = console, pythonPath = null, scriptPath = null, spawnProcess = spawn } = {}) {
    this.tokenPath = tokenPath
    this.onTokenReady = onTokenReady
    this.timeoutMs = timeoutMs
    this.logger = logger
    this.pythonPath = resolvePythonExecutable(pythonPath)
    this.scriptPath = scriptPath || SCRIPT
    this._spawnProcess = spawnProcess
    this._proc = null
    this._buffer = ''
    this._timer = null
    this._username = ''
    this._state = { phase: 'idle', step: null, method: null, message: null, summary: null }
  }

  snapshot() {
    return { ...this._state }
  }

  isActive() {
    return ACTIVE.has(this._state.phase)
  }

  _set(phase, patch = {}) {
    this._state = { ...this._state, phase, ...patch, updatedAt: Date.now() }
  }

  _clearTimer() {
    if (this._timer) clearTimeout(this._timer)
    this._timer = null
  }

  _write(obj) {
    if (!this._proc || !this._proc.stdin || this._proc.stdin.destroyed) return false
    try {
      this._proc.stdin.write(JSON.stringify(obj) + '\n')
      return true
    } catch {
      return false
    }
  }

  /** 开始账号密码登录；已有会话在跑时返回 null。 */
  start(username, password) {
    if (ACTIVE.has(this._state.phase)) return null
    const user = String(username || '').trim()
    const pass = String(password || '')
    if (!user || !pass) throw new Error('账号和密码不能为空')
    if (!this.pythonPath) {
      this._set('error', { step: null, method: null, message: '未找到可用的 Python 解释器，请安装 Python 3 并安装 requirements.txt，或设置 XIAOAI_PYTHON / config.pythonPath。', summary: null })
      return this.snapshot()
    }

    this._username = user
    this._buffer = ''
    try {
      const proc = this._spawnProcess(this.pythonPath, ['-u', this.scriptPath, '--token', this.tokenPath], {
        cwd: PLUGIN,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      this._proc = proc
      proc.stdin.on('error', () => {})
      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (chunk) => this._onStdout(chunk))
      proc.stderr.setEncoding('utf8')
      proc.stderr.on('data', () => { /* 不把可能含账号信息的原始错误转发给页面 */ })
      proc.on('error', () => {
        this._clearTimer()
        this._proc = null
        this._set('error', { step: null, method: null, message: '无法启动登录子进程，请检查 Python 解释器是否存在，或设置 XIAOAI_PYTHON / config.pythonPath。', summary: null })
      })
      proc.on('close', (code) => {
        this._clearTimer()
        if (this._proc === proc) this._proc = null
        // saving 阶段由 _complete() 自己收尾；子进程正常发完 done 就可能退出。
        if (this._state.phase === 'working' || this._state.phase === 'otp_required') {
          this._set('error', { step: null, method: null, message: '登录进程意外退出，请重试。', summary: null })
        }
      })
    } catch {
      this._proc = null
      this._set('error', { step: null, method: null, message: '无法启动登录子进程，请重试。', summary: null })
      return this.snapshot()
    }

    this._set('working', { step: 'authenticating', method: null, message: null, summary: null, startedAt: Date.now() })
    this._timer = setTimeout(() => {
      if (!ACTIVE.has(this._state.phase)) return
      try { this._proc?.kill() } catch { /* ignore */ }
      this._proc = null
      this._set('error', { step: null, method: null, message: '登录超时，请重新发起。', summary: null })
    }, this.timeoutMs)

    // 密码只在这一次 stdin 写入里经过，不存到任何字段。
    this._write({ type: 'credentials', username: user, password: pass })
    return this.snapshot()
  }

  submitOtp(code) {
    if (this._state.phase !== 'otp_required') throw new Error('现在不需要验证码')
    const clean = String(code || '').trim()
    if (!/^[A-Za-z0-9]{3,12}$/.test(clean)) throw new Error('验证码格式不对')
    if (!this._write({ type: 'otp', code: clean })) {
      this._set('error', { step: null, method: null, message: '登录进程已退出，请重试。', summary: null })
      return this.snapshot()
    }
    this._set('working', { step: 'verifying_otp', method: null, message: null })
    return this.snapshot()
  }

  cancel() {
    this._clearTimer()
    const proc = this._proc
    this._proc = null
    if (proc) {
      try { proc.kill() } catch { /* ignore */ }
    }
    this._buffer = ''
    this._username = ''
    this._set('idle', { step: null, method: null, message: null, summary: null })
    return this.snapshot()
  }

  dispose() {
    this._clearTimer()
    const proc = this._proc
    this._proc = null
    if (proc) {
      try { proc.kill() } catch { /* ignore */ }
    }
  }

  _onStdout(chunk) {
    this._buffer += chunk
    for (;;) {
      const nl = this._buffer.indexOf('\n')
      if (nl < 0) break
      const line = this._buffer.slice(0, nl).trim()
      this._buffer = this._buffer.slice(nl + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      this._onMessage(msg)
    }
  }

  _onMessage(msg) {
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'progress') {
      if (['authenticating', 'xiaomiio', 'syncing', 'verifying_otp'].includes(msg.stage)) {
        this._set('working', { step: msg.stage, method: null, message: null })
      }
      return
    }
    if (msg.type === 'otp_required') {
      this._set('otp_required', { step: null, method: msg.method === 'Email' ? 'Email' : 'Phone', message: null })
      return
    }
    if (msg.type === 'error') {
      this._clearTimer()
      let message = typeof msg.message === 'string' && msg.message ? msg.message.slice(0, 200) : '登录失败，请重试。'
      if (msg.code === 'login_failed_raw') {
        message = classifyLoginFailure(msg.rawError, msg.otpRequested === true).message
      }
      this._set('error', { step: null, method: null, message, summary: null })
      return
    }
    if (msg.type === 'done') {
      this._set('saving', { step: 'saving_token', method: null, message: null })
      this._complete({
        speakers: Number(msg.speakers) || 0,
        devices: Number(msg.devices) || 0,
        rooms: Number(msg.rooms) || 0,
      }).catch(() => {
        this._set('error', { step: null, method: null, message: '登录成功，但保存登录状态失败，请重试。', summary: null })
      })
    }
  }

  async _complete(summary) {
    if (typeof this.onTokenReady === 'function') await this.onTokenReady({ username: this._username })
    this._clearTimer()
    this._set('done', { step: null, method: null, message: null, summary })
    // 子进程可正常退出了。
    const proc = this._proc
    this._proc = null
    try { proc?.stdin?.end() } catch { /* ignore */ }
  }
}
