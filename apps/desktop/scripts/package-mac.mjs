#!/usr/bin/env node
/**
 * macOS 安装包（支持 `--arch x64|arm64`、Electron Fuses V1 安全固化，以及条件 Developer ID 签名 + 公证 / ad-hoc 回退）。
 *
 * 打包与签名时序纪律：
 * 1. `electron-builder --mac --dir --<arch>` 生成未签名的 `Ginko.app`；
 * 2. 校验 `Ginko.app/Contents/Resources` 内 `app.asar` 与 `extraResources`，随后在任何代码签名之前对
 *    `Electron Framework` 执行 `hardenPackagedElectronFuses` + `verifyPackagedElectronFuses`；
 * 3. 若配置了 `APPLE_DEVELOPER_ID_APPLICATION` 与 Apple 公证凭据（`APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` /
 *    `APPLE_TEAM_ID` 或 `APPLE_API_KEY*`），执行由内而外的 Developer ID（`--options runtime`）签名、封装 `.dmg`、
 *    签名 `.dmg` 并调用 `xcrun notarytool submit --wait` + `xcrun stapler staple`；
 *    未配置证书时干净回退至 `codesign --force --deep --sign -` ad-hoc 深度封签后封装 `.dmg`。
 *
 * 用法：
 *   node scripts/package-mac.mjs                    # 先构建再打包当前架构，版本取最近 git tag
 *   node scripts/package-mac.mjs --arch x64         # 指定目标架构（x64 | arm64）
 *   node scripts/package-mac.mjs --skip-build       # 复用现有 dist/
 *   node scripts/package-mac.mjs --version 0.3.0
 *   node scripts/package-mac.mjs --install          # 打包后覆盖安装到 /Applications/Ginko.app
 * 产物：apps/desktop/release/Ginko-<version>-<arch>.dmg 与 Ginko.app
 */
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { hardenPackagedElectronFuses, verifyPackagedElectronFuses } from './electron-fuses.mjs'
import {
  MAC_HARDENED_RUNTIME_ENTITLEMENTS_PLIST,
  buildNotarytoolSubmitArgs,
  ensureElectronDist,
  officialPackagesExtraResources,
  resolveElectronBuilderCli,
  resolveMacSigningConfig,
  resolveTargetArch,
  shouldUseLocalElectronDist,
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

/**
 * 收集 `Contents/Frameworks` 下需要由内而外逐层签名的嵌套动态库、可执行文件、`.framework` 与 Helper `.app`。
 * 跳过符号链接（避免重复破坏 Framework Versions/Current 软链结构），按路径深度从深到浅排序。
 *
 * @param {string} appBundle
 * @returns {string[]}
 */
function collectNestedSignTargets(appBundle) {
  const frameworksRoot = join(appBundle, 'Contents', 'Frameworks')
  if (!existsSync(frameworksRoot)) return []
  /** @type {string[]} */
  const targets = []

  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      const lstat = lstatSync(full)
      if (lstat.isSymbolicLink()) continue
      if (lstat.isDirectory()) {
        walk(full)
        if (entry.endsWith('.app') || entry.endsWith('.framework')) {
          targets.push(full)
        }
        continue
      }
      if (!lstat.isFile()) continue
      const isExecutable = (lstat.mode & 0o111) !== 0
      if (entry.endsWith('.dylib') || entry.endsWith('.so') || isExecutable) {
        targets.push(full)
      }
    }
  }

  walk(frameworksRoot)
  targets.sort((a, b) => b.split('/').length - a.split('/').length)
  return targets
}

function runCodesign(args, description) {
  const res = spawnSync('codesign', args, { stdio: 'inherit' })
  if (res.status !== 0) fail(`${description}失败（exit=${String(res.status)}）`)
}

function signAppDeveloperId({ appBundle, identity, entitlementsPath }) {
  console.log(`[mac] Developer ID Hardened Runtime 深度签名 Ginko.app（identity="${identity}"）...`)
  const nestedTargets = collectNestedSignTargets(appBundle)
  for (const nested of nestedTargets) {
    const needEntitlements = nested.endsWith('.app') || !nested.endsWith('.dylib')
    const args = [
      '--force',
      '--options',
      'runtime',
      '--timestamp',
      ...(needEntitlements ? ['--entitlements', entitlementsPath] : []),
      '--sign',
      identity,
      nested,
    ]
    runCodesign(args, `Developer ID 签名嵌套组件 ${nested} `)
  }
  runCodesign(
    [
      '--force',
      '--options',
      'runtime',
      '--timestamp',
      '--entitlements',
      entitlementsPath,
      '--sign',
      identity,
      appBundle,
    ],
    `Developer ID 签名应用包 ${appBundle} `,
  )
  runCodesign(['--verify', '--deep', '--strict', appBundle], `Developer ID 签名校验 ${appBundle} `)
}

function resolveNotarizeKeyFile(notarize, stageDir) {
  if (notarize.authMode !== 'api-key') return notarize
  if (existsSync(notarize.apiKey)) {
    return {
      authMode: /** @type {'api-key'} */ ('api-key'),
      keyPath: notarize.apiKey,
      keyId: notarize.keyId,
      issuer: notarize.issuer,
    }
  }
  // 兼容 CI Secret 直接注入 `.p8` PEM 文本内容：落入临时 staging 目录（0600），finally 随 stage 自动销毁。
  const inlineKeyPath = join(stageDir, `AuthKey_${notarize.keyId}.p8`)
  writeFileSync(inlineKeyPath, notarize.apiKey, { encoding: 'utf8', mode: 0o600 })
  return {
    authMode: /** @type {'api-key'} */ ('api-key'),
    keyPath: inlineKeyPath,
    keyId: notarize.keyId,
    issuer: notarize.issuer,
  }
}

