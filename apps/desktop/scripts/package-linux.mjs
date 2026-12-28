#!/usr/bin/env node
/**
 * Linux 安装包打包（支持 `--arch x64|arm64` 与 Electron Fuses V1 安全固化）。
 *
 * 为什么先落临时 staging 再打包：仓库是 pnpm workspace，`apps/desktop/package.json` 里是
 * `workspace:*` 依赖，electron-builder 的依赖收集器处理不了；而 main / preload / 探针 / 壳层
 * 经 `scripts/build.mjs` 已全部 bundle 成自包含产物（main 只 require `electron` 与 node 内建模块），
 * 所以打包目录只需要 `dist/` + 一个干净的 package.json。
 *
 * 纯净零内置底座（决策 0064 / 0066）：桌面底座保持纯 Node 内建与 Electron 零第三方原生依赖，
 * 不预置任何外部平台包（平台插件通过签名托管商店按需安装）。
 * 打包期经 `electron-fuses.mjs`（`afterPack`）在封装 AppImage / deb 前固化安全 Fuses，
 * 打包后校验 asar、extraResources 与最终二进制 Fuses 状态。
 *
 * 用法：
 *   node scripts/package-linux.mjs                      # 默认打当前架构 AppImage，版本取最近 git tag
 *   node scripts/package-linux.mjs --target deb         # 打 Debian 包
 *   node scripts/package-linux.mjs --arch arm64         # 指定目标架构（x64 | arm64）
 *   node scripts/package-linux.mjs --skip-build         # 复用现有 dist/
 *   node scripts/package-linux.mjs --version 0.3.0
 * 产物：apps/desktop/release/Ginko-<version>-<arch>.{AppImage,deb}
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
  listAsarEntries,
  officialPackagesExtraResources,
  resolveElectronBuilderCli,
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

/**
 * electron-builder 把 `linux` 与 `deb` 当作两段配置做 schema 校验：
 * `linux.*` 只放 CommonLinuxOptions 的字段，`deb.*` 才是 Debian 专属（depends / recommends / priority）。
 * @type {Record<string, { electronTarget: string; ext: string; artifactName: string; iconFile: string; linux: Record<string, unknown>; targetConfig?: Record<string, unknown> }>}
 */
const TARGETS = {
  appimage: {
    electronTarget: 'AppImage',
    ext: '.AppImage',
    artifactName: 'Ginko-${version}-${arch}.AppImage',
    // AppImage 的 .DirIcon 要位图，直接用 1024 PNG。
    iconFile: 'icon.png',
    linux: {},
  },
  deb: {
    electronTarget: 'deb',
    ext: '.deb',
    artifactName: 'Ginko-${version}-${arch}.deb',
    // deb 装进 hicolor 主题：矢量 SVG 进 scalable/apps，任意尺寸都由桌面环境栅格化。
    iconFile: 'icon.svg',
    linux: {
      maintainer: 'Jie Zhang <singo27@126.com>',
      vendor: 'Ginko',
      synopsis: '多身份日常浏览器',
      description:
        'Ginko 是一个日常好用的多身份浏览器：多个身份与工作区并行互不串号，外部 harness 可经 MCP 操作它的一切，数据留在本机。',
      packageCategory: 'web',
    },
    targetConfig: {
      deb: {
        depends: [
          'libgtk-3-0 | libgtk-3-0t64',
          'libnotify4',
          'libnss3',
          'libxss1',
          'libxtst6',
          'xdg-utils',
          'libatspi2.0-0 | libatspi2.0-0t64',
          'libuuid1',
          'libsecret-1-0',
          'libasound2 | libasound2t64',
          'libgbm1',
        ],
        recommends: ['libayatana-appindicator3-1 | libappindicator3-1'],
        priority: 'optional',
      },
    },
  },
}

const targetName = value('target') ?? 'appimage'
const target = TARGETS[targetName]
if (target === undefined) fail(`未知 --target：${targetName}（可选：${Object.keys(TARGETS).join(' / ')}）`)

function fail(message) {
  console.error(`[${targetName}] ${message}`)
  process.exit(1)
}

let arch
try {
  arch = resolveTargetArch({ explicit: value('arch'), hostArch: process.arch })
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}

