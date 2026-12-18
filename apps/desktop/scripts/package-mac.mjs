#!/usr/bin/env node
/**
 * macOS 安装包（本机手动执行；不进 CI，见 README「质量门禁」）。
 *
 * 为什么先落临时 staging 再打包：仓库是 pnpm workspace，`apps/desktop/package.json` 里是
 * `workspace:*` 依赖，electron-builder 的依赖收集器处理不了；而 main / preload / 探针 / 壳层
 * 经 `scripts/build.mjs` 已全部 bundle 成自包含产物（main 只 require `electron` 与 node 内建模块），
 * 所以打包目录只需要 `dist/` + 一个干净的 package.json。
 *
 * 纯净零内置底座（决策 0064 / 0066）：桌面底座保持纯 Node 内建与 Electron 零第三方原生依赖，
 * 不预置任何外部平台包（平台插件通过签名托管商店按需安装）。
 * 打包后脚本经 `verifyPackagedDesktopRuntime` 校验 `Ginko.app/Contents/Resources` 完整且零原生依赖残留。
 *
 * 本机与开源过渡包默认无 Apple Developer ID 证书（`identity: null`），会在打 `.dmg` 前
 * 对 `Ginko.app` 执行 `codesign --force --deep --sign -` 封口并做 `--verify --deep --strict` 校验，
 * 确保 `Info.plist` 与资源封签自洽（待完成 Apple 公证后再切换正式签名）。
 *
 * 用法：
 *   node scripts/package-mac.mjs                 # 先构建再打包，版本取最近 git tag
 *   node scripts/package-mac.mjs --skip-build    # 复用现有 dist/
 *   node scripts/package-mac.mjs --version 0.2.0-alpha.1
 *   node scripts/package-mac.mjs --install       # 打包后覆盖安装到 /Applications/Ginko.app
 * 产物：apps/desktop/release/Ginko-<version>-<arch>.dmg 与 Ginko.app
 */
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  copyFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  ensureElectronDist,
  officialPackagesExtraResources,
  resolveElectronBuilderCli,
  stageLegalFiles,
  trayIconExtraResource,
  verifyExtraResourcesCopied,
  verifyPackagedDesktopRuntime,
} from './package-staging.mjs'
import { resolveAppVersion } from './resolve-app-version.mjs'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const distDir = join(desktopRoot, 'dist')
const outDir = join(desktopRoot, 'release')
const pkg = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8'))
const electronVersion = String(pkg.devDependencies?.electron ?? '').replace(/^[~^]/, '')
const arch = process.arch === 'arm64' ? 'arm64' : 'x64'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const value = (name) => {
  const index = argv.indexOf(`--${name}`)
  if (index < 0) return undefined
  const next = argv[index + 1]
  if (next === undefined || next.trim() === '' || next.startsWith('-')) {
    fail(`--${name} 缺少有效参数值`)
  }
  return next
}

function fail(message) {
  console.error(`[mac] ${message}`)
  process.exit(1)
}

