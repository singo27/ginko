#!/usr/bin/env node
/**
 * 零外部依赖的 Electron Fuse V1 二进制固化与校验器。
 *
 * 在各平台安装包签名 / 封装前（macOS `codesign` 前、Linux AppImage/deb 与 Windows Authenticode/NSIS 前）
 * 直接定位已打包 Electron 二进制内的标准 Fuse V1 sentinel（`dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX`），
 * 翻转并锁死关键安全位：
 * - `RunAsNode` = ON (`1`)：保留 `ELECTRON_RUN_AS_NODE=1` 供 `ginko` CLI 与平台包伴生子进程复用宿主运行时；
 * - `EnableCookieEncryption` = ON (`1`)：启用 OS Keychain / DPAPI Chromium Cookie 落盘加密；
 * - `EnableNodeOptionsEnvironmentVariable` = OFF (`0`)：阻断本机通过 `NODE_OPTIONS` 向已签名二进制注入代码；
 * - `EnableNodeCliInspectArguments` = OFF (`0`)：阻断 `--inspect` / `--inspect-brk` 调试端口注入（配合 I12）；
 * - `OnlyLoadAppFromAsar` = ON (`1`)：强制仅从 `app.asar` 加载应用主入口，阻断 `resources/app` 目录劫持。
 */
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const ELECTRON_FUSE_SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'
export const ELECTRON_FUSE_VERSION_V1 = 1

const SENTINEL_BYTES = Buffer.from(ELECTRON_FUSE_SENTINEL, 'utf8')
const MIN_FUSE_WIRE_LENGTH = 6
const MAX_FUSE_WIRE_LENGTH = 64

export const FuseState = Object.freeze({
  DISABLE: 0x30, // '0'
  ENABLE: 0x31, // '1'
  REMOVED: 0x72, // 'r'
  INHERIT: 0x90, // 144
})

export const FuseV1Index = Object.freeze({
  RunAsNode: 0,
  EnableCookieEncryption: 1,
  EnableNodeOptionsEnvironmentVariable: 2,
  EnableNodeCliInspectArguments: 3,
  EnableEmbeddedAsarIntegrityValidation: 4,
  OnlyLoadAppFromAsar: 5,
  LoadBrowserProcessSpecificV8Snapshot: 6,
  GrantFileProtocolExtraPrivileges: 7,
  WasmTrapHandlers: 8,
})

const INDEX_TO_FUSE_NAME = new Map(Object.entries(FuseV1Index).map(([name, index]) => [index, name]))

/** Ginko 桌面端生产安装包默认安全 Fuses 基线。 */
export const GINKO_SECURITY_FUSES = Object.freeze({
  RunAsNode: true,
  EnableCookieEncryption: true,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  OnlyLoadAppFromAsar: true,
})

function isValidWireByte(byte) {
  return (
    byte === FuseState.DISABLE || byte === FuseState.ENABLE || byte === FuseState.REMOVED || byte === FuseState.INHERIT
  )
}

function decodeWireByte(byte) {
  if (byte === FuseState.ENABLE) return true
  if (byte === FuseState.DISABLE) return false
  if (byte === FuseState.REMOVED) return 'removed'
  if (byte === FuseState.INHERIT) return 'inherit'
  throw new Error(`非法 Fuse 状态字节：0x${byte.toString(16)}`)
}

function wireByteToChar(byte) {
  if (byte === FuseState.ENABLE) return '1'
  if (byte === FuseState.DISABLE) return '0'
  if (byte === FuseState.REMOVED) return 'r'
  if (byte === FuseState.INHERIT) return 'i'
  return '?'
}

/**
 * 在二进制 Buffer 中严格定位唯一合法的 Electron Fuse V1 wire 区段。
 * 缺失 sentinel、出现多个 sentinel、版本非 V1、长度越界或状态字节损坏一律拒绝并抛错。
 *
 * @param {Buffer} buffer
 * @returns {{ sentinelOffset: number; version: number; wireOffset: number; wireLength: number }}
 */
