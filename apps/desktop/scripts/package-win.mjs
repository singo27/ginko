#!/usr/bin/env node
/**
 * Windows 安装包（支持 `--arch x64|arm64`、Electron Fuses V1 安全固化与可选 Authenticode 代码签名）。
 *
 * 目标：NSIS 安装器 + portable 单文件，二者都走与 Linux / macOS 同一套纯净底座 staging 口径
 * （决策 0064 / 0066）：`dist/` + 干净 package.json（零第三方原生依赖、零内置平台包），
 * 并在 Authenticode 签名与 NSIS 封装前经 `electron-fuses.mjs`（`afterPack`）锁死安全 Fuses。
 *
 * 用法：
 *   node scripts/package-win.mjs                  # 先构建再打包（默认 x64），版本取最近 git tag
 *   node scripts/package-win.mjs --arch arm64     # 指定目标架构（x64 | arm64）
 *   node scripts/package-win.mjs --skip-build     # 复用现有 dist/
 *   node scripts/package-win.mjs --version 0.3.0
 * 产物：apps/desktop/release/Ginko-<version>-<arch>-setup.exe（NSIS）
 *       apps/desktop/release/Ginko-<version>-<arch>-portable.exe（portable）
 *
 * 代码签名：当配置了 `WIN_CSC_LINK` 或 `CSC_LINK`（及可选密码 `WIN_CSC_KEY_PASSWORD` / `CSC_KEY_PASSWORD`）时，
 * 自动启用 SHA-256 Authenticode 签名；未配置时干净回退至无签名打包。
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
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

import { verifyPackagedElectronFuses } from './electron-fuses.mjs'
import {
  ensureElectronDist,
  findUnpackedResourcesDir,
  officialPackagesExtraResources,
  resolveElectronBuilderCli,
  resolveTargetArch,
  resolveWindowsSigningConfig,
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
  console.error(`[win] ${message}`)
  process.exit(1)
}

/** 命令可用性探测：ENOENT = 不存在；其余（包括非零退出）都视为存在。 */
function commandAvailable(command) {
  const probe = spawnSync(command, ['--version'], { stdio: 'ignore' })
  return probe.error === undefined || probe.error.code !== 'ENOENT'
}

