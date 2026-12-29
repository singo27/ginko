import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ELECTRON_FUSE_SENTINEL,
  ELECTRON_FUSE_VERSION_V1,
  FuseState,
  GINKO_SECURITY_FUSES,
  afterPack,
  hardenPackagedElectronFuses,
  locateFuseV1Sentinel,
  patchFuseV1Buffer,
  readFuseV1State,
  resolvePackagedFuseBinaryPath,
  verifyFuseV1Buffer,
  verifyPackagedElectronFuses,
} from '../../scripts/electron-fuses.mjs'
import {
  MAC_HARDENED_RUNTIME_ENTITLEMENTS_PLIST,
  buildNotarytoolSubmitArgs,
  ensureElectronDist,
  resolveElectronBuilderCli,
  resolveMacSigningConfig,
  resolveTargetArch,
  resolveWindowsSigningConfig,
  shouldUseLocalElectronDist,
} from '../../scripts/package-staging.mjs'
import { APP_VERSION_FALLBACK } from '../../scripts/resolve-app-version.mjs'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const repoRoot = resolve(desktopRoot, '../..')
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-fuses-test-'))
  tempDirs.push(dir)
  return dir
}

/**
 * 构造内嵌标准 Electron 45.x Fuse V1 wire（默认 `101100011`）的模拟二进制映像。
 */
function buildMockElectronBinary(options?: {
  version?: number
  wireBytes?: number[]
  wireLengthOverride?: number
  prefix?: Buffer
  suffix?: Buffer
  sentinelCount?: number
}): Buffer {
  const prefix = options?.prefix ?? Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0xaa, 0xbb])
  const suffix = options?.suffix ?? Buffer.from([0x00, 0xde, 0xad, 0xbe, 0xef, 0x11, 0x22, 0x33])
  const version = options?.version ?? ELECTRON_FUSE_VERSION_V1
  // Electron 45.3.3 出厂默认 9 位 wire: RunAsNode=1, CookieEnc=0, NodeOptions=1, Inspect=1, AsarIntegrity=0, OnlyAsar=0, V8Snap=0, FilePriv=1, WasmTrap=1
  const wireBytes = options?.wireBytes ?? [
    FuseState.ENABLE,
    FuseState.DISABLE,
    FuseState.ENABLE,
    FuseState.ENABLE,
    FuseState.DISABLE,
    FuseState.DISABLE,
    FuseState.DISABLE,
    FuseState.ENABLE,
    FuseState.ENABLE,
  ]
  const wireLength = options?.wireLengthOverride ?? wireBytes.length
  const sentinelBlock = Buffer.concat([
    Buffer.from(ELECTRON_FUSE_SENTINEL, 'utf8'),
    Buffer.from([version, wireLength]),
    Buffer.from(wireBytes),
  ])
  const count = options?.sentinelCount ?? 1
  const blocks: Buffer[] = [prefix]
  for (let i = 0; i < count; i += 1) {
    blocks.push(sentinelBlock)
    if (i + 1 < count) blocks.push(Buffer.from([0x00, 0xff, 0x00]))
  }
  blocks.push(suffix)
  return Buffer.concat(blocks)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true })
  }
})

