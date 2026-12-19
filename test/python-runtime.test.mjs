import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { clearPythonExecutableCache, discoverPythonExecutable, resolvePythonExecutable } from '../lib/python-runtime.js'

const ok = (path, deps = true) => ({
  status: 0,
  stdout: '__XIAOAI_PY__=' + path + '\n' + (deps ? '__XIAOAI_DEPS__=1\n' : ''),
})

test('Python 解析：显式 pythonPath 优先，其次环境变量 XIAOAI_PYTHON，原样使用', () => {
  clearPythonExecutableCache()
  assert.equal(resolvePythonExecutable(' "/custom/python" ', { env: { XIAOAI_PYTHON: '/other/python' } }), '/custom/python')
  assert.equal(resolvePythonExecutable('', { env: { XIAOAI_PYTHON: ' /env/python ' }, noCache: true }), '/env/python')
})

test('Python 自动发现：VIRTUAL_ENV 候选经探测后返回 sys.executable', () => {
  const seen = []
  const candidate = join('/venv', 'bin', 'python3')
  const executable = join('/venv', 'bin', 'python')
  const path = discoverPythonExecutable({
    env: { VIRTUAL_ENV: '/venv' },
    platform: 'linux',
    spawnSync(command) {
      seen.push(command)
      return command === candidate ? ok(executable) : { status: 1, stdout: '' }
    },
  })
  assert.equal(path, executable)
  assert.equal(seen[0], candidate)
})

test('Python 自动发现：优先选依赖齐全的解释器，跳过不可用的 PATH 占位', () => {
  const seen = []
  const executable = join('/deps-venv', 'bin', 'python')
  const path = discoverPythonExecutable({
    env: { PYTHON: '/plain/python', VIRTUAL_ENV: '/deps-venv' },
    platform: 'linux',
    spawnSync(command) {
      seen.push(command)
      if (command === '/plain/python') return ok('/plain/python', false)
      if (String(command).includes('deps-venv')) return ok(executable)
      return { status: 1, stdout: '' }
    },
  })
  assert.equal(path, executable)
  assert.ok(seen.includes('/plain/python'))
})

test('Python 自动发现：按 PATH 目录逐个探测，跳过 WindowsApps 占位后继续后面的 Python', () => {
  const bad = join('C:\\WindowsApps', 'python.exe')
  const good = join('C:\\Python312', 'python.exe')
  const seen = []
  const path = discoverPythonExecutable({
    env: { PATH: 'C:\\WindowsApps;C:\\Python312' },
    platform: 'win32',
    spawnSync(command) {
      seen.push(command)
      if (command === bad) return { status: 9009, stdout: '' }
      if (command === good) return ok(good)
      return { status: 1, stdout: '' }
    },
  })
  assert.equal(path, good)
  assert.ok(seen.indexOf(bad) < seen.indexOf(good))
})

test('Python 自动发现：只认显式环境变量和 PATH，不扫描目录祖先；找不到返回 null', () => {
  assert.equal(discoverPythonExecutable({
    env: {},
    platform: 'linux',
    spawnSync: () => ({ status: 1, stdout: '' }),
  }), null)
})