let arch
try {
  arch = resolveTargetArch({
    explicit: value('arch'),
    defaultArch: process.platform === 'win32' && process.arch === 'arm64' ? 'arm64' : 'x64',
  })
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
const packageTarget = { platform: 'win32', arch, label: `win32-${arch}` }
const winSigning = resolveWindowsSigningConfig(process.env)

if (electronVersion === '') fail('apps/desktop/package.json 缺少 devDependencies.electron')
let builderCli
try {
  builderCli = resolveElectronBuilderCli(desktopRoot)
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
const iconIco = join(desktopRoot, 'build', 'icon.ico')
if (!existsSync(iconIco)) fail('缺少 build/icon.ico：Windows 图标资产不完整，拒绝打包')

// 平台守卫：非 Windows 必须有 wine，否则 electron-builder 会在中途失败或产出没有图标 /
// 版本资源的可执行文件；这里提前拒绝，给出可操作提示（不静默降级）。
const crossBuild = process.platform !== 'win32'
if (crossBuild && !commandAvailable('wine') && !commandAvailable('wine64')) {
  fail(
    '在非 Windows 环境打 Windows 安装包需要 wine（electron-builder 用 rcedit / NSIS 处理 exe 资源），本机未找到 wine。\n' +
      '  - 推荐：在 Windows 真机上执行 pnpm install && pnpm run dist:win；\n' +
      '  - 或者：在 Linux 安装 wine 后重试（首次还会联网下载 NSIS / winCodeSign / Electron win32 发行版）。\n' +
      '  未产出任何安装包。',
  )
}

if (!flag('skip-build')) {
  console.log('[win] 构建 main / preload / plugin-preload / probe / mcp / 壳层 ...')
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
const stage = mkdtempSync(join(tmpdir(), 'ginko-win-'))
console.log(
  `[win] version=${version} electron=${electronVersion} target=${packageTarget.label} ` +
    `authenticode=${winSigning.enabled ? winSigning.source : 'off'} stage=${stage}`,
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
  cpSync(iconIco, join(stage, 'build', 'icon.ico'))
  cpSync(join(desktopRoot, 'build', 'icon.png'), join(stage, 'build', 'icon.png'))
  const stagedNsis = join(stage, 'build', 'nsis-path.nsh')
  const nsisSource = readFileSync(join(desktopRoot, 'build', 'nsis-path.nsh'), 'utf8')
  const nsisProtocolInstall = [
    '  WriteRegStr HKCU "Software\\Classes\\ginko" "" "URL:Ginko Protocol"',
    '  WriteRegStr HKCU "Software\\Classes\\ginko" "URL Protocol" ""',
    '  WriteRegStr HKCU "Software\\Classes\\ginko\\DefaultIcon" "" "$INSTDIR\\${APP_EXECUTABLE_FILENAME},0"',
    '  WriteRegStr HKCU "Software\\Classes\\ginko\\shell\\open\\command" "" \'"$INSTDIR\\${APP_EXECUTABLE_FILENAME}" "%1"\'',
  ].join('\n')
  const nsisProtocolUninstall = '  DeleteRegKey HKCU "Software\\Classes\\ginko"'
  const mergedNsis = nsisSource
    .replace(/!macro customInstall\r?\n/, (match) => `${match}${nsisProtocolInstall}\n`)
    .replace(/!macro customUnInstall\r?\n/, (match) => `${match}${nsisProtocolUninstall}\n`)
  if (!mergedNsis.includes(nsisProtocolInstall) || !mergedNsis.includes(nsisProtocolUninstall)) {
    fail('build/nsis-path.nsh 缺少 customInstall / customUnInstall 宏，无法注入 ginko:// 协议注册')
  }
  writeFileSync(stagedNsis, mergedNsis, 'utf8')
  const stagedGinkoCmd = join(stage, 'build', 'ginko.cmd')
  const ginkoCmdTemplate = readFileSync(join(desktopRoot, 'build', 'ginko.cmd'), 'utf8')
  writeFileSync(stagedGinkoCmd, ginkoCmdTemplate.replace('__GINKO_APP_VERSION__', version), 'utf8')

  const extraResources = [
    ...officialPackagesExtraResources({ desktopRoot }),
    trayIconExtraResource(desktopRoot),
    { from: stagedGinkoCmd, to: 'cli/ginko.cmd' },
  ]
  for (const entry of extraResources) {
    if (!existsSync(entry.from)) fail(`官方包资产路径不存在：${entry.from}`)
  }

  /**
   * `electronDist` 只能在本机 OS 与架构均等于目标（`win32` + `arch`）时复用；
   * 交叉或跨架构打包必须让 electron-builder 自己下载对应发行版。
   */
  const useLocalElectronDist = shouldUseLocalElectronDist({ targetPlatform: 'win32', targetArch: arch })
  let localElectronDist
  if (useLocalElectronDist) {
    try {
      localElectronDist = ensureElectronDist({
        desktopRoot,
        executableRelativePath: 'electron.exe',
        log: (message) => console.log(`[win] ${message}`),
      })
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
  }
  const builderConfig = {
    appId: 'com.ginko.browser',
    productName: 'Ginko',
    executableName: 'ginko',
    protocols: [
      {
        name: 'Ginko Protocol',
        schemes: ['ginko'],
      },
    ],
    electronVersion,
    ...(localElectronDist ? { electronDist: localElectronDist } : {}),
    afterPack: join(desktopRoot, 'scripts', 'electron-fuses.mjs'),
    directories: { output: 'release', buildResources: join(stage, 'build') },
    files: ['dist/**/*', 'package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.txt'],
    asar: true,
    // MCP 薄桥与独立编译 worker 线程需要真实文件系统路径，解包至 app.asar.unpacked。
    asarUnpack: ['dist/mcp/**', 'dist/electron/*-worker.cjs'],
    ...(extraResources.length > 0 ? { extraResources } : {}),
    npmRebuild: false,
    buildDependenciesFromSource: false,
    win: {
      target: [
        { target: 'nsis', arch: [arch] },
        { target: 'portable', arch: [arch] },
      ],
      icon: join(stage, 'build', 'icon.ico'),
      artifactName: 'Ginko-${version}-${arch}.${ext}',
      signExecutable: winSigning.signExecutable,
      ...(winSigning.signtoolOptions ? { signtoolOptions: winSigning.signtoolOptions } : {}),
    },
    nsis: {
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      include: join(stage, 'build', 'nsis-path.nsh'),
      artifactName: 'Ginko-${version}-${arch}-setup.${ext}',
    },
    portable: {
      artifactName: 'Ginko-${version}-${arch}-portable.${ext}',
    },
  }
  writeFileSync(join(stage, 'package.json'), `${JSON.stringify(staged, null, 2)}\n`)
  writeFileSync(join(stage, 'electron-builder.json'), `${JSON.stringify(builderConfig, null, 2)}\n`)

  const result = spawnSync(
    process.execPath,
    [builderCli, '--win', `--${arch}`, '--publish', 'never', '--config', join(stage, 'electron-builder.json')],
    {
      cwd: stage,
      stdio: 'inherit',
      env: winSigning.builderEnv,
    },
  )
  if (result.status !== 0) {
    fail(
      'electron-builder 失败（交叉打包常见原因：首次下载 NSIS / winCodeSign / Electron win32 发行版失败，' +
        '或 wine 版本过旧）。未产出安装包。',
    )
  }

  try {
    const unpackedResources = findUnpackedResourcesDir(join(stage, 'release'))
    verifyPackagedDesktopRuntime({
      resourcesDir: unpackedResources,
      desktopRoot,
      log: (message) => console.log(`[win] ${message}`),
    })
    verifyExtraResourcesCopied({ resourcesDir: unpackedResources, extraResources })
    verifyPackagedElectronFuses({
      targetPath: dirname(unpackedResources),
      platform: 'win32',
      executableName: 'ginko',
      productName: 'Ginko',
      log: (message) => console.log(`[win] ${message}`),
    })
  } catch (error) {
    fail(`底座 / 资源 / Fuses 产物校验失败：${error instanceof Error ? error.message : String(error)}`)
  }

  const installers = readdirSync(join(stage, 'release')).filter((name) => name.endsWith('.exe'))
  if (installers.length !== 2) {
    fail(`预期 2 个 exe（NSIS 安装器 + portable），实际 ${installers.length}：${installers.join(', ')}`)
  }
  mkdirSync(outDir, { recursive: true })
  const copied = []
  for (const name of installers) {
    const outputPath = join(outDir, name)
    rmSync(outputPath, { force: true })
    copyFileSync(join(stage, 'release', name), outputPath)
    if (process.platform !== 'win32') chmodSync(outputPath, 0o755)
    copied.push({ path: outputPath, sizeMb: Math.round((statSync(outputPath).size / 1024 / 1024) * 10) / 10 })
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        artifacts: copied,
        version,
        electronVersion,
        arch,
        target: packageTarget.label,
        authenticode: winSigning.enabled,
        crossBuild,
      },
      null,
      2,
    ),
  )
} finally {
  rmSync(stage, { recursive: true, force: true })
}
