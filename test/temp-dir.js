import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'work', 'tmp')

/** 测试临时目录统一落在仓库 work/tmp（已 gitignore），不再写到系统 TEMP。 */
export function tmpdir() {
  mkdirSync(root, { recursive: true })
  return root
}
