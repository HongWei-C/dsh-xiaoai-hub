/**
 * 登录脚本的 Python 解释器发现。
 *
 * 优先级：显式 pythonPath / 环境变量 XIAOAI_PYTHON → PYTHON / PYTHON3 / VIRTUAL_ENV / CONDA_PREFIX
 * → PATH 上的 python3 / python / Windows py -3。不做目录祖先扫描，避免误选无关项目的虚拟环境。
 * 显式路径原样使用；自动发现只接受能运行且成功输出 sys.executable 的解释器。
 */
import { spawnSync as nodeSpawnSync } from 'node:child_process'
import { join } from 'node:path'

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

function pathExecutableCandidates(command, env, platform) {
  const sep = platform === 'win32' ? ';' : ':'
  const rawPath = env.PATH || env.Path || ''
  const out = []
  for (const raw of String(rawPath).split(sep)) {
    const dir = clean(raw)
    if (!dir) continue
    const candidate = join(dir, command)
    if (!out.includes(candidate)) out.push(candidate)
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
  platform = process.platform,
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
  const commands = platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python']
  for (const command of commands) {
    // 逐个 PATH 目录探测：Windows 的 WindowsApps 占位可能排在真正的 Python 前面，
    // 直接 spawn('python') 只会撞到它并误判为没有 Python。
    for (const candidate of pathExecutableCandidates(command, env, platform)) push(candidate)
  }
  for (const command of commands) push(command)

  let firstWithoutDeps = null
  for (const candidate of candidates) {
    const probed = probePython(candidate, [], { spawnSync, env })
    if (!probed) continue
    if (probed.deps) return probed.path
    if (!firstWithoutDeps) firstWithoutDeps = probed.path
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