if (electronVersion === '') fail('apps/desktop/package.json 缺少 devDependencies.electron')
let electronDist
let builderCli
try {
  builderCli = resolveElectronBuilderCli(desktopRoot)
  if (shouldUseLocalElectronDist({ targetPlatform: 'linux', targetArch: arch })) {
    electronDist = ensureElectronDist({
      desktopRoot,
      executableRelativePath: 'electron',
      log: (message) => console.log(`[${targetName}] ${message}`),
    })
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}

assertIconAssets()

if (!flag('skip-build')) {
  console.log(`[${targetName}] 构建 main / preload / probe / mcp / 壳层 ...`)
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
const stage = mkdtempSync(join(tmpdir(), 'ginko-linux-'))
console.log(`[${targetName}] version=${version} electron=${electronVersion} arch=${arch} stage=${stage}`)

try {
  // 只带运行期需要的产物：dist（去掉 sourcemap）+ 一份无依赖的 package.json
  const distStage = join(stage, 'dist')
  cpSync(distDir, distStage, {
    recursive: true,
    filter: (source) => !source.endsWith('.map'),
  })
  stageLegalFiles({ desktopRoot, stageDir: stage })
  const staged = {
    name: 'ginko',
    productName: 'Ginko',
    desktopName: 'ginko',
    version,
    description: 'Ginko — 多身份浏览器',
    author: { name: 'Jie Zhang', email: 'singo27@126.com' },
    homepage: process.env['GINKO_PACKAGE_HOMEPAGE'] || 'https://github.com/singo27/ginko',
    license: 'MPL-2.0',
    main: 'dist/electron/main.cjs',
    type: 'module',
  }
  mkdirSync(join(stage, 'build'), { recursive: true })
  for (const icon of ['icon.png', 'icon.svg']) {
    cpSync(join(desktopRoot, 'build', icon), join(stage, 'build', icon))
  }
  const extraResources = [...officialPackagesExtraResources({ desktopRoot }), trayIconExtraResource(desktopRoot)]
  if (extraResources.length > 0) {
    for (const entry of extraResources) {
      if (!existsSync(entry.from)) fail(`官方包资产路径不存在：${entry.from}`)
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
    linux: {
      target: [{ target: target.electronTarget, arch: [arch] }],
      category: 'Network;WebBrowser',
      icon: join(stage, 'build', target.iconFile),
      syncDesktopName: true,
      artifactName: target.artifactName,
      ...target.linux,
    },
    ...(target.targetConfig ?? {}),
  }
  writeFileSync(join(stage, 'package.json'), `${JSON.stringify(staged, null, 2)}\n`)
  writeFileSync(join(stage, 'electron-builder.json'), `${JSON.stringify(builderConfig, null, 2)}\n`)

  const result = spawnSync(
    process.execPath,
    [
      builderCli,
      '--linux',
      target.electronTarget,
      `--${arch}`,
      '--publish',
      'never',
      '--config',
      join(stage, 'electron-builder.json'),
    ],
    {
      cwd: stage,
      stdio: 'inherit',
      env: process.env,
    },
  )
  if (result.status !== 0) fail('electron-builder 失败')

  try {
    const unpackedResources = findUnpackedResourcesDir(join(stage, 'release'))
    verifyPackagedDesktopRuntime({
      resourcesDir: unpackedResources,
      desktopRoot,
      log: (message) => console.log(`[${targetName}] ${message}`),
    })
    verifyExtraResourcesCopied({ resourcesDir: unpackedResources, extraResources })
    verifyPackagedElectronFuses({
      targetPath: dirname(unpackedResources),
      platform: 'linux',
      executableName: 'ginko',
      log: (message) => console.log(`[${targetName}] ${message}`),
    })
  } catch (error) {
    fail(`底座 / 资源 / Fuses 产物校验失败：${error instanceof Error ? error.message : String(error)}`)
  }

  const artifacts = readdirSync(join(stage, 'release')).filter((name) => name.endsWith(target.ext))
  if (artifacts.length !== 1) fail(`预期 1 个 ${target.ext}，实际 ${artifacts.length}`)
  mkdirSync(outDir, { recursive: true })
  const artifact = artifacts[0]
  const outputPath = join(outDir, artifact)
  rmSync(outputPath, { force: true })
  copyFileSync(join(stage, 'release', artifact), outputPath)
  chmodSync(outputPath, 0o755)
  const sizeMb = Math.round((statSync(outputPath).size / 1024 / 1024) * 10) / 10

  if (targetName === 'deb') verifyDeb(outputPath, extraResources)
  else verifyAppImage(outputPath, extraResources)

  console.log(
    JSON.stringify(
      { ok: true, artifact: outputPath, version, electronVersion, arch, target: targetName, sizeMb },
      null,
      2,
    ),
  )
} finally {
  rmSync(stage, { recursive: true, force: true })
}

/**
 * deb 装得上的最低验收：控制字段齐全、目标架构一致、关键运行期文件在包里、图标与源文件一致，
 * 且解包后的 `/opt/Ginko/ginko` 二进制已完成 Electron Fuses 安全固化。
 */
function verifyDeb(file, extraResources) {
  let info
  try {
    info = execFileSync('dpkg-deb', ['-I', file], { encoding: 'utf8' })
  } catch (error) {
    fail(`dpkg-deb 无法读取产物：${error instanceof Error ? error.message : String(error)}`)
  }
  for (const field of ['Package:', 'Version:', 'Architecture:', 'Depends:', 'Maintainer:', 'Section:']) {
    if (!info.includes(field)) fail(`deb 控制字段缺失：${field}`)
  }
  const expectedDebArch = arch === 'arm64' ? 'arm64' : 'amd64'
  if (!info.includes(`Architecture: ${expectedDebArch}`)) {
    fail(`deb Architecture 与目标架构不匹配：期望 ${expectedDebArch}`)
  }
  const contents = execFileSync('dpkg-deb', ['-c', file], { encoding: 'utf8' })
  const requiredPaths = [
    '/opt/Ginko/ginko',
    '/usr/share/applications/ginko.desktop',
    '/usr/share/icons/hicolor/scalable/apps/ginko.svg',
    '/resources/app.asar',
    '/resources/app.asar.unpacked/dist/mcp/ginko-mcp.cjs',
    '/resources/app.asar.unpacked/dist/mcp/ginko-cli.cjs',
  ]
  for (const entry of extraResources) {
    if (!statSync(entry.from).isDirectory()) {
      requiredPaths.push(`/resources/${entry.to}`)
      continue
    }
    for (const name of readdirSync(entry.from)) {
      if (!name.startsWith('.')) requiredPaths.push(`/resources/${entry.to}/${name}/`)
    }
  }
  for (const required of requiredPaths) {
    if (!contents.includes(required)) fail(`deb 内容缺失：${required}`)
  }
  const verifyDir = mkdtempSync(join(tmpdir(), 'ginko-deb-verify-'))
  try {
    execFileSync('dpkg-deb', ['-x', file, verifyDir])
    const desktopEntry = join(verifyDir, 'usr/share/applications/ginko.desktop')
    if (!existsSync(desktopEntry)) fail('deb 内缺少 ginko.desktop')
    if (!readFileSync(desktopEntry, 'utf8').includes('MimeType=x-scheme-handler/ginko;')) {
      fail('deb 内 ginko.desktop 缺少 MimeType=x-scheme-handler/ginko;')
    }
    const installedIcon = join(verifyDir, 'usr/share/icons/hicolor/scalable/apps/ginko.svg')
    if (!existsSync(installedIcon)) fail('deb 内缺少图标文件')
    if (sha256(installedIcon) !== sha256(join(desktopRoot, 'build', 'icon.svg')))
      fail('deb 内图标与 build/icon.svg 不一致')
    for (const entry of extraResources) {
      if (statSync(entry.from).isDirectory()) continue
      const installed = join(verifyDir, 'opt', 'Ginko', 'resources', entry.to)
      if (!existsSync(installed)) fail(`deb 内缺少 resources/${entry.to}`)
      if (sha256(installed) !== sha256(entry.from)) fail(`deb 内 resources/${entry.to} 与源文件不一致`)
    }
    verifyPackagedElectronFuses({
      targetPath: join(verifyDir, 'opt', 'Ginko', 'ginko'),
      platform: 'linux',
      log: (message) => console.log(`[deb] ${message}`),
    })
  } finally {
    rmSync(verifyDir, { recursive: true, force: true })
  }
  console.log(info.trim())
}

/**
 * AppImage 图标以 .DirIcon 暴露；同架构构建时解开 squashfs 核对图标、app.asar、extraResources 与主二进制 Fuses。
 */
function verifyAppImage(file, extraResources) {
  if (arch !== process.arch) {
    console.log(
      `[appimage] 跨架构打包（host=${process.arch} -> target=${arch}）：已由 unpacked 阶段完成 asar 与 fuses 校验`,
    )
    return
  }
  const verifyDir = mkdtempSync(join(tmpdir(), 'ginko-appimage-verify-'))
  try {
    execFileSync(file, ['--appimage-extract', 'usr/share/icons/*'], { cwd: verifyDir, stdio: 'ignore' })
    const root = join(verifyDir, 'squashfs-root')
    const icon = readdirSync(join(root, 'usr', 'share', 'icons', 'hicolor'), { recursive: true }).find((name) =>
      String(name).endsWith('/apps/ginko.png'),
    )
    if (icon === undefined) fail('AppImage 内缺少图标文件')
    if (sha256(join(root, 'usr/share/icons/hicolor', String(icon))) !== sha256(join(desktopRoot, 'build', 'icon.png')))
      fail('AppImage 内图标与 build/icon.png 不一致')

    execFileSync(file, ['--appimage-extract', '*resources/app.asar'], { cwd: verifyDir, stdio: 'ignore' })
    const asarPath = join(root, 'resources', 'app.asar')
    const entries = listAsarEntries({ desktopRoot, asarPath })
    for (const entry of [
      'dist/electron/main.cjs',
      'dist/electron/plugin-preload.cjs',
      'dist/pages/start/index.html',
      'dist/pages/assets/start.js',
    ]) {
      if (!entries.has(entry)) fail(`AppImage 的 app.asar 内缺少 ${entry}`)
    }
    for (const entry of extraResources) {
      const isDirectory = statSync(entry.from).isDirectory()
      execFileSync(file, ['--appimage-extract', isDirectory ? `*resources/${entry.to}/*` : `*resources/${entry.to}`], {
        cwd: verifyDir,
        stdio: 'ignore',
      })
      const extracted = join(root, 'resources', entry.to)
      if (!existsSync(extracted)) fail(`AppImage 内缺少 resources/${entry.to}`)
      if (!isDirectory && sha256(extracted) !== sha256(entry.from))
        fail(`AppImage 内 resources/${entry.to} 与源文件不一致`)
    }
    execFileSync(file, ['--appimage-extract', 'ginko'], { cwd: verifyDir, stdio: 'ignore' })
    verifyPackagedElectronFuses({
      targetPath: join(root, 'ginko'),
      platform: 'linux',
      log: (message) => console.log(`[appimage] ${message}`),
    })
    console.log('[appimage] 产物内原生依赖、Fuses 与 asar 内容校验通过')
  } finally {
    rmSync(verifyDir, { recursive: true, force: true })
  }
}

/** 打包前校验图标资产：缺文件、非法格式、过小的图一律拒绝打包。 */
function assertIconAssets() {
  const pngPath = join(desktopRoot, 'build', 'icon.png')
  const svgPath = join(desktopRoot, 'build', 'icon.svg')
  for (const [name, file] of [
    ['icon.png', pngPath],
    ['icon.svg', svgPath],
  ]) {
    if (!existsSync(file)) fail(`缺少 build/${name}：图标资产不完整，拒绝打包`)
  }
  const png = readFileSync(pngPath)
  if (png.subarray(1, 4).toString('latin1') !== 'PNG') fail('build/icon.png 不是合法 PNG，拒绝打包')
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  if (width !== height || width < 512) fail(`build/icon.png 必须是 ≥512 的正方形，实际 ${width}x${height}`)
  if (!/<svg[\s>]/.test(readFileSync(svgPath, 'utf8'))) fail('build/icon.svg 不是合法 SVG，拒绝打包')
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}
