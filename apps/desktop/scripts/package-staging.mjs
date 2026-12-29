#!/usr/bin/env node
/**
 * 安装包 staging 共享模块（package-linux / package-mac / package-win 共用）。
 *
 * 纯净底座打包口径（决策 0064 / 0066）：
 * - main / preload / shield / plugin-preload / probe / 壳层 / 内置页面均由 `scripts/build.mjs`
 *   构建为零裸外部依赖的自包含产物，底座 staging 零 `node_modules`（零第三方原生绑定）；
 * - 随 `app.asar` 一并打入根目录 `LICENSE`（MPL-2.0）与 `THIRD_PARTY_NOTICES.txt`（内联 MIT 依赖归属）；
 * - `dist/mcp/{ginko-mcp,ginko-cli}.cjs` 经 `asarUnpack: ['dist/mcp/**']` 解包成真实文件供外部 harness 调用；
 * - 托盘图标经 `extraResources` 打入 `<resources>/`；
 * - 统一管理 `--arch x64|arm64` 架构解析、跨架构本机 `electronDist` 守卫，以及 macOS Developer ID / 公证
 *   与 Windows Authenticode 条件签名配置（未配置凭证时干净回退至无证书 / ad-hoc 流程）。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'

export const THIRD_PARTY_NOTICES = `Ginko Browser Core — Third-Party Open-Source Notices
=====================================================

Ginko is licensed under the Mozilla Public License 2.0 (see LICENSE).
Bundled runtime artifacts incorporate the following MIT / BSD-3-Clause licensed works:

1. Vue.js & Pinia
   Copyright (c) 2013-present Yuxi (Evan You) and Vue/Pinia contributors
   License: MIT (https://github.com/vuejs/core, https://github.com/vuejs/pinia)

2. js-yaml
   Copyright (c) 2011-2015 Vitaly Puzrin
   License: MIT (https://github.com/nodeca/js-yaml)

3. Ajv (Another JSON Schema Validator)
   Copyright (c) 2015-2021 Evgeny Poberezkin
   License: MIT (https://github.com/ajv-validator/ajv)

4. tldts
   Copyright (c) 2017 Thomas Parisot, 2018 Rémi Berson
   License: MIT (https://github.com/remusao/tldts)

5. jpeg-js
   Copyright (c) 2014, Eugene Ware
   License: BSD-3-Clause (https://github.com/eugeneware/jpeg-js)

6. Electron & Chromium
   Copyright (c) Electron contributors & The Chromium Authors
   License: MIT / BSD-3-Clause
`

export const SUPPORTED_PACKAGE_ARCHES = Object.freeze(['x64', 'arm64'])

/**
 * macOS Hardened Runtime（`codesign --options runtime`）最小必需 V8 JIT 权限声明：
 * 不授予 `allow-dyld-environment-variables` 或 `disable-library-validation`，与 Electron Fuses 纵深联动。
 */