describe('Electron Fuse V1 sentinel 检测、位翻转、幂等性与损坏拒绝', () => {
  it('精确定位标准 Electron 45 Fuse V1 sentinel 并解码出厂默认 wire 状态', () => {
    const prefix = Buffer.alloc(128, 0x42)
    const binary = buildMockElectronBinary({ prefix })
    const located = locateFuseV1Sentinel(binary)
    expect(located.sentinelOffset).toBe(128)
    expect(located.version).toBe(1)
    expect(located.wireLength).toBe(9)
    expect(located.wireOffset).toBe(128 + ELECTRON_FUSE_SENTINEL.length + 2)

    const state = readFuseV1State(binary)
    expect(state.rawWire).toBe('101100011')
    expect(state.fuses).toEqual({
      RunAsNode: true,
      EnableCookieEncryption: false,
      EnableNodeOptionsEnvironmentVariable: true,
      EnableNodeCliInspectArguments: true,
      EnableEmbeddedAsarIntegrityValidation: false,
      OnlyLoadAppFromAsar: false,
      LoadBrowserProcessSpecificV8Snapshot: false,
      GrantFileProtocolExtraPrivileges: true,
      WasmTrapHandlers: true,
    })

    // 未固化的出厂二进制无法通过安全 Fuses 校验
    expect(() => verifyFuseV1Buffer(binary)).toThrow(/安全位校验未通过/)
  })

  it('按 GINKO_SECURITY_FUSES 翻转安全位，保留 RunAsNode=1 与前后相邻字节且不污染输入 Buffer', () => {
    const prefix = Buffer.from('ELF_HEADER_GUARD_BYTES', 'utf8')
    const suffix = Buffer.from('TRAILING_SECTION_GUARD_BYTES', 'utf8')
    const original = buildMockElectronBinary({ prefix, suffix })
    const originalCopy = Buffer.from(original)

    const patched = patchFuseV1Buffer(original)
    expect(patched.changed).toBe(true)
    expect(patched.rawWireBefore).toBe('101100011')
    expect(patched.rawWireAfter).toBe('110001011')
    expect(original.equals(originalCopy)).toBe(true)

    // 前缀与后缀字节零篡改
    expect(patched.buffer.subarray(0, prefix.length).equals(prefix)).toBe(true)
    expect(patched.buffer.subarray(patched.buffer.length - suffix.length).equals(suffix)).toBe(true)

    // 核心安全位断言：RunAsNode 保持开启供 CLI/伴生使用，NODE_OPTIONS 与 --inspect 严格锁死，Cookie 加密与 OnlyLoadAppFromAsar 开启
    const verified = verifyFuseV1Buffer(patched.buffer, GINKO_SECURITY_FUSES)
    expect(verified.fuses.RunAsNode).toBe(true)
    expect(verified.fuses.EnableCookieEncryption).toBe(true)
    expect(verified.fuses.EnableNodeOptionsEnvironmentVariable).toBe(false)
    expect(verified.fuses.EnableNodeCliInspectArguments).toBe(false)
    expect(verified.fuses.OnlyLoadAppFromAsar).toBe(true)
    // 未声明覆盖的相邻位保持原值
    expect(verified.fuses.EnableEmbeddedAsarIntegrityValidation).toBe(false)
    expect(verified.fuses.GrantFileProtocolExtraPrivileges).toBe(true)
    expect(verified.fuses.WasmTrapHandlers).toBe(true)
  })

  it('重复执行 patchFuseV1Buffer 严格幂等（changed=false 且字节完全一致）', () => {
    const first = patchFuseV1Buffer(buildMockElectronBinary())
    expect(first.changed).toBe(true)

    const second = patchFuseV1Buffer(first.buffer)
    expect(second.changed).toBe(false)
    expect(second.rawWireBefore).toBe('110001011')
    expect(second.rawWireAfter).toBe('110001011')
    expect(second.buffer.equals(first.buffer)).toBe(true)
  })

  it('拒绝缺失 sentinel、重复 sentinel、截断头部、未知版本、异常 wire 长度、非法状态字节及 REMOVED 位覆盖', () => {
    // 1. 缺失 sentinel
    expect(() => locateFuseV1Sentinel(Buffer.from('plain-binary-without-electron-fuses'))).toThrow(
      /未在目标二进制中找到/,
    )

    // 2. 多个 sentinel（防多架构或污染二进制被歧义改写）
    const duplicated = buildMockElectronBinary({ sentinelCount: 2 })
    expect(() => locateFuseV1Sentinel(duplicated)).toThrow(/多个 Electron Fuse V1 sentinel/)

    // 3. sentinel 后头部截断
    const truncatedHeader = Buffer.concat([Buffer.from(ELECTRON_FUSE_SENTINEL, 'utf8'), Buffer.from([1])])
    expect(() => locateFuseV1Sentinel(truncatedHeader)).toThrow(/头部被截断/)

    // 4. 非 V1 版本号
    expect(() => locateFuseV1Sentinel(buildMockElectronBinary({ version: 2 }))).toThrow(/Fuse 版本/)
    expect(() => locateFuseV1Sentinel(buildMockElectronBinary({ version: 0 }))).toThrow(/Fuse 版本/)

    // 5. wire 长度过短、过长或超出 Buffer 末尾
    expect(() =>
      locateFuseV1Sentinel(
        buildMockElectronBinary({
          wireBytes: [FuseState.ENABLE, FuseState.DISABLE, FuseState.ENABLE],
        }),
      ),
    ).toThrow(/wire 长度/)
    expect(() =>
      locateFuseV1Sentinel(
        buildMockElectronBinary({
          wireBytes: [
            FuseState.ENABLE,
            FuseState.DISABLE,
            FuseState.ENABLE,
            FuseState.ENABLE,
            FuseState.DISABLE,
            FuseState.DISABLE,
          ],
          wireLengthOverride: 40,
          suffix: Buffer.alloc(0),
        }),
      ),
    ).toThrow(/wire 长度/)

    // 6. wire 内含损坏字节（非 '0' / '1' / 'r' / 0x90）
    expect(() =>
      locateFuseV1Sentinel(
        buildMockElectronBinary({
          wireBytes: [
            FuseState.ENABLE,
            0x3f, // '?'
            FuseState.ENABLE,
            FuseState.ENABLE,
            FuseState.DISABLE,
            FuseState.DISABLE,
          ],
        }),
      ),
    ).toThrow(/损坏状态字节/)

    // 7. REMOVED ('r') 位允许只读解析，但拒绝强行覆写
    const withRemoved = buildMockElectronBinary({
      wireBytes: [
        FuseState.ENABLE,
        FuseState.DISABLE,
        FuseState.REMOVED,
        FuseState.ENABLE,
        FuseState.DISABLE,
        FuseState.DISABLE,
      ],
    })
    expect(readFuseV1State(withRemoved).fuses.EnableNodeOptionsEnvironmentVariable).toBe('removed')
    expect(() => patchFuseV1Buffer(withRemoved)).toThrow(/REMOVED/)

    // 8. 未知 Fuse 名称或超出当前 wireLength 的索引报错
    const sixBitBinary = buildMockElectronBinary({
      wireBytes: [
        FuseState.ENABLE,
        FuseState.DISABLE,
        FuseState.ENABLE,
        FuseState.ENABLE,
        FuseState.DISABLE,
        FuseState.DISABLE,
      ],
    })
    expect(() => patchFuseV1Buffer(sixBitBinary, { NonExistentFuse: true })).toThrow(/未知的 Electron Fuse/)
    expect(() => patchFuseV1Buffer(sixBitBinary, { WasmTrapHandlers: false })).toThrow(/wireLength=6/)
  })

  it('跨平台目录布局解析（Linux / Windows / macOS Electron Framework）与磁盘幂等固化 + afterPack 钩子', async () => {
    // Linux: linux-unpacked/ginko
    const linuxDir = makeTempDir()
    const linuxBin = join(linuxDir, 'ginko')
    writeFileSync(linuxBin, buildMockElectronBinary(), { mode: 0o755 })
    expect(resolvePackagedFuseBinaryPath(linuxDir, { platform: 'linux', executableName: 'ginko' })).toBe(linuxBin)

    const firstLinux = hardenPackagedElectronFuses({
      targetPath: linuxDir,
      platform: 'linux',
      executableName: 'ginko',
      log: () => undefined,
    })
    expect(firstLinux.changed).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(linuxBin).mode & 0o111).not.toBe(0)
    }

    const secondLinux = hardenPackagedElectronFuses({
      targetPath: linuxDir,
      platform: 'linux',
      executableName: 'ginko',
      log: () => undefined,
    })
    expect(secondLinux.changed).toBe(false)
    expect(
      verifyPackagedElectronFuses({
        targetPath: linuxBin,
        platform: 'linux',
        log: () => undefined,
      }).rawWire,
    ).toBe('110001011')

    // Windows: win-unpacked/Ginko.exe via afterPack
    const winDir = makeTempDir()
    const winExe = join(winDir, 'Ginko.exe')
    writeFileSync(winExe, buildMockElectronBinary())
    await afterPack({
      appOutDir: winDir,
      electronPlatformName: 'win32',
      packager: { executableName: 'ginko', appInfo: { productFilename: 'Ginko' } },
    })
    expect(verifyFuseV1Buffer(readFileSync(winExe)).rawWire).toBe('110001011')

    // macOS: mac-arm64/Ginko.app/Contents/Frameworks/Electron Framework.framework/Electron Framework
    const macOutDir = makeTempDir()
    const macFrameworkDir = join(macOutDir, 'Ginko.app', 'Contents', 'Frameworks', 'Electron Framework.framework')
    mkdirSync(macFrameworkDir, { recursive: true })
    const macFrameworkBin = join(macFrameworkDir, 'Electron Framework')
    writeFileSync(macFrameworkBin, buildMockElectronBinary())
    chmodSync(macFrameworkBin, 0o755)

    expect(resolvePackagedFuseBinaryPath(join(macOutDir, 'Ginko.app'), { platform: 'darwin' })).toBe(macFrameworkBin)
    await afterPack({
      appOutDir: macOutDir,
      electronPlatformName: 'darwin',
      packager: { appInfo: { productFilename: 'Ginko' } },
    })
    expect(verifyFuseV1Buffer(readFileSync(macFrameworkBin)).rawWire).toBe('110001011')
  })
})