export function locateFuseV1Sentinel(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError('locateFuseV1Sentinel 需要传入 Node Buffer')
  }
  const firstOffset = buffer.indexOf(SENTINEL_BYTES)
  if (firstOffset < 0) {
    throw new Error(`未在目标二进制中找到 Electron Fuse V1 sentinel（${ELECTRON_FUSE_SENTINEL}）`)
  }
  const secondOffset = buffer.indexOf(SENTINEL_BYTES, firstOffset + 1)
  if (secondOffset >= 0) {
    throw new Error(
      `检测到多个 Electron Fuse V1 sentinel（offset=${firstOffset}, second=${secondOffset}），拒绝在歧义映像上盲改`,
    )
  }

  const headerOffset = firstOffset + SENTINEL_BYTES.length
  if (headerOffset + 2 > buffer.length) {
    throw new Error(`Electron Fuse V1 头部被截断（sentinelOffset=${firstOffset}, length=${buffer.length}）`)
  }

  const version = buffer[headerOffset]
  if (version !== ELECTRON_FUSE_VERSION_V1) {
    throw new Error(`不支持或已损坏的 Electron Fuse 版本：期望 ${ELECTRON_FUSE_VERSION_V1}，实际 ${String(version)}`)
  }

  const wireLength = buffer[headerOffset + 1]
  const wireOffset = headerOffset + 2
  if (
    wireLength === undefined ||
    wireLength < MIN_FUSE_WIRE_LENGTH ||
    wireLength > MAX_FUSE_WIRE_LENGTH ||
    wireOffset + wireLength > buffer.length
  ) {
    throw new Error(
      `非法或被截断的 Electron Fuse V1 wire 长度：wireLength=${String(wireLength)}（buffer=${buffer.length}）`,
    )
  }

  for (let i = 0; i < wireLength; i += 1) {
    const byte = buffer[wireOffset + i]
    if (byte === undefined || !isValidWireByte(byte)) {
      throw new Error(
        `Electron Fuse V1 wire 第 ${i} 位存在损坏状态字节：0x${(byte ?? 0).toString(16).padStart(2, '0')}`,
      )
    }
  }

  return { sentinelOffset: firstOffset, version, wireOffset, wireLength }
}

/**
 * 读取二进制 Buffer 当前的 Electron Fuse V1 状态快照。
 *
 * @param {Buffer} buffer
 */
export function readFuseV1State(buffer) {
  const located = locateFuseV1Sentinel(buffer)
  /** @type {Record<string, boolean | 'removed' | 'inherit'>} */
  const fuses = {}
  let rawWire = ''
  for (let i = 0; i < located.wireLength; i += 1) {
    const byte = buffer[located.wireOffset + i]
    rawWire += wireByteToChar(byte)
    const knownName = INDEX_TO_FUSE_NAME.get(i)
    if (knownName !== undefined) {
      fuses[knownName] = decodeWireByte(byte)
    }
  }
  return {
    ...located,
    rawWire,
    fuses,
  }
}

function validateFuseOverrides(fuseOverrides, wireLength) {
  if (fuseOverrides === null || typeof fuseOverrides !== 'object' || Array.isArray(fuseOverrides)) {
    throw new TypeError('fuse 配置必须是非空对象')
  }
  const entries = Object.entries(fuseOverrides)
  if (entries.length === 0) {
    throw new Error('fuse 配置不能为空')
  }
  /** @type {Array<{ name: string; index: number; enabled: boolean }>} */
  const normalized = []
  for (const [name, enabled] of entries) {
    if (!Object.hasOwn(FuseV1Index, name)) {
      throw new Error(`未知的 Electron Fuse V1 选项：${name}`)
    }
    if (typeof enabled !== 'boolean') {
      throw new TypeError(`Electron Fuse "${name}" 的目标值必须是 boolean，实际为 ${typeof enabled}`)
    }
    const index = FuseV1Index[/** @type {keyof typeof FuseV1Index} */ (name)]
    if (index >= wireLength) {
      throw new Error(`当前 Electron 二进制 wireLength=${wireLength} 不支持配置索引为 ${index} 的 Fuse "${name}"`)
    }
    normalized.push({ name, index, enabled })
  }
  return normalized
}

/**
 * 校验二进制 Buffer 中的 Electron Fuse V1 状态是否已严格匹配期望值。
 *
 * @param {Buffer} buffer
 * @param {Record<string, boolean>} [expectedFuses]
 */