export const MAC_HARDENED_RUNTIME_ENTITLEMENTS_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
</dict>
</plist>
`

/**
 * 解析并校验 `--arch` 参数（仅允许 `x64` 或 `arm64`）。
 *
 * @param {{ explicit?: string; hostArch?: string; defaultArch?: 'x64' | 'arm64' }} [options]
 * @returns {'x64' | 'arm64'}
 */
export function resolveTargetArch({ explicit, hostArch = process.arch, defaultArch } = {}) {
  if (explicit !== undefined) {
    const normalized = String(explicit).trim().toLowerCase()
    if (normalized === 'x64' || normalized === 'arm64') {
      return normalized
    }
    throw new Error(`不支持的 --arch 参数："${explicit}"（仅支持 ${SUPPORTED_PACKAGE_ARCHES.join(' / ')}）`)
  }
  if (defaultArch === 'x64' || defaultArch === 'arm64') {
    return defaultArch
  }
  return hostArch === 'arm64' ? 'arm64' : 'x64'
}

/**
 * 仅当构建机 OS 与架构均与目标完全一致时，才可安全复用 `node_modules/electron/dist`；
 * 跨架构（如在 arm64 macOS Runner 打 `x64` dmg）或跨平台打包必须交由 `electron-builder` 下载目标架构发行版。
 *
 * @param {{
 *   targetPlatform: NodeJS.Platform
 *   targetArch: 'x64' | 'arm64'
 *   hostPlatform?: NodeJS.Platform
 *   hostArch?: string
 * }} options
 * @returns {boolean}
 */
export function shouldUseLocalElectronDist({
  targetPlatform,
  targetArch,
  hostPlatform = process.platform,
  hostArch = process.arch,
}) {
  return hostPlatform === targetPlatform && hostArch === targetArch
}

/**
 * 解析 macOS 代码签名与公证策略：
 * - 当 `APPLE_DEVELOPER_ID_APPLICATION` 与完整公证凭据（`APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`，
 *   或 `APPLE_API_KEY` / `APPLE_API_KEY_PATH` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER`）齐全时，启用 Developer ID
 *   Hardened Runtime 签名 + `notarytool` 公证 + `stapler` 装订；
 * - 若显式设置 `APPLE_DEVELOPER_ID_APPLICATION` + `APPLE_SKIP_NOTARIZATION=1`，允许仅做 Developer ID 签名；
 * - 若公证环境变量只配了一半，显式报错防 CI 秘钥漏配被静默吞掉；
 * - 完全未配置 `APPLE_DEVELOPER_ID_APPLICATION` 时，干净回退至 `codesign --force --deep --sign -` ad-hoc 深度封签。
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveMacSigningConfig(env = process.env) {
  const developerId = (env.APPLE_DEVELOPER_ID_APPLICATION ?? '').trim()
  if (developerId === '') {
    return {
      mode: /** @type {'adhoc'} */ ('adhoc'),
      identity: '-',
      hardenedRuntime: false,
      notarize: null,
    }
  }

  const apiKey = (env.APPLE_API_KEY ?? env.APPLE_API_KEY_PATH ?? '').trim()
  const apiKeyId = (env.APPLE_API_KEY_ID ?? '').trim()
  const apiIssuer = (env.APPLE_API_ISSUER ?? '').trim()
  const appleId = (env.APPLE_ID ?? '').trim()
  const applePassword = (env.APPLE_APP_SPECIFIC_PASSWORD ?? '').trim()
  const teamId = (env.APPLE_TEAM_ID ?? '').trim()
  const skipNotarization = (env.APPLE_SKIP_NOTARIZATION ?? '').trim() === '1'

  if (apiKey !== '' && apiKeyId !== '' && apiIssuer !== '') {
    return {
      mode: /** @type {'developer-id'} */ ('developer-id'),
      identity: developerId,
      hardenedRuntime: true,
      notarize: {
        authMode: /** @type {'api-key'} */ ('api-key'),
        apiKey,
        keyId: apiKeyId,
        issuer: apiIssuer,
      },
    }
  }

  if (appleId !== '' && applePassword !== '' && teamId !== '') {
    return {
      mode: /** @type {'developer-id'} */ ('developer-id'),
      identity: developerId,
      hardenedRuntime: true,
      notarize: {
        authMode: /** @type {'apple-id'} */ ('apple-id'),
        appleId,
        password: applePassword,
        teamId,
      },
    }
  }

  if (skipNotarization) {
    return {
      mode: /** @type {'developer-id'} */ ('developer-id'),
      identity: developerId,
      hardenedRuntime: true,
      notarize: null,
    }
  }

  throw new Error(
    '已设置 APPLE_DEVELOPER_ID_APPLICATION，但缺少完整的 Apple 公证凭据：请同时配置 ' +
      '(APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID) 或 ' +
      '(APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER)，或显式设置 APPLE_SKIP_NOTARIZATION=1',
  )
}

/**
 * 组装 `xcrun notarytool submit --wait` 参数数组。
 *
 * @param {string} artifactPath
 * @param {{
 *   authMode: 'api-key'
 *   keyPath: string
 *   keyId: string
 *   issuer: string
 * } | {
 *   authMode: 'apple-id'
 *   appleId: string
 *   password: string
 *   teamId: string
 * }} notarize
 * @returns {string[]}
 */
