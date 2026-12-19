/**
 * 小米账号扫码登录会话（Host 侧）。
 *
 * Python 子进程只负责小米二维码申请、长轮询、换两个 sid 的 serviceToken、
 * 写临时 token/设备清单；这里把 JSON-lines 事件转成前端可轮询的脱敏状态。
 * 二维码 dataURL 只留在进程内存，完成/取消/过期后立即清掉；不写日志。
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolvePythonExecutable } from './python-runtime.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN = join(HERE, '..')
const SCRIPT = join(PLUGIN, 'bin', 'xiaoai_qr_login.py')
const ACTIVE = new Set(['starting', 'waiting', 'exchanging', 'syncing', 'saving'])

export class XiaomiQrLoginSession {
  constructor({ tokenPath, onTokenReady = null, timeoutMs = 6 * 60 * 1000, logger = console, pythonPath = null, scriptPath = null, spawnProcess = spawn } = {}) {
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
    this._state = { phase: 'idle', step: null, qrDataUrl: null, expiresAt: null, message: null, summary: null }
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

  start() {
    if (this.isActive()) return null
    if (!this.pythonPath) {
      this._set('error', { step: null, qrDataUrl: null, expiresAt: null, message: '未找到可用的 Python 解释器，请安装 Python 3 并安装 requirements.txt，或设置 XIAOAI_PYTHON / config.pythonPath。', summary: null })
      return this.snapshot()
    }
    this._buffer = ''
    try {
      const proc = this._spawnProcess(this.pythonPath, ['-u', this.scriptPath, '--token', this.tokenPath], {
        cwd: PLUGIN,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      this._proc = proc
      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (chunk) => this._onStdout(chunk))
      proc.stderr.setEncoding('utf8')
      proc.stderr.on('data', () => { /* 不把可能含会话信息的原始错误转发给页面/日志 */ })
      proc.on('error', () => {
        if (this._proc !== proc) return
        this._clearTimer()
        this._proc = null
        this._set('error', { step: null, qrDataUrl: null, expiresAt: null, message: '无法启动扫码登录子进程，请检查 Python 解释器是否存在，或设置 XIAOAI_PYTHON / config.pythonPath。', summary: null })
      })
      proc.on('close', () => {
        if (this._proc !== proc) return
        this._proc = null
        this._clearTimer()
        if (ACTIVE.has(this._state.phase)) {
          this._set('error', { step: null, qrDataUrl: null, expiresAt: null, message: '扫码登录进程意外退出，请重新生成二维码。', summary: null })
        }
      })
    } catch {
      this._proc = null
      this._set('error', { step: null, qrDataUrl: null, expiresAt: null, message: '无法启动扫码登录子进程，请重试。', summary: null })
      return this.snapshot()
    }
    this._set('starting', { step: 'creating_qr', qrDataUrl: null, expiresAt: null, message: null, summary: null, startedAt: Date.now() })
    this._timer = setTimeout(() => {
      if (!this.isActive()) return
      const proc = this._proc
      this._proc = null
      this._clearTimer()
      try { proc?.kill() } catch { /* ignore */ }
      this._set('error', { step: null, qrDataUrl: null, expiresAt: null, message: '扫码登录超时，请重新生成二维码。', summary: null })
    }, this.timeoutMs)
    return this.snapshot()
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
    if (msg.type === 'qr') {
      if (typeof msg.dataUrl !== 'string' || !msg.dataUrl.startsWith('data:image/')) return
      this._set('waiting', { step: null, qrDataUrl: msg.dataUrl, expiresAt: Number(msg.expiresAt) || null, message: null, summary: null })
      return
    }
    if (msg.type === 'progress') {
      if (msg.stage === 'exchanging' || msg.stage === 'syncing') {
        this._set('working', { step: msg.stage, stepMessage: null, message: null })
      }
      return
    }
    if (msg.type === 'error') {
      this._clearTimer()
      const message = typeof msg.message === 'string' && msg.message ? msg.message.slice(0, 200) : '扫码登录失败，请重试。'
      this._set('error', { step: null, qrDataUrl: null, expiresAt: null, message, code: msg.code || 'qr_failed', summary: null })
      return
    }
    if (msg.type === 'done') {
      this._set('saving', { step: 'saving_token', message: null })
      this._complete({
        speakers: Number(msg.speakers) || 0,
        devices: Number(msg.devices) || 0,
        rooms: Number(msg.rooms) || 0,
      }).catch(() => {
        this._set('error', { step: null, qrDataUrl: null, expiresAt: null, message: '扫码登录成功，但保存登录状态失败，请重试。', summary: null })
      })
    }
  }

  async _complete(summary) {
    if (typeof this.onTokenReady === 'function') await this.onTokenReady()
    this._clearTimer()
    this._set('done', { step: null, qrDataUrl: null, expiresAt: null, message: null, summary })
    const proc = this._proc
    this._proc = null
    try { proc?.kill() } catch { /* 子进程已正常退出 */ }
  }

  cancel() {
    this._clearTimer()
    const proc = this._proc
    this._proc = null
    if (proc) {
      try { proc.kill() } catch { /* ignore */ }
    }
    this._buffer = ''
    this._set('idle', { step: null, qrDataUrl: null, expiresAt: null, message: null, summary: null })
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
}
