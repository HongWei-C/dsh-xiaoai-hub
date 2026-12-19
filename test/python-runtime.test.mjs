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
    cwd: '/work',
    pluginDir: '/plugin',
    platform: 'linux',
    exists: () => false,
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
    cwd: '/work',
    pluginDir: '/plugin',
    platform: 'linux',
    exists: () => false,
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

test('Python 自动发现：向上找到工作区/插件祖先的 venv，找不到时返回 null 不抛异常', () => {
  const base = join(process.cwd(), 'nested-test-root')
  const cwd = join(base, 'child')
  const pluginDir = join(base, 'plugin')
  const candidate = join(base, 'venv', 'Scripts', 'python.exe')
  const found = discoverPythonExecutable({
    env: {},
    cwd,
    pluginDir,
    platform: 'win32',
    exists: (value) => value === candidate,
    spawnSync(command) {
      if (command === candidate) return ok(candidate)
      return { status: 1, stdout: '' }
    },
  })
  assert.equal(found, candidate)
  assert.equal(discoverPythonExecutable({
    env: {},
    cwd: '/nowhere',
    pluginDir: '/nowhere/plugin',
    platform: 'linux',
    exists: () => false,
    spawnSync: () => ({ status: 1, stdout: '' }),
  }), null)
})
