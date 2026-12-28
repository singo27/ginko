#!/usr/bin/env node
/**
 * 根目录一键安装开发环境（`docs/governance.md`）。零依赖、幂等：
 * 可在尚未 `pnpm install` 时由 `pnpm run setup` 直接跑，已就绪的项全部跳过。
 *
 * 检查顺序：仓库根 → 仅 pnpm → Node / pnpm 版本 → node:sqlite → 安装依赖 →
 * workspace 链接 → Electron 二进制与系统库 → 启动冒烟 → git hooks。
 */
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const MIN_NODE = [24, 0, 0]
const MIN_PNPM = [11, 0, 0]

/**
 * workspace 包与「谁应该链接到它」。pnpm 不做根级 hoist，链接只出现在**声明了依赖的消费者**
 * 自己的 `node_modules/` 下，所以校验必须按消费者逐个查，不能只看根 `node_modules`。
 */
const WORKSPACES = [
  {
    name: '@ginko/plugin-sdk',
    rel: 'packages/plugin-sdk',
    consumers: ['packages/desktop-contracts'],
  },
  {
    name: '@ginko/desktop-contracts',
    rel: 'packages/desktop-contracts',
    consumers: ['apps/desktop', 'packages/browser-core', 'packages/control-plane'],
  },
  {
    name: '@ginko/cordis',
    rel: 'packages/cordis',
    consumers: ['apps/desktop'],
  },
  {
    name: '@ginko/browser-core',
    rel: 'packages/browser-core',
    consumers: ['apps/desktop', 'packages/control-plane'],
  },
  { name: '@ginko/control-plane', rel: 'packages/control-plane', consumers: ['apps/desktop'] },
  { name: '@ginko/desktop', rel: 'apps/desktop', consumers: [] },
]

let failed = 0

function log(kind, message) {
  const prefix = kind === 'ok' ? 'OK  ' : kind === 'warn' ? 'WARN' : kind === 'fail' ? 'FAIL' : 'INFO'
  const stream = kind === 'fail' || kind === 'warn' ? process.stderr : process.stdout
  stream.write(`[${prefix}] ${message}\n`)
}

function fail(message) {
  failed += 1
  log('fail', message)
}

function dieIfFailed() {
  if (failed === 0) return
  process.stderr.write(`\n安装未完成：以上有 ${failed} 项必须先处理，不能当作环境已就绪。\n`)
  process.exit(1)
}

function parseVersion(raw) {
  const match = String(raw)
    .trim()
    .replace(/^v/i, '')
    .match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function cmpVersion(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

function formatVersion(parts) {
  return parts.join('.')
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: root,
    stdio: options.stdio ?? 'inherit',
    env: options.env ?? process.env,
    encoding: 'utf8',
    shell: options.shell ?? false,
  })
}