export function buildNotarytoolSubmitArgs(artifactPath, notarize) {
  if (notarize.authMode === 'api-key') {
    return [
      'notarytool',
      'submit',
      artifactPath,
      '--key',
      notarize.keyPath,
      '--key-id',
      notarize.keyId,
      '--issuer',
      notarize.issuer,
      '--wait',
    ]
  }
  return [
    'notarytool',
    'submit',
    artifactPath,
    '--apple-id',
    notarize.appleId,
    '--password',
    notarize.password,
    '--team-id',
    notarize.teamId,
    '--wait',
  ]
}

/**
 * 解析 Windows Authenticode 可选代码签名配置：
 * - 当 `WIN_CSC_LINK` 或 `CSC_LINK` 非空时，开启 SHA-256 Authenticode 签名并透传密码；
 * - 未配置或为空串（如 GitHub Actions 未配 Secret 时的 `""`）时，剥离空白 `CSC_*` / `WIN_CSC_*`
 *   环境变量并关闭 `signExecutable` 与证书自动探测，干净回退至无签名打包。
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveWindowsSigningConfig(env = process.env) {
  const winCscLink = (env.WIN_CSC_LINK ?? '').trim()
  const cscLink = (env.CSC_LINK ?? '').trim()
  const effectiveLink = winCscLink || cscLink
  const cleanEnv = { ...env }
  delete cleanEnv.CSC_LINK
  delete cleanEnv.WIN_CSC_LINK
  delete cleanEnv.CSC_KEY_PASSWORD
  delete cleanEnv.WIN_CSC_KEY_PASSWORD

  if (effectiveLink === '') {
    return {
      enabled: false,
      source: null,
      signExecutable: false,
      signtoolOptions: null,
      builderEnv: {
        ...cleanEnv,
        CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      },
    }
  }

  const source =
    winCscLink !== '' ? /** @type {'WIN_CSC_LINK'} */ ('WIN_CSC_LINK') : /** @type {'CSC_LINK'} */ ('CSC_LINK')
  const password =
    source === 'WIN_CSC_LINK'
      ? (env.WIN_CSC_KEY_PASSWORD ?? env.CSC_KEY_PASSWORD ?? '')
      : (env.CSC_KEY_PASSWORD ?? env.WIN_CSC_KEY_PASSWORD ?? '')

  /** @type {NodeJS.ProcessEnv} */
  const builderEnv = {
    ...cleanEnv,
    CSC_LINK: effectiveLink,
    WIN_CSC_LINK: effectiveLink,
    ...(password !== '' ? { CSC_KEY_PASSWORD: password, WIN_CSC_KEY_PASSWORD: password } : {}),
  }

  return {
    enabled: true,
    source,
    signExecutable: true,
    signtoolOptions: {
      signingHashAlgorithms: /** @type {Array<'sha256'>} */ (['sha256']),
    },
    builderEnv,
  }
}

/**
 * 解析 electron-builder 的 Node CLI 入口，避免 Windows 下直接 spawn `.bin/electron-builder` 失败。
 *
 * @param {string} desktopRoot
 * @returns {string}
 */
export function resolveElectronBuilderCli(desktopRoot) {
  const resolvedRoot = resolve(desktopRoot)
  const require = createRequire(join(resolvedRoot, 'package.json'))
  try {
    return require.resolve('electron-builder/cli.js')
  } catch {
    throw new Error('缺少 electron-builder，请先运行：pnpm --filter @ginko/desktop add -D electron-builder')
  }
}

/**
 * 确保当前平台的本机 Electron 发行版已落盘（Electron 45 不再在 postinstall 下载二进制，
 * 全新 Runner / 新克隆环境首次打包需主动触发 `electron/install.js`）。
 *
 * @param {{ desktopRoot: string; executableRelativePath: string; log?: (message: string) => void }} options
 * @returns {string}
 */