function findAppBundle(releaseDir) {
  const names = readdirSync(releaseDir, { withFileTypes: true })
  const direct = names.find((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
  if (direct) return join(releaseDir, direct.name)
  for (const entry of names) {
    if (!entry.isDirectory() || !entry.name.startsWith('mac')) continue
    const nested = readdirSync(join(releaseDir, entry.name), { withFileTypes: true })
    const app = nested.find((child) => child.isDirectory() && child.name.endsWith('.app'))
    if (app) return join(releaseDir, entry.name, app.name)
  }
  return null
}

function copyAppBundle(src, dest) {
  rmSync(dest, { recursive: true, force: true })
  // Node cpSync 会把 framework 相对符号链接解析成绝对路径；临时 staging 删除后即断链。
  const copied = spawnSync('ditto', [src, dest], { stdio: 'inherit' })
  if (copied.status !== 0) fail(`ditto 失败：${src} → ${dest}`)
}

if (electronVersion === '') fail('apps/desktop/package.json 缺少 devDependencies.electron')
let electronDist
let builderCli
try {
  builderCli = resolveElectronBuilderCli(desktopRoot)
  electronDist = ensureElectronDist({
    desktopRoot,
    executableRelativePath: join('Electron.app', 'Contents', 'MacOS', 'Electron'),
    log: (message) => console.log(`[mac] ${message}`),
  })
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
const icns = join(desktopRoot, 'build', 'icon.icns')
if (!existsSync(icns)) fail('缺少 build/icon.icns')

if (!flag('skip-build')) {
  console.log('[mac] 构建 main / preload / probe / mcp / 壳层 ...')
  const built = spawnSync(process.execPath, [join(desktopRoot, 'scripts', 'build.mjs')], {
    cwd: desktopRoot,
    stdio: 'inherit',
  })
  if (built.status !== 0) fail('构建失败')
}
for (const required of [
  'electron/main.cjs',
  'electron/plugin-preload.cjs',
  'mcp/ginko-mcp.cjs',
  'mcp/ginko-cli.cjs',
  'shell/index.html',
  'pages/start/index.html',
  'pages/error/index.html',
  'pages/proxy-blocked/index.html',
  'pages/crash/index.html',
  'pages/assets/start.js',
]) {
  if (!existsSync(join(distDir, required))) fail(`缺少 dist/${required}，请先构建`)
}

const version = resolveAppVersion({
  cwd: desktopRoot,
  explicit: value('version'),
  fallback: String(pkg.version ?? '0.0.1'),
})
const stage = mkdtempSync(join(tmpdir(), 'ginko-mac-'))
console.log(`[mac] version=${version} electron=${electronVersion} arch=${arch} stage=${stage}`)

try {
  const distStage = join(stage, 'dist')
  cpSync(distDir, distStage, {
    recursive: true,
    filter: (source) => !source.endsWith('.map'),
  })
  stageLegalFiles({ desktopRoot, stageDir: stage })
  const staged = {
    name: 'ginko',
    productName: 'Ginko',
    version,
    description: 'Ginko — 多身份浏览器',
    author: 'Ginko',
    license: 'MPL-2.0',
    main: 'dist/electron/main.cjs',
    type: 'module',
  }
  mkdirSync(join(stage, 'build'), { recursive: true })
  cpSync(icns, join(stage, 'build', 'icon.icns'))
  cpSync(join(desktopRoot, 'build', 'icon.png'), join(stage, 'build', 'icon.png'))
  const extraResources = [
    ...officialPackagesExtraResources({ desktopRoot }),
    trayIconExtraResource(desktopRoot),
    { from: join(desktopRoot, 'build', 'tray-iconTemplate.png'), to: 'tray-iconTemplate.png' },
    { from: join(desktopRoot, 'build', 'tray-iconTemplate@2x.png'), to: 'tray-iconTemplate@2x.png' },
  ]
  for (const entry of extraResources) {
    if (!existsSync(entry.from)) fail(`官方包资产路径不存在：${entry.from}`)
  }

  const builderConfig = {
    appId: 'com.ginko.browser',
    productName: 'Ginko',
    protocols: [
      {
        name: 'Ginko Protocol',
        schemes: ['ginko'],
        role: 'Viewer',
      },
    ],
    electronVersion,
    electronDist,
    directories: { output: 'release', buildResources: join(stage, 'build') },
    files: ['dist/**/*', 'package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.txt'],
    asar: true,
    // MCP 薄桥给外部 node 直接执行。
    asarUnpack: ['dist/mcp/**'],
    ...(extraResources.length > 0 ? { extraResources } : {}),
    npmRebuild: false,
    buildDependenciesFromSource: false,
    mac: {
      category: 'public.app-category.productivity',
      icon: join(stage, 'build', 'icon.icns'),
      target: [{ target: 'dmg', arch: [arch] }],
      identity: null,
      artifactName: 'Ginko-${version}-${arch}.dmg',
    },
    dmg: {
      artifactName: 'Ginko-${version}-${arch}.dmg',
    },
  }
  writeFileSync(join(stage, 'package.json'), `${JSON.stringify(staged, null, 2)}\n`)
  writeFileSync(join(stage, 'electron-builder.json'), `${JSON.stringify(builderConfig, null, 2)}\n`)

  const builderEnv = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
  const unpackResult = spawnSync(
    process.execPath,
    [builderCli, '--mac', '--dir', '--publish', 'never', '--config', join(stage, 'electron-builder.json')],
    {
      cwd: stage,
      stdio: 'inherit',
      env: builderEnv,
    },
  )
  if (unpackResult.status !== 0) fail('electron-builder (--dir) 失败')

  const stageRelease = join(stage, 'release')
  const appBundle = findAppBundle(stageRelease)
  if (!appBundle) fail('未找到 Ginko.app')
  try {
    const resourcesDir = join(appBundle, 'Contents', 'Resources')
    verifyPackagedDesktopRuntime({
      resourcesDir,
      desktopRoot,
      log: (message) => console.log(`[mac] ${message}`),
    })
    verifyExtraResourcesCopied({ resourcesDir, extraResources })
  } catch (error) {
    fail(`底座 / 资源产物校验失败：${error instanceof Error ? error.message : String(error)}`)
  }

  // 无 Developer ID 证书时显式补一次 ad-hoc 深度封签，确保 Info.plist 与 Sealed Resources 自洽后再打入 .dmg。
  console.log('[mac] ad-hoc 深度封签 Ginko.app ...')
  const signed = spawnSync('codesign', ['--force', '--deep', '--sign', '-', appBundle], { stdio: 'inherit' })
  if (signed.status !== 0) fail(`ad-hoc 签名失败：${appBundle}`)
  const verified = spawnSync('codesign', ['--verify', '--deep', '--strict', appBundle], { stdio: 'inherit' })
  if (verified.status !== 0) fail(`ad-hoc 签名校验失败：${appBundle}`)

  const dmgResult = spawnSync(
    process.execPath,
    [
      builderCli,
      '--mac',
      'dmg',
      '--prepackaged',
      appBundle,
      '--publish',
      'never',
      '--config',
      join(stage, 'electron-builder.json'),
    ],
    {
      cwd: stage,
      stdio: 'inherit',
      env: builderEnv,
    },
  )
  if (dmgResult.status !== 0) fail('electron-builder (--prepackaged dmg) 失败')

  const dmgs = readdirSync(stageRelease).filter((name) => name.endsWith('.dmg'))
  if (dmgs.length !== 1) fail(`预期 1 个 dmg，实际 ${dmgs.length}`)

  mkdirSync(outDir, { recursive: true })
  const dmgName = dmgs[0]
  const dmgTarget = join(outDir, dmgName)
  const appTarget = join(outDir, 'Ginko.app')
  rmSync(dmgTarget, { force: true })
  copyFileSync(join(stageRelease, dmgName), dmgTarget)
  copyAppBundle(appBundle, appTarget)
  if (flag('install')) {
    const installed = '/Applications/Ginko.app'
    spawnSync('osascript', ['-e', 'tell application "Ginko" to quit'], { stdio: 'ignore' })
    copyAppBundle(appTarget, installed)
    spawnSync('xattr', ['-cr', installed], { stdio: 'ignore' })
    console.log(`[mac] installed ${installed}`)
  }
  const sizeMb = Math.round((statSync(dmgTarget).size / 1024 / 1024) * 10) / 10
  console.log(
    JSON.stringify(
      {
        ok: true,
        artifact: dmgTarget,
        app: appTarget,
        installed: flag('install') ? '/Applications/Ginko.app' : null,
        version,
        electronVersion,
        arch,
        sizeMb,
      },
      null,
      2,
    ),
  )
} finally {
  rmSync(stage, { recursive: true, force: true })
}