export function verifyFuseV1Buffer(buffer, expectedFuses = GINKO_SECURITY_FUSES) {
  const state = readFuseV1State(buffer)
  const checks = validateFuseOverrides(expectedFuses, state.wireLength)
  const mismatches = []
  for (const { name, enabled } of checks) {
    const actual = state.fuses[name]
    if (actual !== enabled) {
      mismatches.push(`${name}: 期望 ${String(enabled)}，实际 ${String(actual)}`)
    }
  }
  if (mismatches.length > 0) {
    throw new Error(`Electron Fuse V1 安全位校验未通过：${mismatches.join('；')}`)
  }
  return state
}

/**
 * 在内存 Buffer 上幂等翻转指定的 Electron Fuse V1 位并立即复核。
 *
 * @param {Buffer} buffer
 * @param {Record<string, boolean>} [fuseOverrides]
 * @param {{ inPlace?: boolean }} [options]
 */
export function patchFuseV1Buffer(buffer, fuseOverrides = GINKO_SECURITY_FUSES, options = {}) {
  const beforeState = readFuseV1State(buffer)
  const operations = validateFuseOverrides(fuseOverrides, beforeState.wireLength)
  for (const { name, index } of operations) {
    const currentByte = buffer[beforeState.wireOffset + index]
    if (currentByte === FuseState.REMOVED) {
      throw new Error(`Electron Fuse "${name}" 在当前二进制中已被标记为 REMOVED ('r')，拒绝覆盖`)
    }
  }

  const target = options.inPlace === true ? buffer : Buffer.from(buffer)
  let changed = false
  for (const { index, enabled } of operations) {
    const desiredByte = enabled ? FuseState.ENABLE : FuseState.DISABLE
    const offset = beforeState.wireOffset + index
    if (target[offset] !== desiredByte) {
      target[offset] = desiredByte
      changed = true
    }
  }

  const afterState = verifyFuseV1Buffer(target, fuseOverrides)
  return {
    buffer: target,
    changed,
    sentinelOffset: beforeState.sentinelOffset,
    wireLength: beforeState.wireLength,
    rawWireBefore: beforeState.rawWire,
    rawWireAfter: afterState.rawWire,
    before: beforeState.fuses,
    after: afterState.fuses,
  }
}