export function ensureElectronDist({ desktopRoot, executableRelativePath, log = defaultLog }) {
  const resolvedRoot = resolve(desktopRoot)
  const electronDist = join(resolvedRoot, 'node_modules', 'electron', 'dist')
  const executablePath = join(electronDist, executableRelativePath)
  if (existsSync(executablePath)) return electronDist

  const require = createRequire(join(resolvedRoot, 'package.json'))
  let installScript
  try {
    installScript = require.resolve('electron/install.js')
  } catch {
    throw new Error(`找不到 electron/install.js 且本机 Electron 发行版缺失：${electronDist}`)
  }

  log('[打包] 未检测到本机 Electron 二进制，正在运行 electron/install.js 下载...')
  const installEnv = { ...process.env }
  delete installEnv.ELECTRON_OVERRIDE_DIST_PATH
  const installed = spawnSync(process.execPath, [installScript], {
    cwd: resolvedRoot,
    stdio: 'inherit',
    env: installEnv,
  })
  if (installed.status !== 0 || !existsSync(executablePath)) {
    throw new Error(`下载本机 Electron 发行版失败：${executablePath}`)
  }
  return electronDist
}

/**
 * 将仓库根 `LICENSE`（MPL-2.0）与内联第三方依赖版权声明写入 staging 目录，满足 MPL-2.0 §3.2 与 MIT 二进制分发要求。
 *
 * @param {{ desktopRoot: string; stageDir: string }} options
 */
export function stageLegalFiles({ desktopRoot, stageDir }) {
  const repoLicense = resolve(desktopRoot, '..', '..', 'LICENSE')
  if (!existsSync(repoLicense)) {
    throw new Error(`找不到仓库根许可证文件：${repoLicense}`)
  }
  copyFileSync(repoLicense, join(stageDir, 'LICENSE'))
  writeFileSync(join(stageDir, 'THIRD_PARTY_NOTICES.txt'), THIRD_PARTY_NOTICES, 'utf8')
}

/**
 * 官方平台包资产（`0064` 纯净底座零内置）：
 * 桌面安装包不再打入任何内置平台包，全部按需经托管签名商店安装。
 * 保留空导出以兼容各平台打包脚本组合，若误存在 `apps/desktop/packages/` 则直接失败阻断。
 *
 * @param {{ desktopRoot: string; log?: (message: string) => void }} options
 * @returns {Array<{ from: string; to: string }>}
 */
export function officialPackagesExtraResources({ desktopRoot, log = defaultLog }) {
  const source = join(resolve(desktopRoot), 'packages')
  if (existsSync(source)) {
    throw new Error('apps/desktop/packages 不得存在（0064 纯净底座零内置，插件须通过签名商店按需分发）')
  }
  log('[打包] 纯净底座零内置平台包（决策 0064：平台包由签名托管商店按需安装）')
  return []
}

/** 托盘图标必须走 extraResources：asar 内 nativeImage 读不到。 */
export function trayIconExtraResource(desktopRoot) {
  return { from: join(resolve(desktopRoot), 'build', 'tray-icon.png'), to: 'tray-icon.png' }
}

/**
 * 找到 electron-builder 生成的 `*-unpacked` 目录里的 `resources/`（Linux / Windows 布局）。
 * @param {string} releaseDir
 */
export function findUnpackedResourcesDir(releaseDir) {
  if (!existsSync(releaseDir)) {
    throw new Error(`electron-builder 未产出 ${releaseDir}：无法校验 asarUnpack 结果`)
  }
  for (const entry of readdirSync(releaseDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('-unpacked')) continue
    const resources = join(releaseDir, entry.name, 'resources')
    if (existsSync(join(resources, 'app.asar'))) return resources
  }
  throw new Error(`在 ${releaseDir} 下找不到 *-unpacked/resources/app.asar：无法校验 asarUnpack 结果`)
}

/**
 * 校验 electron-builder `extraResources` 真把资产复制进产物 resources。
 *
 * @param {{ resourcesDir: string; extraResources: ReadonlyArray<{ from: string; to: string }>; log?: (message: string) => void }} options
 */
