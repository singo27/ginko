#!/usr/bin/env node
/**
 * 安装包 staging 共享模块（package-linux / package-mac / package-win 共用）。
 *
 * 纯净底座打包口径（决策 0064 / 0066）：
 * - main / preload / shield / plugin-preload / probe / 壳层 / 内置页面均由 `scripts/build.mjs`
 *   构建为零裸外部依赖的自包含产物，底座 staging 零 `node_modules`（零第三方原生绑定）；
 * - 随 `app.asar` 一并打入根目录 `LICENSE`（MPL-2.0）与 `THIRD_PARTY_NOTICES.txt`（内联 MIT 依赖归属）；
 * - `dist/mcp/{ginko-mcp,ginko-cli}.cjs` 经 `asarUnpack: ['dist/mcp/**']` 解包成真实文件供外部 harness 调用；
 * - 托盘图标经 `extraResources` 打入 `<resources>/`。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'

const THIRD_PARTY_NOTICES = `Ginko Browser Core — Third-Party Open-Source Notices
=====================================================

Ginko is licensed under the Mozilla Public License 2.0 (see LICENSE).
Bundled runtime artifacts incorporate the following MIT-licensed works:

1. Cordis & Cosmokit (packages/cordis)
   Copyright (c) 2021-present Shigma
   License: MIT (https://github.com/cordisjs/cordis)

2. Standard Schema (@standard-schema/spec)
   Copyright (c) 2024 Colin McDonnell, Fabian Hiller, David Blass
   License: MIT (https://github.com/standard-schema/standard-schema)

3. Vue.js & Pinia
   Copyright (c) 2013-present Yuxi (Evan) You and Vue/Pinia contributors
   License: MIT (https://github.com/vuejs/core, https://github.com/vuejs/pinia)

4. js-yaml
   Copyright (c) 2011-2015 Vitaly Puzrin
   License: MIT (https://github.com/nodeca/js-yaml)

5. Electron & Chromium
   Copyright (c) Electron contributors & The Chromium Authors
   License: MIT / BSD-3-Clause
`

/**
 * 解析 electron-builder 的 Node CLI 入口，避免 Windows 下直接 spawn `.bin/electron-builder` 失败。
 *
 * @param {string} desktopRoot
 * @returns {string}
 */
export function resolveElectronBuilderCli(desktopRoot) {
  const require = createRequire(join(desktopRoot, 'package.json'))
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
  const electronDist = join(desktopRoot, 'node_modules', 'electron', 'dist')
  const executablePath = join(electronDist, executableRelativePath)
  if (existsSync(executablePath)) return electronDist

  const require = createRequire(join(desktopRoot, 'package.json'))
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
    cwd: desktopRoot,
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
  const source = join(desktopRoot, 'packages')
  if (existsSync(source)) {
    throw new Error('apps/desktop/packages 不得存在（0064 纯净底座零内置，插件须通过签名商店按需分发）')
  }
  log('[打包] 纯净底座零内置平台包（决策 0064：平台包由签名托管商店按需安装）')
  return []
}

/** 托盘图标必须走 extraResources：asar 内 nativeImage 读不到。 */
export function trayIconExtraResource(desktopRoot) {
  return { from: join(desktopRoot, 'build', 'tray-icon.png'), to: 'tray-icon.png' }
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

/**
 * 打包后校验（失败即抛错、打包脚本非零退出）：校验 `app.asar` 内核心单文件产物（含 `plugin-preload.cjs`）
 * 与 `app.asar.unpacked/dist/mcp/*` 薄桥齐全。
 *
 * @param {{ resourcesDir: string; desktopRoot: string; log?: (message: string) => void }} options
 */
export function verifyPackagedDesktopRuntime({ resourcesDir, desktopRoot, log = defaultLog }) {
  const asarPath = join(resourcesDir, 'app.asar')
  const unpackedRoot = join(resourcesDir, 'app.asar.unpacked')
  if (!existsSync(asarPath)) throw new Error(`产物缺少 ${asarPath}`)

  const listed = listAsarEntries({ desktopRoot, asarPath })
  const asarRequired = [
    'dist/electron/main.cjs',
    'dist/electron/preload.cjs',
    'dist/electron/shield.cjs',
    'dist/electron/plugin-preload.cjs',
    'dist/electron/probe.cjs',
    'dist/shell/index.html',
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

  const unpackedRequired = [
    join(unpackedRoot, 'dist', 'mcp', 'ginko-mcp.cjs'),
    join(unpackedRoot, 'dist', 'mcp', 'ginko-cli.cjs'),
  ]
  for (const file of unpackedRequired) {
    if (!existsSync(file)) {
      throw new Error(
        `app.asar.unpacked 下缺少 ${relative(resourcesDir, file)}：electron-builder 未按 asarUnpack 解包 MCP 薄桥`,
      )
    }
  }

  log(
    '[打包] 产物校验通过：dist/electron/{main,preload,shield,plugin-preload,probe}.cjs 在 app.asar 内；dist/mcp/** 在 app.asar.unpacked',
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
  const electronBuilderDir = join(desktopRoot, 'node_modules', 'electron-builder')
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
    if (typeof asar.listPackage !== 'function') throw new Error('@electron/asar 缺少 listPackage()')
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