let arch
let macSigning
try {
  arch = resolveTargetArch({ explicit: value('arch'), hostArch: process.arch })
  macSigning = resolveMacSigningConfig(process.env)
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}

if (electronVersion === '') fail('apps/desktop/package.json 缺少 devDependencies.electron')
let electronDist
let builderCli
try {
  builderCli = resolveElectronBuilderCli(desktopRoot)
  if (shouldUseLocalElectronDist({ targetPlatform: 'darwin', targetArch: arch })) {
    electronDist = ensureElectronDist({
      desktopRoot,
      executableRelativePath: join('Electron.app', 'Contents', 'MacOS', 'Electron'),
      log: (message) => console.log(`[mac] ${message}`),
    })
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
const icns = join(desktopRoot, 'build', 'icon.icns')
if (!existsSync(icns)) fail('缺少 build/icon.icns')

if (!flag('skip-build')) {
  console.log('[mac] 构建 main / preload / probe / mcp / 壳层 ...')
  const built = spawnSync(process.execPath, [join(desktopRoot, 'scripts', 'build.mjs')], {
    cwd: desktopRoot,
    env: { ...process.env, GINKO_PACKAGED_BUILD: '1' },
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
  'shell/overlay.html',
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
  fallback: String(pkg.version ?? '0.3.0'),
})
const stage = mkdtempSync(join(tmpdir(), 'ginko-mac-'))
console.log(
  `[mac] version=${version} electron=${electronVersion} arch=${arch} signing=${macSigning.mode} stage=${stage}`,
)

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
  const entitlementsPath = join(stage, 'build', 'entitlements.mac.plist')
  writeFileSync(entitlementsPath, MAC_HARDENED_RUNTIME_ENTITLEMENTS_PLIST, 'utf8')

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
    ...(electronDist ? { electronDist } : {}),
    afterPack: join(desktopRoot, 'scripts', 'electron-fuses.mjs'),
    directories: { output: 'release', buildResources: join(stage, 'build') },
    files: ['dist/**/*', 'package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.txt'],
    asar: true,
    // MCP 薄桥与独立编译 worker 线程需要真实文件系统路径，解包至 app.asar.unpacked。
    asarUnpack: ['dist/mcp/**', 'dist/electron/*-worker.cjs'],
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
    [builderCli, '--mac', '--dir', `--${arch}`, '--publish', 'never', '--config', join(stage, 'electron-builder.json')],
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
    // 关键顺序：必须在任何 codesign 封签之前完成 Electron Fuses V1 固化与回读校验！
    hardenPackagedElectronFuses({
      targetPath: appBundle,
      platform: 'darwin',
      productName: 'Ginko',
      log: (message) => console.log(`[mac] ${message}`),
    })
    verifyPackagedElectronFuses({
      targetPath: appBundle,
      platform: 'darwin',
      productName: 'Ginko',
      log: (message) => console.log(`[mac] ${message}`),
    })
  } catch (error) {
    fail(`底座 / 资源 / Fuses 产物校验失败：${error instanceof Error ? error.message : String(error)}`)
  }

  if (macSigning.mode === 'developer-id') {
    signAppDeveloperId({
      appBundle,
      identity: macSigning.identity,
      entitlementsPath,
    })
  } else {
    console.log('[mac] 未配置 Developer ID 证书，执行 ad-hoc 深度封签 Ginko.app ...')
    runCodesign(['--force', '--deep', '--sign', '-', appBundle], `ad-hoc 签名 ${appBundle} `)
    runCodesign(['--verify', '--deep', '--strict', appBundle], `ad-hoc 签名校验 ${appBundle} `)
  }

  const dmgResult = spawnSync(
    process.execPath,
    [
      builderCli,
      '--mac',
      'dmg',
      `--${arch}`,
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
  const dmgName = dmgs[0]
  const stagedDmgPath = join(stageRelease, dmgName)

  let notarized = false
  if (macSigning.mode === 'developer-id') {
    runCodesign(
      ['--force', '--timestamp', '--sign', macSigning.identity, stagedDmgPath],
      `Developer ID 签名 ${dmgName} `,
    )
    if (macSigning.notarize !== null) {
      console.log(`[mac] 提交 Apple 公证（xcrun notarytool submit --wait，auth=${macSigning.notarize.authMode}）...`)
      const resolvedNotarize = resolveNotarizeKeyFile(macSigning.notarize, stage)
      const submitArgs = buildNotarytoolSubmitArgs(stagedDmgPath, resolvedNotarize)
      const submitted = spawnSync('xcrun', submitArgs, { stdio: 'inherit' })
      if (submitted.status !== 0) fail(`xcrun notarytool 公证失败（exit=${String(submitted.status)}）`)

      console.log('[mac] 装订 Apple 公证票据（xcrun stapler staple）...')
      const stapledDmg = spawnSync('xcrun', ['stapler', 'staple', stagedDmgPath], { stdio: 'inherit' })
      if (stapledDmg.status !== 0) fail(`xcrun stapler staple dmg 失败：${stagedDmgPath}`)
      const stapledApp = spawnSync('xcrun', ['stapler', 'staple', appBundle], { stdio: 'inherit' })
      if (stapledApp.status !== 0) fail(`xcrun stapler staple app 失败：${appBundle}`)
      notarized = true
    }
  }

  mkdirSync(outDir, { recursive: true })
  const dmgTarget = join(outDir, dmgName)
  const appTarget = join(outDir, 'Ginko.app')
  rmSync(dmgTarget, { force: true })
  copyFileSync(stagedDmgPath, dmgTarget)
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
        signingMode: macSigning.mode,
        notarized,
        sizeMb,
      },
      null,
      2,
    ),
  )
} finally {
  rmSync(stage, { recursive: true, force: true })
}