export function verifyExtraResourcesCopied({ resourcesDir, extraResources, log = defaultLog }) {
  if (extraResources.length === 0) return
  for (const entry of extraResources) {
    const destination = join(resourcesDir, entry.to)
    if (!existsSync(destination)) {
      throw new Error(`extraResources 未复制：${entry.from} → resources/${entry.to}`)
    }
    const sourceStat = statSync(entry.from)
    if (!sourceStat.isDirectory()) {
      const destinationStat = statSync(destination)
      if (!destinationStat.isFile() || destinationStat.size !== sourceStat.size) {
        throw new Error(`extraResources 文件与来源不一致：resources/${entry.to}（来源 ${entry.from}）`)
      }
      log(`[打包] extraResources 已进产物：resources/${entry.to}`)
      continue
    }
    const expected = readdirSync(entry.from)
      .filter((name) => !name.startsWith('.'))
      .sort()
    const actual = readdirSync(destination)
      .filter((name) => !name.startsWith('.'))
      .sort()
    for (const name of expected) {
      if (!existsSync(join(destination, name))) {
        throw new Error(`官方包资产缺失：resources/${entry.to}/${name}（来源 ${join(entry.from, name)}）`)
      }
    }
    const unexpected = actual.filter((name) => !expected.includes(name))
    if (unexpected.length > 0) {
      throw new Error(`产物里出现来源没有的官方包项：${unexpected.join('、')}（resources/${entry.to}）`)
    }
    log(`[打包] 官方包资产已进产物：resources/${entry.to}`)
  }
}

/** 生产打包态 `dist/electron/main.cjs` 严禁残留的自测与 E2E 人机桥标识符（`__GINKO_SELF_TEST_BUILD__=false` 必剔除）。 */
export const FORBIDDEN_PACKAGED_MAIN_MARKERS = Object.freeze([
  'GINKO_E2E_HUMAN_BRIDGE_FILE',
  'startE2eHumanBridge',
  'x-ginko-e2e-secret',
  'GINKO_SELF_TEST_PHASE',
  'SELF_TEST_PLUGIN_ENTRY',
  'runSelfTest',
])

/**
 * 断言生产打包态 `main.cjs` 已通过 `GINKO_PACKAGED_BUILD=1` 彻底剔除自测与 E2E 人机桥代码。
 *
 * @param {string} mainSource
 * @param {string} [label]
 */
export function assertStrippedPackagedMainBundle(mainSource, label = 'dist/electron/main.cjs') {
  const hits = FORBIDDEN_PACKAGED_MAIN_MARKERS.filter((marker) => mainSource.includes(marker))
  if (hits.length > 0) {
    throw new Error(
      `${label} 仍残留非生产自测/E2E 代码标识符（${hits.join(', ')}）：请确认打包前以 GINKO_PACKAGED_BUILD=1 构建 main.cjs`,
    )
  }
}

/**
 * 打包后校验（失败即抛错、打包脚本非零退出）：校验 `app.asar` 内核心单文件产物（含 `plugin-preload.cjs`）、
 * `main.cjs` 已剥离自测/E2E 代码，以及 `app.asar.unpacked/dist/mcp/*` 薄桥齐全。
 *
 * @param {{ resourcesDir: string; desktopRoot: string; log?: (message: string) => void }} options
 */