function capture(command, args) {
  return spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/** pnpm 11+ 是原生二进制，套 node 会 SyntaxError；旧版入口是 JS 必须用当前 Node 跑。 */
function isNativeExecutable(filePath) {
  try {
    const fd = openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(4)
      const n = readSync(fd, buf, 0, 4, 0)
      if (n >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return true // PE
      if (n < 4) return false
      if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true // ELF
      const magic = buf.readUInt32BE(0)
      return [0xcffaedfe, 0xcefaedfe, 0xfeedface, 0xfeedfacf, 0xcafebabe, 0xbebafeca].includes(magic)
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

function runPnpm(args) {
  const exec = process.env.npm_execpath
  if (exec && /\bpnpm\b/.test(exec) && existsSync(exec)) {
    if (isNativeExecutable(exec)) return run(exec, args)
    return run(process.execPath, [exec, ...args])
  }
  const cmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  return run(cmd, args, { shell: process.platform === 'win32' })
}

function assertRepoRoot() {
  const pkgPath = join(root, 'package.json')
  if (!existsSync(pkgPath)) {
    fail(`找不到仓库根 package.json：${pkgPath}`)
    dieIfFailed()
  }
  let pkg
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  } catch (error) {
    fail(`根 package.json 无法解析：${error instanceof Error ? error.message : error}`)
    dieIfFailed()
    return
  }
  if (pkg.name !== 'ginko' || !existsSync(join(root, 'pnpm-workspace.yaml'))) {
    fail('请在 Ginko 仓库根目录运行（package.json name 应为 ginko，且含 pnpm-workspace.yaml）。')
    dieIfFailed()
  }
  if (!existsSync(join(root, 'pnpm-lock.yaml'))) {
    fail('缺少根目录 pnpm-lock.yaml。本仓库只用 pnpm workspaces，不要改用 npm/yarn 另写锁文件。')
    dieIfFailed()
  }
  log('ok', `仓库根目录：${root}`)
}

function assertPackageManager() {
  const agent = String(process.env.npm_config_user_agent ?? '')
  if (/\byarn\//.test(agent)) fail('检测到 yarn。本仓库锁定 pnpm workspaces，请改用：pnpm run setup')
  if (/\bnpm\//.test(agent) && !/\bpnpm\//.test(agent)) {
    fail('检测到 npm。本仓库锁定 pnpm workspaces，请改用：pnpm run setup')
  }
  if (existsSync(join(root, 'package-lock.json')))
    fail('根目录有 package-lock.json。本仓库只用 pnpm，请删除后改用 pnpm install。')
  if (existsSync(join(root, 'yarn.lock'))) fail('根目录有 yarn.lock。本仓库只用 pnpm，请删除后改用 pnpm install。')
  dieIfFailed()
}

function assertNode() {
  const current = parseVersion(process.versions.node)
  if (!current) {
    fail(`无法解析 Node 版本：${process.version}`)
    dieIfFailed()
    return
  }
  if (cmpVersion(current, MIN_NODE) < 0) {
    fail(
      `Node ${formatVersion(current)} 过低，需要 >= ${formatVersion(MIN_NODE)}（node:sqlite 免 flag，Electron 内置 Node 24）。`,
    )
  } else {
    log('ok', `Node ${formatVersion(current)}`)
  }
  dieIfFailed()
}

function assertPnpm() {
  const probed = capture(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['-v'])
  const raw =
    (probed.stdout || '').trim() ||
    parseVersion((process.env.npm_config_user_agent ?? '').replace(/^pnpm\//, ''))?.join('.') ||
    ''
  const current = parseVersion(raw)
  if (probed.status !== 0 || !current) {
    fail('找不到可用的 pnpm。请先启用 Corepack（`corepack enable`）或单独安装 pnpm，不要只用 npm/yarn。')
    dieIfFailed()
    return
  }
  if (cmpVersion(current, MIN_PNPM) < 0)
    fail(`pnpm ${formatVersion(current)} 过低，需要 >= ${formatVersion(MIN_PNPM)}。`)
  else log('ok', `pnpm ${formatVersion(current)}`)
  dieIfFailed()
}

function assertNodeSqlite() {
  try {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE t(id INTEGER); INSERT INTO t VALUES (1);')
    const row = db.prepare('SELECT id FROM t').get()
    db.close()
    if (!row || row.id !== 1) throw new Error(`unexpected row: ${JSON.stringify(row)}`)
    log('ok', 'host Node 可用 node:sqlite（浏览器库绑定）')
  } catch (error) {
    fail(
      `当前 Node 无法使用 node:sqlite：${error instanceof Error ? error.message : error}。请升级到 Node >= ${formatVersion(MIN_NODE)}。`,
    )
  }
  dieIfFailed()
}

function installWorkspaces() {
  log('info', '安装 pnpm workspaces 依赖（pnpm install）…')
  const result = runPnpm(['install'])
  if (result.status !== 0) {
    fail(`pnpm install 失败（退出码 ${result.status ?? 'null'}）。检查网络、镜像与 pnpm-lock.yaml 是否一致。`)
    dieIfFailed()
  }
  log('ok', 'pnpm install 完成')
}

function assertWorkspacesLinked() {
  for (const ws of WORKSPACES) {
    if (!existsSync(join(root, ws.rel))) {
      fail(`workspace 目录不存在：${ws.rel}`)
      continue
    }
    if (ws.consumers.length === 0) {
      log('ok', `${ws.name}（${ws.rel}）`)
      continue
    }
    let failedHere = false
    for (const consumer of ws.consumers) {
      const linked = join(root, consumer, 'node_modules', ws.name)
      const expected = join(root, ws.rel)
      if (!existsSync(linked)) {
        fail(`workspace 未链接：${consumer} → ${ws.name}（pnpm install 未完成或依赖未声明）`)
        failedHere = true
        continue
      }
      try {
        if (realpathSync(linked) !== realpathSync(expected)) {
          fail(`${consumer} 的 ${ws.name} 未指向 ${ws.rel}（实际 ${relative(root, realpathSync(linked))}）`)
          failedHere = true
        }
      } catch (error) {
        fail(`无法解析 ${consumer} 的 ${ws.name} 链接：${error instanceof Error ? error.message : error}`)
        failedHere = true
      }
    }
    if (!failedHere) log('ok', `${ws.name} → ${ws.rel}（${ws.consumers.length} 个消费者已链接）`)
  }
  dieIfFailed()
}

function electronRoot() {
  const candidates = [join(root, 'apps/desktop/node_modules/electron'), join(root, 'node_modules/electron')]
  return candidates.find((dir) => existsSync(join(dir, 'install.js'))) ?? null
}

function resolveElectronBinary() {
  const dir = electronRoot()
  if (dir === null) return null
  const pathTxt = join(dir, 'path.txt')
  if (!existsSync(pathTxt)) return null
  const rel = readFileSync(pathTxt, 'utf8').trim()
  if (!rel) return null
  const full = join(dir, 'dist', rel)
  return existsSync(full) ? full : null
}

function installElectronBinary() {
  const dir = electronRoot()
  if (dir === null) {
    fail('未安装 electron 包。pnpm install 应装上 Electron 精确钉版。')
    dieIfFailed()
    return
  }
  const existing = resolveElectronBinary()
  if (existing) {
    log('ok', `Electron 二进制已存在，跳过下载：${relative(root, existing)}`)
    return
  }
  log('info', 'Electron 二进制未就绪，正在下载官方二进制（可重入）…')
  const result = run(process.execPath, [join(dir, 'install.js')], { env: process.env })
  if (result.status !== 0) {
    fail('Electron 二进制下载失败。检查网络，或设置 ELECTRON_MIRROR 后重跑 pnpm run setup。')
    dieIfFailed()
    return
  }
  const binary = resolveElectronBinary()
  if (binary === null) fail('Electron 安装脚本已结束，但 dist 下仍没有可执行文件。')
  else log('ok', `Electron 二进制已就绪：${relative(root, binary)}`)
  dieIfFailed()
}

function assertElectronSystemLibs() {
  if (process.platform !== 'linux') return
  const binary = resolveElectronBinary()
  if (binary === null) return
  const ldd = capture('ldd', [binary])
  if (ldd.status !== 0 && !(ldd.stdout || '').includes('=>')) {
    log('warn', `无法用 ldd 检查 Electron 系统库（${(ldd.stderr || '').trim() || 'ldd 不可用'}）。`)
    return
  }
  const missing = (ldd.stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.includes('not found'))
    .map((line) => line.split('=>')[0].trim())
  if (missing.length > 0) {
    fail(
      `Electron 缺少系统动态库：${missing.join(', ')}。` +
        ' Debian/Ubuntu 常见需先装：libnss3 libgtk-3-0 libgbm1 libasound2 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxrandr2。',
    )
  } else {
    log('ok', 'Electron 动态库依赖完整（ldd）')
  }
  dieIfFailed()
}

function smokeElectron() {
  const binary = resolveElectronBinary()
  if (binary === null) {
    fail('Electron 二进制仍不可用，无法做启动冒烟。')
    dieIfFailed()
    return
  }
  const result = capture(binary, ['--no-sandbox', '--ozone-platform=headless', '--version'])
  const out = `${result.stdout || ''}${result.stderr || ''}`.trim()
  if (result.status !== 0) {
    fail(`Electron 无法启动：${out || `退出码 ${result.status}`}。`)
    dieIfFailed()
    return
  }
  log('ok', `Electron 可启动：${out.split('\n')[0]}`)
}

function installGitHooks() {
  log('info', '安装 git hooks（core.hooksPath=.githooks）…')
  const result = run(process.execPath, ['scripts/install-git-hooks.mjs'])
  if (result.status !== 0) {
    fail(`git hooks 安装失败（退出码 ${result.status ?? 'null'}）。`)
    dieIfFailed()
  }
  log('ok', 'git hooks 已指向 .githooks')
}

function printNext() {
  process.stdout.write(`
开发环境已就绪。下一步（仍在仓库根目录）：

  pnpm run check        # 文档 / UI 规则 / 依赖图 / 类型 / lint / format / 单测
  pnpm run check:all    # 以上 + 构建 + 真实 Electron 三阶段自测
  pnpm run start        # 启动应用（先 pnpm run build 构建桌面与 SDK 产物）
  pnpm run m1:report    # 可复现 M1 进度报告（--full 追加压测与基准）

重装或换机器时再跑一次 pnpm run setup 即可，已就绪的项会跳过或复用。
`)
}

assertRepoRoot()
assertPackageManager()
assertNode()
assertPnpm()
assertNodeSqlite()
installWorkspaces()
installGitHooks()
assertWorkspacesLinked()
installElectronBinary()
assertElectronSystemLibs()
smokeElectron()
printNext()
