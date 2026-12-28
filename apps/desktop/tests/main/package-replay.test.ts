/**
 * 重启后重放已启动平台包（零内置底座直接重放 `<userData>/packages/`）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context, type Plugin } from '../../src/main/bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { PackageSkillEntry, ShellSnapshot } from '@ginko/desktop-contracts'
import { afterEach, describe, expect, it } from 'vitest'
import { STARTED_PACKAGES_SETTING_KEY } from '../../src/main/bedrock/api'
import { packagesPlugin } from '../../src/main/plugins/packages'
import { computePackageDirectoryHash } from '../../src/main/plugins/packages/verify-archive'

type PackageHandler = (input: { packageId: string }, invocation: unknown) => unknown
type AppProjectionRead = () => Partial<ShellSnapshot['app']>
type Warning = { message: string; details?: Record<string, unknown> | undefined }

type FakeHost = {
  ctx: Context
  settings: Map<string, unknown>
  audits: unknown[]
  changes: unknown[]
  warnings: Warning[]
  handlers: Map<string, PackageHandler>
  projections: AppProjectionRead[]
  syncedSkillPackages: PackageSkillEntry[][]
  broadcasts: () => number
}

type HostOptions = {
  started?: string[]
  isPackaged?: boolean
}

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-package-replay-'))
  tempDirs.push(dir)
  return dir
}

function writeFile(root: string, relativePath: string, content: string): void {
  const filePath = join(root, relativePath)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
}

function manifestFor(id: string): string {
  return `id: ${id}
version: 1.0.0
sdk: 1
kind: platform
origins: [https://${id}.example.com]
`
}

function writePackage(root: string, id: string, manifest = manifestFor(id), version = '1.0.0'): string {
  const dir = join(root, 'packages', `${id}@${version}`)
  writeFile(dir, 'package.yaml', manifest)
  return dir
}

function registrySource(root: string): string {
  return readFileSync(join(root, 'packages', 'registry.json'), 'utf8')
}

function createHost(root: string, options: HostOptions = {}): FakeHost {
  const settings = new Map<string, unknown>()
  if (options.started !== undefined) settings.set(STARTED_PACKAGES_SETTING_KEY, options.started)
  const audits: unknown[] = []
  const changes: unknown[] = []
  const warnings: Warning[] = []
  const handlers = new Map<string, PackageHandler>()
  const projections: AppProjectionRead[] = []
  const syncedSkillPackages: PackageSkillEntry[][] = []
  let broadcasts = 0

  const core = {
    appVersion: '0.6.0',
    isPackaged: options.isPackaged ?? false,
    store: {
      getSetting: (key: string) => settings.get(key),
      setSetting: (key: string, value: unknown, _now: number) => {
        settings.set(key, value)
      },
    },
    clock: { now: () => 1_700_000_000_000 },
    onAudit: (entry: unknown) => {
      audits.push(entry)
    },
    onWarning: (message: string, details?: Record<string, unknown>) => {
      warnings.push({ message, details })
    },
    paths: { userDataDir: root },
  }
  const capabilities = {
    bind: (id: string, handler: PackageHandler) => {
      handlers.set(id, handler)
    },
  }
  const windowManager = {
    windows: new Map<string, unknown>(),
    broadcastAll: () => {
      broadcasts += 1
    },
    applyPlan: () => undefined,
  }
  const projection = {
    contributeApp: (read: AppProjectionRead) => {
      projections.push(read)
    },
  }
  const mcpServer = {
    disconnectClient: () => undefined,
    stop: async () => undefined,
    syncPackageSkills: (entries: readonly PackageSkillEntry[]) => {
      syncedSkillPackages.push([...entries])
    },
  }

  const rootCtx = new Context()
  rootCtx.provide('mcpServer', mcpServer as unknown as Context['mcpServer'])
  const ctx = rootCtx.extend({
    core,
    capabilities,
    windowManager,
    projection,
  } as unknown as Partial<Context>)
  ctx.on('ginko:packages/changed', (ids: unknown) => {
    changes.push(ids)
  })

  const plugin = packagesPlugin as Plugin.Object
  plugin.apply(ctx, undefined)

  return {
    ctx,
    settings,
    audits,
    changes,
    warnings,
    handlers,
    projections,
    syncedSkillPackages,
    broadcasts: () => broadcasts,
  }
}

async function invoke(host: FakeHost, capabilityId: string, packageId: string): Promise<unknown> {
  const handler = host.handlers.get(capabilityId)
  if (handler === undefined) throw new Error(`未绑定能力：${capabilityId}`)
  return handler({ packageId }, {})
}

function readAppProjection(host: FakeHost): Partial<ShellSnapshot['app']> {
  const read = host.projections[0]
  if (read === undefined) throw new Error('packages 插件未贡献 app 投影')
  return read()
}

async function waitFor(predicate: () => boolean, description: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待超时：${description}`)
}

async function catchErrorFrom(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}

describe('packages 插件启动重放与零内置边界（D6b / 0064）', () => {
  it('持久化 started + 已安装包：apply 后自动重放，投影含 installedPackages 且不刷 audit / started / registry', async () => {
    const root = createTempDir()
    const landed = writePackage(root, 'alpha')

    const previous = createHost(root)
    await expect(invoke(previous, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    const registryBefore = registrySource(root)
    const hash = computePackageDirectoryHash(landed)

    const host = createHost(root, { started: ['alpha'] })
    await waitFor(
      () => (readAppProjection(host).installedPackages?.length ?? 0) === 1 && host.broadcasts() > 0,
      '重放挂载 alpha',
    )

    expect(readAppProjection(host).installedPackages?.[0]).toMatchObject({ id: 'alpha', activeVersion: '1.0.0', hash })
    expect(host.settings.get(STARTED_PACKAGES_SETTING_KEY)).toEqual(['alpha'])
    expect(host.audits).toEqual([])
    expect(host.changes).toEqual([])
    expect(registrySource(root)).toBe(registryBefore)
    expect(host.warnings).toEqual([])
  })

  it('两个 started、其中一个包目录损坏：好的仍挂载，坏的失败只记录 app.warning 不阻断其它包，且仅同步成功运行包的技能', async () => {
    const root = createTempDir()
    const alphaDir = writePackage(root, 'alpha')
    writeFile(
      alphaDir,
      'skills/alpha.md',
      [
        '---',
        'id: alpha/check',
        'name: Alpha Check',
        'whenToUse: When checking alpha',
        'tools: [alpha.ping]',
        'samplePrompts: ["Check alpha"]',
        '---',
        '# Alpha Check',
      ].join('\n'),
    )
    const mentorDir = writePackage(root, 'mentor', 'origins: [\n')
    writeFile(
      mentorDir,
      'skills/mentor.md',
      [
        '---',
        'id: mentor/broken',
        'name: Mentor Broken',
        'whenToUse: Should never load',
        'tools: [mentor.ping]',
        'samplePrompts: ["Check mentor"]',
        '---',
        '# Mentor Broken',
      ].join('\n'),
    )
    const host = createHost(root, { started: ['alpha', 'mentor'] })

    await waitFor(
      () => host.warnings.length === 1 && host.syncedSkillPackages.length > 0,
      '坏包重放失败告警与技能同步完成',
    )
    expect(host.warnings[0]).toMatchObject({
      message: '平台包重放失败，已隔离',
      details: { packageId: 'mentor', code: 'PACKAGE_INVALID', packageCode: 'INVALID_YAML' },
    })
    expect(host.settings.get(STARTED_PACKAGES_SETTING_KEY)).toEqual(['alpha', 'mentor'])
    const latestSkills = host.syncedSkillPackages.at(-1) ?? []
    expect(latestSkills.map((pkg) => pkg.id)).toEqual(['alpha'])
    expect(latestSkills[0]?.skills.map((skill) => skill.id)).toEqual(['alpha/check'])
  })

  it('无 started：重放是 no-op，不读坏包、不告警、不写设置', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha')
    writePackage(root, 'mentor', 'origins: [\n')
    const host = createHost(root)

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(readAppProjection(host).startedPackageIds).toEqual([])
    expect(host.warnings).toEqual([])
    expect(host.audits).toEqual([])
    expect(host.settings.size).toBe(0)
  })

  it('重放完成后再次 pkg_start 同包：幂等不重复写审计或修改 registry', async () => {
    const root = createTempDir()
    writePackage(root, 'alpha')
    await expect(invoke(createHost(root), 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    const registryBefore = registrySource(root)

    const host = createHost(root, { started: ['alpha'] })
    await waitFor(() => host.broadcasts() > 0, '重放挂载 alpha')

    await expect(invoke(host, 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    expect(host.settings.get(STARTED_PACKAGES_SETTING_KEY)).toEqual(['alpha'])
    expect(host.audits).toEqual([])
    expect(registrySource(root)).toBe(registryBefore)
  })

  it('重放按字母序稳定排序，完成全部 TOFU 落盘', async () => {
    const root = createTempDir()
    for (const id of ['alpha', 'mentor', 'zenith']) writePackage(root, id)
    const host = createHost(root, { started: ['zenith', 'mentor', 'alpha'] })

    await waitFor(
      () =>
        existsSync(join(root, 'packages', 'registry.json')) &&
        Object.keys((JSON.parse(registrySource(root)) as { packages?: Record<string, unknown> }).packages ?? {})
          .length === 3,
      '重放三个包并完成 TOFU 落盘',
    )
    expect(host.warnings).toEqual([])
  })

  it('重放不绕过 registry 钉版：副本被篡改后重放失败隔离（PACKAGE_HASH_MISMATCH）', async () => {
    const root = createTempDir()
    const landed = writePackage(root, 'alpha')
    await expect(invoke(createHost(root), 'pkg_start', 'alpha')).resolves.toEqual({ ok: true })
    writeFile(landed, 'injected.js', 'console.log("tampered")\n')

    const host = createHost(root, { started: ['alpha'] })
    await waitFor(() => host.warnings.length === 1, '钉版失败告警')
    expect(host.warnings[0]).toMatchObject({
      message: '平台包重放失败，已隔离',
      details: { packageId: 'alpha', code: 'PACKAGE_HASH_MISMATCH', packageCode: 'HASH_MISMATCH' },
    })
    expect(host.settings.get(STARTED_PACKAGES_SETTING_KEY)).toEqual(['alpha'])
  })

  it('零内置底座：未安装平台包调用 pkg_start 明确返 NOT_FOUND', async () => {
    const root = createTempDir()
    const host = createHost(root)
    const error = await catchErrorFrom(invoke(host, 'pkg_start', 'alpha'))
    expect(error).toBeInstanceOf(GinkoError)
    if (!(error instanceof GinkoError)) throw new Error('预期 GinkoError')
    expect(error.code).toBe('NOT_FOUND')
  })
})