export function verifyPackagedDesktopRuntime({ resourcesDir, desktopRoot, log = defaultLog }) {
  const asarPath = join(resourcesDir, 'app.asar')
  const unpackedRoot = join(resourcesDir, 'app.asar.unpacked')
  if (!existsSync(asarPath)) throw new Error(`产物缺少 ${asarPath}`)

  const asar = loadAsarApi(desktopRoot)
  const listed = new Set(asar.listPackage(asarPath).map((entry) => entry.replace(/\\/g, '/').replace(/^\/+/, '')))
  const asarRequired = [
    'dist/electron/main.cjs',
    'dist/electron/preload.cjs',
    'dist/electron/shield.cjs',
    'dist/electron/plugin-preload.cjs',
    'dist/electron/probe.cjs',
    'dist/shell/index.html',
    'dist/shell/overlay.html',
    'dist/pages/start/index.html',
    'dist/pages/error/index.html',
    'dist/pages/proxy-blocked/index.html',
    'dist/pages/crash/index.html',
    'dist/pages/assets/start.js',
  ]
  for (const file of asarRequired) {
    if (!listed.has(file)) {
      throw new Error(`app.asar 内缺少 ${file}：底座构建产物未进包（检查 files / asar 配置）`)
    }
  }

  // @electron/asar 的 searchNodeFromDirectory 按 path.sep 分段；Windows 传正斜杠会找不到多级目录内文件。
  const packagedMainSource = asar.extractFile(asarPath, join('dist', 'electron', 'main.cjs')).toString('utf8')
  assertStrippedPackagedMainBundle(packagedMainSource, 'app.asar/dist/electron/main.cjs')

  const unpackedRequired = [
    join(unpackedRoot, 'dist', 'mcp', 'ginko-mcp.cjs'),
    join(unpackedRoot, 'dist', 'mcp', 'ginko-cli.cjs'),
    join(unpackedRoot, 'dist', 'electron', 'socks5-loopback-worker.cjs'),
    join(unpackedRoot, 'dist', 'electron', 'chrome-passwords-worker.cjs'),
    join(unpackedRoot, 'dist', 'electron', 'chrome-history-worker.cjs'),
    join(unpackedRoot, 'dist', 'electron', 'image-codec-worker.cjs'),
  ]
  for (const file of unpackedRequired) {
    if (!existsSync(file)) {
      throw new Error(
        `app.asar.unpacked 下缺少 ${relative(resourcesDir, file)}：electron-builder 未按 asarUnpack 解包 MCP 薄桥`,
      )
    }
  }

  log(
    '[打包] 产物校验通过：dist/electron/{main,preload,shield,plugin-preload,probe}.cjs 在 app.asar 内且已剥离自测代码；dist/mcp/** 在 app.asar.unpacked',
  )
}

/**
 * 列出 asar 内条目（打包脚本对最终 AppImage 里的 app.asar 复核时复用）。
 * @param {{ desktopRoot: string; asarPath: string }} options
 * @returns {Set<string>}
 */
export function listAsarEntries({ desktopRoot, asarPath }) {
  if (!existsSync(asarPath)) throw new Error(`找不到 asar：${asarPath}`)
  return new Set(
    loadAsarApi(desktopRoot)
      .listPackage(asarPath)
      .map((entry) => entry.replace(/\\/g, '/').replace(/^\/+/, '')),
  )
}

/** 从某个 package.json 位置解析依赖包目录并 realpath（处理 pnpm 虚拟仓库符号链接）。 */
function resolvePackageDir(parentPackageJson, packageName) {
  const require = createRequire(parentPackageJson)
  try {
    const pkgJsonPath = require.resolve(`${packageName}/package.json`)
    JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    return realpathSync(dirname(pkgJsonPath))
  } catch (error) {
    throw new Error(
      `无法从 ${dirname(parentPackageJson)} 解析 ${packageName}：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * 解析 electron-builder 依赖树里的 @electron/asar（打包脚本不额外声明依赖）。
 */
function loadAsarApi(desktopRoot) {
  const electronBuilderDir = join(resolve(desktopRoot), 'node_modules', 'electron-builder')
  if (!existsSync(electronBuilderDir)) {
    throw new Error('缺少 electron-builder：无法校验 asar 内容（先在 apps/desktop 装好 electron-builder）')
  }
  try {
    const appBuilderLibDir = resolvePackageDir(
      join(realpathSync(electronBuilderDir), 'package.json'),
      'app-builder-lib',
    )
    const require = createRequire(join(appBuilderLibDir, 'package.json'))
    const asar = require('@electron/asar')
    if (typeof asar.listPackage !== 'function' || typeof asar.extractFile !== 'function') {
      throw new Error('@electron/asar 缺少 listPackage() / extractFile()')
    }
    return asar
  } catch (error) {
    throw new Error(
      '无法加载 @electron/asar（electron-builder 安装不完整？）：' +
        `${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function defaultLog(message) {
  console.log(message)
}