describe('多架构打包参数、macOS Developer ID / 公证回退与 Windows Authenticode 签名配置', () => {
  it('resolveTargetArch 与 shouldUseLocalElectronDist 正确处理同架构复用与跨架构隔离', () => {
    expect(resolveTargetArch({ explicit: 'x64', hostArch: 'arm64' })).toBe('x64')
    expect(resolveTargetArch({ explicit: ' ARM64 ', hostArch: 'x64' })).toBe('arm64')
    expect(resolveTargetArch({ hostArch: 'arm64' })).toBe('arm64')
    expect(resolveTargetArch({ hostArch: 'x64' })).toBe('x64')
    expect(resolveTargetArch({ hostArch: 'arm64', defaultArch: 'x64' })).toBe('x64')
    expect(() => resolveTargetArch({ explicit: 'ia32' })).toThrow(/不支持的 --arch/)
    expect(() => resolveTargetArch({ explicit: '' })).toThrow(/不支持的 --arch/)

    expect(
      shouldUseLocalElectronDist({
        targetPlatform: 'darwin',
        targetArch: 'arm64',
        hostPlatform: 'darwin',
        hostArch: 'arm64',
      }),
    ).toBe(true)
    // arm64 macOS Runner 打 macos-x64 包时禁止误用本机 arm64 Electron.app
    expect(
      shouldUseLocalElectronDist({
        targetPlatform: 'darwin',
        targetArch: 'x64',
        hostPlatform: 'darwin',
        hostArch: 'arm64',
      }),
    ).toBe(false)
    expect(
      shouldUseLocalElectronDist({
        targetPlatform: 'win32',
        targetArch: 'x64',
        hostPlatform: 'linux',
        hostArch: 'x64',
      }),
    ).toBe(false)
  })

  it('resolveMacSigningConfig 在未配凭证时干净回退 ad-hoc，配齐时启用 Developer ID + notarytool，半配时拒绝静默漏签', () => {
    // 空串（如 GitHub Actions 未配置 Secrets）回退 ad-hoc
    expect(
      resolveMacSigningConfig({
        APPLE_DEVELOPER_ID_APPLICATION: '  ',
        APPLE_ID: '',
      }),
    ).toEqual({
      mode: 'adhoc',
      identity: '-',
      hardenedRuntime: false,
      notarize: null,
    })

    // Apple ID + App-Specific Password + Team ID 模式
    const appleIdCfg = resolveMacSigningConfig({
      APPLE_DEVELOPER_ID_APPLICATION: 'Developer ID Application: Example Corp (TEAM123456)',
      APPLE_ID: 'release@example.com',
      APPLE_APP_SPECIFIC_PASSWORD: 'abcd-efgh-ijkl-mnop',
      APPLE_TEAM_ID: 'TEAM123456',
    })
    expect(appleIdCfg).toEqual({
      mode: 'developer-id',
      identity: 'Developer ID Application: Example Corp (TEAM123456)',
      hardenedRuntime: true,
      notarize: {
        authMode: 'apple-id',
        appleId: 'release@example.com',
        password: 'abcd-efgh-ijkl-mnop',
        teamId: 'TEAM123456',
      },
    })
    if (appleIdCfg.notarize === null || appleIdCfg.notarize.authMode !== 'apple-id') {
      throw new Error('expected apple-id notarization config')
    }
    expect(buildNotarytoolSubmitArgs('/tmp/Ginko-0.3.0-arm64.dmg', appleIdCfg.notarize)).toEqual([
      'notarytool',
      'submit',
      '/tmp/Ginko-0.3.0-arm64.dmg',
      '--apple-id',
      'release@example.com',
      '--password',
      'abcd-efgh-ijkl-mnop',
      '--team-id',
      'TEAM123456',
      '--wait',
    ])

    // App Store Connect API Key 模式
    const apiKeyCfg = resolveMacSigningConfig({
      APPLE_DEVELOPER_ID_APPLICATION: 'Developer ID Application: Example Corp (TEAM123456)',
      APPLE_API_KEY: '/secrets/AuthKey_KEY99.p8',
      APPLE_API_KEY_ID: 'KEY99',
      APPLE_API_ISSUER: '00000000-1111-2222-3333-444444444444',
    })
    expect(apiKeyCfg.mode).toBe('developer-id')
    expect(apiKeyCfg.notarize?.authMode).toBe('api-key')
    expect(
      buildNotarytoolSubmitArgs('/tmp/Ginko-0.3.0-x64.dmg', {
        authMode: 'api-key',
        keyPath: '/secrets/AuthKey_KEY99.p8',
        keyId: 'KEY99',
        issuer: '00000000-1111-2222-3333-444444444444',
      }),
    ).toEqual([
      'notarytool',
      'submit',
      '/tmp/Ginko-0.3.0-x64.dmg',
      '--key',
      '/secrets/AuthKey_KEY99.p8',
      '--key-id',
      'KEY99',
      '--issuer',
      '00000000-1111-2222-3333-444444444444',
      '--wait',
    ])

    // 显式设置了 Developer ID 但漏配公证字段时抛错阻断
    expect(() =>
      resolveMacSigningConfig({
        APPLE_DEVELOPER_ID_APPLICATION: 'Developer ID Application: Example Corp (TEAM123456)',
        APPLE_ID: 'release@example.com',
      }),
    ).toThrow(/缺少完整的 Apple 公证凭据/)

    // Hardened Runtime entitlements 最小权限核验：仅含 V8 JIT，严禁放开 dyld 环境变量注入
    expect(MAC_HARDENED_RUNTIME_ENTITLEMENTS_PLIST).toContain('com.apple.security.cs.allow-jit')
    expect(MAC_HARDENED_RUNTIME_ENTITLEMENTS_PLIST).not.toContain('allow-dyld-environment-variables')
  })

  it('resolveWindowsSigningConfig 支持 WIN_CSC_LINK / CSC_LINK 并在空串时安全剥离回退', () => {
    const unsigned = resolveWindowsSigningConfig({
      PATH: '/usr/bin',
      CSC_LINK: '   ',
      WIN_CSC_LINK: '',
      CSC_KEY_PASSWORD: 'ignored',
    })
    expect(unsigned.enabled).toBe(false)
    expect(unsigned.signExecutable).toBe(false)
    expect(unsigned.signtoolOptions).toBeNull()
    expect(unsigned.builderEnv.CSC_IDENTITY_AUTO_DISCOVERY).toBe('false')
    expect('CSC_LINK' in unsigned.builderEnv).toBe(false)
    expect('WIN_CSC_LINK' in unsigned.builderEnv).toBe(false)

    const signed = resolveWindowsSigningConfig({
      WIN_CSC_LINK: 'base64-pfx-payload',
      WIN_CSC_KEY_PASSWORD: 'pfx-secret',
    })
    expect(signed.enabled).toBe(true)
    expect(signed.source).toBe('WIN_CSC_LINK')
    expect(signed.signExecutable).toBe(true)
    expect(signed.signtoolOptions).toEqual({ signingHashAlgorithms: ['sha256'] })
    expect(signed.builderEnv.CSC_LINK).toBe('base64-pfx-payload')
    expect(signed.builderEnv.CSC_KEY_PASSWORD).toBe('pfx-secret')
  })

  it('resolveElectronBuilderCli 与 ensureElectronDist 接受相对路径 desktopRoot（防 CI createRequire 抛 ERR_INVALID_ARG_VALUE）', () => {
    const relDesktopRoot = relative(process.cwd(), desktopRoot) || '.'
    expect(resolveElectronBuilderCli(relDesktopRoot)).toContain('electron-builder')

    // 构造隔离的模拟 electron/install.js，验证传入相对路径 desktopRoot 时 createRequire + install.js 全链路通过
    const fakeDesktop = makeTempDir()
    const fakeElectronPkgDir = join(fakeDesktop, 'node_modules', 'electron')
    mkdirSync(fakeElectronPkgDir, { recursive: true })
    writeFileSync(join(fakeDesktop, 'package.json'), '{"name":"fake-desktop"}\n', 'utf8')
    writeFileSync(join(fakeElectronPkgDir, 'package.json'), '{"name":"electron","version":"45.3.3"}\n', 'utf8')
    writeFileSync(
      join(fakeElectronPkgDir, 'install.js'),
      "const fs=require('node:fs'),p=require('node:path');const d=p.join(__dirname,'dist');fs.mkdirSync(d,{recursive:true});fs.writeFileSync(p.join(d,'electron'),'stub');\n",
      'utf8',
    )
    const relFake = relative(process.cwd(), fakeDesktop)
    const resolvedDist = ensureElectronDist({
      desktopRoot: relFake,
      executableRelativePath: 'electron',
      log: () => {},
    })
    expect(resolvedDist).toBe(join(fakeDesktop, 'node_modules', 'electron', 'dist'))
  })

  it('开源仓全部 workspace 包版本与 APP_VERSION_FALLBACK 统一对齐为 0.6.0', () => {
    expect(APP_VERSION_FALLBACK).toBe('0.6.0')
    const manifests = [
      'package.json',
      'apps/desktop/package.json',
      'packages/desktop-contracts/package.json',
      'packages/browser-core/package.json',
      'packages/control-plane/package.json',
    ]
    for (const rel of manifests) {
      const parsed = JSON.parse(readFileSync(join(repoRoot, rel), 'utf8')) as { version?: string }
      expect(parsed.version, `${rel} version`).toBe('0.6.0')
    }
  })
})
