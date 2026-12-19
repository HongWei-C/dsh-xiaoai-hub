import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

/**
 * 进程内假子进程：提供和 child_process.spawn 返回值相同的 streams/事件，
 * 让登录会话状态机测试不依赖真的 Python 子进程。
 */
export function createFakeChildProcess({ onInput } = {}) {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.killed = false
  child.emitMessage = (message) => {
    child.stdout.write(JSON.stringify(message) + '\n')
  }
  child.kill = () => {
    if (child.killed) return false
    child.killed = true
    child.emit('close', 0)
    return true
  }
  if (typeof onInput === 'function') {
    let buffer = ''
    child.stdin.setEncoding('utf8')
    child.stdin.on('data', (chunk) => {
      buffer += chunk
      for (;;) {
        const nl = buffer.indexOf('\n')
        if (nl < 0) break
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line) continue
        let message
        try { message = JSON.parse(line) } catch { continue }
        // 像真实子进程一样异步回包，start() 可以先返回 working 状态。
        queueMicrotask(() => {
          if (!child.killed) onInput(message, child)
        })
      }
    })
  }
  return child
}
