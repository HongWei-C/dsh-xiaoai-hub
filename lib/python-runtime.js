/**
 * 登录脚本的 Python 解释器发现。
 *
 * 优先级：显式 pythonPath / 环境变量 XIAOAI_PYTHON → VIRTUAL_ENV / CONDA_PREFIX / PYTHON
 * → 当前目录及插件目录向上的 .venv / venv / env → PATH 上的 python3 / python / Windows py -3。
 * 显式路径原样使用；自动发现只接受能运行且成功输出 sys.executable 的解释器。
 */
import { existsSync as fsExists } from 'node:fs'
import { spawnSync as nodeSpawnSync } from 'node:child_process'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const PY_CODE = [
  'import sys',
  "print('__XIAOAI_PY__=' + sys.executable)",
  'try:',
  '    import aiohttp, yarl',
  "    print('__XIAOAI_DEPS__=1')",
  'except Exception:',
  '    pass',
].join('\n')

let cachedAuto = undefined

function clean(value) {
  return String(value ?? '').trim().replace(/^"(.*)"$/, '$1')
}

function executableCandidates(root, platform) {
  const rel = platform === 'win32'
    ? [['Scripts', 'python.exe'], ['Scripts', 'python3.exe'], ['python.exe']]
    : [['bin', 'python3'], ['bin', 'python'], ['python3'], ['python']]
  return rel.map((parts) => join(root, ...parts))
}

function ancestorVenvCandidates(startDir, platform) {
  const out = []
  let dir = resolve(String(startDir || '.'))
  for (;;) {
    for (const name of ['.venv', 'venv', 'env']) {
      out.push(...executableCandidates(join(dir, name), platform))
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return out
}

function probePython(command, prefixArgs = [], { spawnSync = nodeSpawnSync, env = process.env } = {}) {
  let result
  try {
    result = spawnSync(command, [...prefixArgs, '-c', PY_CODE], {
      encoding: 'utf8',
      env,
      timeout: 6000,
      windowsHide: true,
    })
  } catch {
    return null
  }
  if (!result || result.error || result.status !== 0) return null
  const lines = String(result.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const executable = lines.find((line) => line.startsWith('__XIAOAI_PY__='))
  if (!executable) return null
  const path = clean(executable.slice('__XIAOAI_PY__='.length))
  if (!path) return null
  return { path, deps: lines.includes('__XIAOAI_DEPS__=1') }
}

export function discoverPythonExecutable({
  env = process.env,
  cwd = process.cwd(),
  pluginDir = PLUGIN_DIR,
  platform = process.platform,
  exists = fsExists,
  spawnSync = nodeSpawnSync,
} = {}) {
  const candidates = []
  const push = (value) => {
    const candidate = clean(value)
    if (candidate && !candidates.includes(candidate)) candidates.push(candidate)
  }
  push(env.PYTHON)
  push(env.PYTHON3)
  for (const root of [env.VIRTUAL_ENV, env.CONDA_PREFIX].filter(Boolean)) {
    for (const candidate of executableCandidates(root, platform)) push(candidate)
  }
  for (const candidate of [...ancestorVenvCandidates(cwd, platform), ...ancestorVenvCandidates(pluginDir, platform)]) {
    if (exists(candidate)) push(candidate)
  }
  if (platform === 'win32') {
    push('python.exe')
    push('python3.exe')
  } else {
    push('python3')
    push('python')
  }

  let firstWithoutDeps = null
  for (const candidate of candidates) {
    const probed = probePython(candidate, [], { spawnSync, env })
    if (!probed) continue
    if (probed.deps) return probed.path
    if (!firstWithoutDeps) firstWithoutDeps = probed.path
    if (isAbsolute(candidate) && !probed.deps) continue
  }
  if (platform === 'win32') {
    const launcher = probePython('py', ['-3'], { spawnSync, env })
    if (launcher && launcher.deps) return launcher.path
    if (launcher && !firstWithoutDeps) firstWithoutDeps = launcher.path
  }
  return firstWithoutDeps
}

export function resolvePythonExecutable(explicitPath = '', options = {}) {
  const env = options.env || process.env
  const manual = clean(explicitPath) || clean(env.XIAOAI_PYTHON)
  if (manual) return manual
  if (cachedAuto === undefined || options.noCache) {
    cachedAuto = discoverPythonExecutable(options)
  }
  return cachedAuto
}

export function clearPythonExecutableCache() {
  cachedAuto = undefined
}