function resolveDarwinAppFuseBinary(appBundlePath, productName = 'Ginko') {
  const candidates = [
    join(appBundlePath, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Electron Framework'),
    join(
      appBundlePath,
      'Contents',
      'Frameworks',
      'Electron Framework.framework',
      'Versions',
      'A',
      'Electron Framework',
    ),
    join(appBundlePath, 'Contents', 'MacOS', productName),
    join(appBundlePath, 'Contents', 'MacOS', 'Electron'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  throw new Error(`在 macOS 应用包 ${appBundlePath} 内找不到包含 Fuse wire 的 Electron Framework 二进制`)
}

/**
 * 解析各平台已解包目录、`.app` 包或直接给定的二进制路径到实际承载 Fuse V1 wire 的可执行文件。
 *
 * @param {string} targetPath
 * @param {{ platform?: string; executableName?: string; productName?: string }} [options]
 * @returns {string}
 */
export function resolvePackagedFuseBinaryPath(targetPath, options = {}) {
  const resolved = resolve(targetPath)
  if (!existsSync(resolved)) {
    throw new Error(`待处理 Electron 目标路径不存在：${resolved}`)
  }
  const stat = statSync(resolved)
  if (stat.isFile()) return resolved

  const productName = options.productName ?? 'Ginko'
  const executableName = options.executableName ?? 'ginko'
  if (resolved.endsWith('.app')) {
    return resolveDarwinAppFuseBinary(resolved, productName)
  }

  const platform = options.platform ?? process.platform
  if (platform === 'darwin' || platform === 'mas') {
    const entries = readdirSync(resolved, { withFileTypes: true })
    const appDir = entries.find((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
    if (!appDir) {
      throw new Error(`在 macOS 打包目录 ${resolved} 下未找到 *.app 应用包`)
    }
    return resolveDarwinAppFuseBinary(join(resolved, appDir.name), productName)
  }

  if (platform === 'win32') {
    const winCandidates = [`${productName}.exe`, `${executableName}.exe`, 'Ginko.exe', 'ginko.exe', 'electron.exe']
    for (const name of winCandidates) {
      const candidate = join(resolved, name)
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    }
    const fallbackExe = readdirSync(resolved, { withFileTypes: true }).find(
      (entry) =>
        entry.isFile() &&
        entry.name.toLowerCase().endsWith('.exe') &&
        !entry.name.toLowerCase().includes('elevate') &&
        !entry.name.toLowerCase().includes('uninstall'),
    )
    if (fallbackExe) return join(resolved, fallbackExe.name)
    throw new Error(`在 Windows 打包目录 ${resolved} 下未找到主程序 .exe`)
  }

  const linuxCandidates = [executableName, productName.toLowerCase(), 'ginko', 'electron']
  for (const name of linuxCandidates) {
    const candidate = join(resolved, name)
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  throw new Error(`在 Linux 打包目录 ${resolved} 下未找到主程序二进制（${executableName}）`)
}

/**
 * 对磁盘上的已打包 Electron 二进制固化安全 Fuses 并回读校验（幂等）。
 *
 * @param {{
 *   targetPath: string
 *   platform?: string
 *   executableName?: string
 *   productName?: string
 *   fuses?: Record<string, boolean>
 *   log?: (message: string) => void
 * }} options
 */
export function hardenPackagedElectronFuses({
  targetPath,
  platform,
  executableName,
  productName,
  fuses = GINKO_SECURITY_FUSES,
  log = defaultLog,
}) {
  const binaryPath = resolvePackagedFuseBinaryPath(targetPath, { platform, executableName, productName })
  const originalMode = statSync(binaryPath).mode
  const binaryBuffer = readFileSync(binaryPath)
  const patched = patchFuseV1Buffer(binaryBuffer, fuses, { inPlace: true })
  if (patched.changed) {
    writeFileSync(binaryPath, patched.buffer)
    chmodSync(binaryPath, originalMode)
  }
  const verified = verifyFuseV1Buffer(readFileSync(binaryPath), fuses)
  log(
    `[fuses] 已固化并校验 Electron Fuses V1（${patched.changed ? 'patched' : 'idempotent'}）：` +
      `${binaryPath} [${patched.rawWireBefore} -> ${verified.rawWire}]`,
  )
  return {
    binaryPath,
    changed: patched.changed,
    rawWireBefore: patched.rawWireBefore,
    rawWireAfter: verified.rawWire,
    fuses: verified.fuses,
  }
}

/**
 * 只读校验磁盘上的已打包 Electron 二进制是否已处于安全 Fuses 固化状态。
 *
 * @param {{
 *   targetPath: string
 *   platform?: string
 *   executableName?: string
 *   productName?: string
 *   fuses?: Record<string, boolean>
 *   log?: (message: string) => void
 * }} options
 */
export function verifyPackagedElectronFuses({
  targetPath,
  platform,
  executableName,
  productName,
  fuses = GINKO_SECURITY_FUSES,
  log = defaultLog,
}) {
  const binaryPath = resolvePackagedFuseBinaryPath(targetPath, { platform, executableName, productName })
  const state = verifyFuseV1Buffer(readFileSync(binaryPath), fuses)
  log(`[fuses] Electron Fuses V1 校验通过：${binaryPath} [${state.rawWire}]`)
  return {
    binaryPath,
    rawWire: state.rawWire,
    fuses: state.fuses,
  }
}

/**
 * `electron-builder` `afterPack` 钩子：在生成 `*-unpacked` / `*.app` 后、执行代码签名与安装包归档前固化安全 Fuses。
 *
 * @param {{
 *   appOutDir: string
 *   electronPlatformName: string
 *   packager?: { executableName?: string; appInfo?: { productFilename?: string } }
 * }} context
 */
export async function afterPack(context) {
  hardenPackagedElectronFuses({
    targetPath: context.appOutDir,
    platform: context.electronPlatformName,
    executableName: context.packager?.executableName,
    productName: context.packager?.appInfo?.productFilename ?? 'Ginko',
  })
}

export default afterPack

function defaultLog(message) {
  console.log(message)
}
