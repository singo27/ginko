/** 托管插件商店契约、深度链接解析、权限 Diff 与启动状态归一化纯函数单测（`decisions/0064`）。 */
import { describe, expect, it } from 'vitest'
import {
  findRevokedCatalogEntry,
  isValidPackageId,
  normalizeStartedPackageIds,
  packageAccentBadgeClass,
  parsePackageDeepLink,
} from '../src/packages'
import {
  compareSemver,
  diffPackageManifests,
  isAppVersionCompatible,
  resolvePackageAccess,
  resolvePeerTrustPolicy,
  validatePlatformPackageManifest,
  type PlatformPackageManifest,
} from '../src/platform-package'

describe('包 id、色板类与深度链接解析', () => {
  it('isValidPackageId 仅接受小写字母开头的 kebab-case id', () => {
    for (const id of ['alpha', 'mentor', 'zenith', 'jd-pop', 'pdd2']) {
      expect(isValidPackageId(id)).toBe(true)
    }
    for (const id of ['', 'Alpha', '1alpha', '../evil', 'a/b', 'a_b', 'a@1.0.0']) {
      expect(isValidPackageId(id)).toBe(false)
    }
  })

  it('packageAccentBadgeClass 映射到受控语义样式类', () => {
    expect(packageAccentBadgeClass('slate')).toBe('shell-package-badge-slate')
    expect(packageAccentBadgeClass('orange')).toBe('shell-package-badge-orange')
    expect(packageAccentBadgeClass('rose')).toBe('shell-package-badge-rose')
  })

  it('parsePackageDeepLink 仅提取白名单 id 与可选 semver，拒绝非白名单协议与路径', () => {
    expect(parsePackageDeepLink('ginko://pkg/install?id=alpha&version=1.3.0')).toEqual({
      action: 'install',
      packageId: 'alpha',
      version: '1.3.0',
    })
    expect(parsePackageDeepLink('ginko://pkg/install?id=mentor&url=https://evil.test/x.tgz')).toEqual({
      action: 'install',
      packageId: 'mentor',
    })
    expect(parsePackageDeepLink('ginko://pkg/install?id=zenith&version=0.5.0-beta.1')).toEqual({
      action: 'install',
      packageId: 'zenith',
      version: '0.5.0-beta.1',
    })
    for (const bad of [
      'https://store.ginko.app/install?id=alpha',
      'ginko://pkg/uninstall?id=alpha',
      'ginko://other/install?id=alpha',
      'ginko://pkg/install?id=../evil',
      'ginko://pkg/install?id=alpha&version=latest',
      'ginko://pkg/install',
      'not a url',
    ]) {
      expect(parsePackageDeepLink(bad)).toBeNull()
    }
  })
})

describe('启动状态归一化（fail-safe）', () => {
  it('非数组输入一律视为零启动', () => {
    for (const value of [undefined, null, 'alpha', 42, { alpha: true }]) {
      expect(normalizeStartedPackageIds(value)).toEqual([])
    }
  })

  it('按合法 id 与可选已安装集合过滤、去重并稳定排序', () => {
    const installed = new Set(['alpha', 'zenith'])
    expect(normalizeStartedPackageIds(['zenith', 'unknown', 'alpha', 'zenith', '', null, 7], installed)).toEqual([
      'alpha',
      'zenith',
    ])
    expect(normalizeStartedPackageIds(['zenith', 'ALPHA', 'mentor', 'alpha'])).toEqual(['alpha', 'mentor', 'zenith'])
    expect(normalizeStartedPackageIds([])).toEqual([])
  })
})

describe('manifest display / compatibility 校验与权限 Diff', () => {
  const baseManifest = {
    id: 'alpha',
    version: '1.3.0',
    sdk: 1,
    kind: 'platform',
    compatibility: { minAppVersion: '0.1.0' },
    display: {
      name: '示例甲',
      shortBadge: '甲',
      accent: 'slate',
      description: '甲工作台与甲看板入口',
      category: 'ecommerce',
      portals: [{ name: '甲工作台后台', desc: '商品与订单', url: 'https://fxg.portal-alpha.com/ffa/g/list' }],
    },
    origins: ['https://fxg.portal-alpha.com'],
    permissions: ['nav', 'dom'],
    components: [{ id: 'alpha.platform', kind: 'platform', activation: 'required', provides: ['platform:alpha'] }],
  }

  it('合法 display 与 compatibility 通过校验', () => {
    const result = validatePlatformPackageManifest(baseManifest)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.display?.name).toBe('示例甲')
      expect(result.manifest.compatibility?.minAppVersion).toBe('0.1.0')
    }
  })

  it('portal 的 origin 未声明在 manifest.origins 时 fail-closed 拒载', () => {
    const result = validatePlatformPackageManifest({
      ...baseManifest,
      display: {
        ...baseManifest.display,
        portals: [{ name: '外链', desc: '越界站点', url: 'https://evil.example.com/admin' }],
      },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues.some((item) => item.path === 'display.portals[0].url')).toBe(true)
    }
  })

  it('未知 accent 与非法 minAppVersion 拒载', () => {
    const badAccent = validatePlatformPackageManifest({
      ...baseManifest,
      display: { ...baseManifest.display, accent: 'background:red' },
    })
    expect(badAccent.ok).toBe(false)

    const badCompat = validatePlatformPackageManifest({
      ...baseManifest,
      compatibility: { minAppVersion: 'latest' },
    })
    expect(badCompat.ok).toBe(false)

    const comingSoonValid = validatePlatformPackageManifest({
      ...baseManifest,
      display: { ...baseManifest.display, comingSoon: true },
    })
    expect(comingSoonValid.ok).toBe(true)
    if (comingSoonValid.ok) {
      expect(comingSoonValid.manifest.display?.comingSoon).toBe(true)
    }

    const badComingSoon = validatePlatformPackageManifest({
      ...baseManifest,
      display: { ...baseManifest.display, comingSoon: 'yes' },
    })
    expect(badComingSoon.ok).toBe(false)
    if (!badComingSoon.ok) {
      expect(badComingSoon.issues.some((item) => item.path === 'display.comingSoon')).toBe(true)
    }
  })

  it('compareSemver 与 isAppVersionCompatible 口径正确', () => {
    expect(compareSemver('1.2.0', '1.10.0')).toBeLessThan(0)
    expect(compareSemver('1.0.0', '1.0.0-beta.1')).toBeGreaterThan(0)
    expect(isAppVersionCompatible('0.5.0', '0.5.0')).toBe(true)
    expect(isAppVersionCompatible('0.4.9', '0.5.0')).toBe(false)
    expect(isAppVersionCompatible('0.0.1', undefined)).toBe(true)
  })

  it('diffPackageManifests 精准区分无权限扩张与有风险扩张', () => {
    const v1Res = validatePlatformPackageManifest(baseManifest)
    const v2PatchRes = validatePlatformPackageManifest({ ...baseManifest, version: '1.3.1' })
    const v3ExpandRes = validatePlatformPackageManifest({
      ...baseManifest,
      version: '1.4.0',
      origins: ['https://fxg.portal-alpha.com', 'https://compass.portal-alpha.com'],
      permissions: ['nav', 'dom', 'download'],
    })
    expect(v1Res.ok && v2PatchRes.ok && v3ExpandRes.ok).toBe(true)
    const v1 = (v1Res as { ok: true; manifest: PlatformPackageManifest }).manifest
    const v2 = (v2PatchRes as { ok: true; manifest: PlatformPackageManifest }).manifest
    const v3 = (v3ExpandRes as { ok: true; manifest: PlatformPackageManifest }).manifest

    const firstInstall = diffPackageManifests(undefined, v1)
    expect(firstInstall.isFirstInstall).toBe(true)
    expect(firstInstall.addedOrigins).toEqual(['https://fxg.portal-alpha.com'])
    expect(firstInstall.hasRiskExpansion).toBe(true)

    const patchDiff = diffPackageManifests(v1, v2)
    expect(patchDiff.isFirstInstall).toBe(false)
    expect(patchDiff.hasRiskExpansion).toBe(false)

    const expandDiff = diffPackageManifests(v1, v3, { nextWriteActions: ['setBudget'] })
    expect(expandDiff.hasRiskExpansion).toBe(true)
    expect(expandDiff.addedOrigins).toEqual(['https://compass.portal-alpha.com'])
    expect(expandDiff.addedPermissions).toEqual(['download'])
    expect(expandDiff.addedWriteActions).toEqual(['setBudget'])
  })

  it('findRevokedCatalogEntry 精准匹配整包吊销与特定版本吊销', () => {
    const catalog = {
      revoked: [
        { id: 'gamma', reason: 'malicious redirect', revokedAt: '2026-12-20T00:00:00.000Z' },
        { id: 'alpha', version: '1.0.0', reason: 'broken schema', revokedAt: '2026-12-21T00:00:00.000Z' },
      ],
    }
    expect(findRevokedCatalogEntry(catalog, 'gamma')?.reason).toBe('malicious redirect')
    expect(findRevokedCatalogEntry(catalog, 'gamma', '2.0.0')?.reason).toBe('malicious redirect')
    expect(findRevokedCatalogEntry(catalog, 'alpha', '1.0.0')?.reason).toBe('broken schema')
    expect(findRevokedCatalogEntry(catalog, 'alpha', '1.1.0')).toBeUndefined()
    expect(findRevokedCatalogEntry(catalog, 'alpha')).toBeUndefined()
    expect(findRevokedCatalogEntry(undefined, 'gamma')).toBeUndefined()
  })

  it('diffPackageManifests 精准检测 peerExports / peerAccess 权限扩张与缩减（0033）', () => {
    const resV1 = validatePlatformPackageManifest({
      ...baseManifest,
      version: '1.0.0',
      peerExports: { tools: ['alpha_list'], allowShareEntityBindings: false, trustPolicy: 'official' },
      peerAccess: {
        targetPackageId: 'beta-host',
        tools: ['beta_list'],
        shareEntityBindings: true,
        bindingScopes: ['scope-a'],
      },
    })
    const resV2Same = validatePlatformPackageManifest({
      ...baseManifest,
      version: '1.0.1',
      peerExports: { tools: ['alpha_list'], allowShareEntityBindings: false, trustPolicy: 'official' },
      peerAccess: {
        targetPackageId: 'beta-host',
        tools: ['beta_list'],
        shareEntityBindings: true,
        bindingScopes: ['scope-a'],
      },
    })
    const resV3AddTool = validatePlatformPackageManifest({
      ...baseManifest,
      version: '1.1.0',
      peerExports: { tools: ['alpha_list', 'alpha_import'], allowShareEntityBindings: false, trustPolicy: 'official' },
      peerAccess: {
        targetPackageId: 'beta-host',
        tools: ['beta_import'],
        shareEntityBindings: true,
        bindingScopes: ['scope-a', 'scope-b'],
      },
    })
    const resV4Shrink = validatePlatformPackageManifest({
      ...baseManifest,
      version: '1.1.1',
      peerExports: { tools: ['alpha_list'], allowShareEntityBindings: false, trustPolicy: 'official' },
      peerAccess: {
        targetPackageId: 'beta-host',
        tools: [],
        shareEntityBindings: false,
      },
    })
    const resV5WidenTrust = validatePlatformPackageManifest({
      ...baseManifest,
      version: '1.2.0',
      peerExports: { tools: ['alpha_list'], allowShareEntityBindings: false, trustPolicy: 'any' },
      peerAccess: {
        targetPackageId: 'beta-host',
        tools: ['beta_list'],
        shareEntityBindings: true,
        bindingScopes: ['scope-a'],
      },
    })
    expect(resV1.ok && resV2Same.ok && resV3AddTool.ok && resV4Shrink.ok && resV5WidenTrust.ok).toBe(true)
    const v1 = (resV1 as { ok: true; manifest: PlatformPackageManifest }).manifest
    const v2Same = (resV2Same as { ok: true; manifest: PlatformPackageManifest }).manifest
    const v3AddTool = (resV3AddTool as { ok: true; manifest: PlatformPackageManifest }).manifest
    const v4Shrink = (resV4Shrink as { ok: true; manifest: PlatformPackageManifest }).manifest
    const v5WidenTrust = (resV5WidenTrust as { ok: true; manifest: PlatformPackageManifest }).manifest

    expect(resolvePackageAccess(v1)).toBe('public')
    expect(resolvePeerTrustPolicy(v1.peerExports)).toBe('official')
    expect(resolvePeerTrustPolicy(undefined)).toBe('official')

    const noChange = diffPackageManifests(v1, v2Same)
    expect(noChange.hasRiskExpansion).toBe(false)
    expect(noChange.addedPeerTools).toEqual([])
    expect(noChange.removedPeerTools).toEqual([])
    expect(noChange.addedPeerBindingScopes).toEqual([])
    expect(noChange.addedPeerExports).toEqual([])

    const expanded = diffPackageManifests(v1, v3AddTool)
    expect(expanded.hasRiskExpansion).toBe(true)
    expect(expanded.addedPeerTools).toEqual(['beta-host:beta_import'])
    expect(expanded.removedPeerTools).toEqual(['beta-host:beta_list'])
    expect(expanded.addedPeerBindingScopes).toEqual(['beta-host:scope-b'])
    expect(expanded.addedPeerExports).toEqual(['alpha_import'])

    const shrunk = diffPackageManifests(v1, v4Shrink)
    expect(shrunk.hasRiskExpansion).toBe(false)
    expect(shrunk.removedPeerTools).toEqual(['beta-host:beta_list'])

    const widenedTrust = diffPackageManifests(v1, v5WidenTrust)
    expect(widenedTrust.hasRiskExpansion).toBe(true)

    // shareEntityBindings: false -> true（即使 bindingScopes 不变）必须触发 addedPeerBindingScopes 与 hasRiskExpansion
    const resShareOff = validatePlatformPackageManifest({
      ...baseManifest,
      version: '1.0.0',
      peerAccess: {
        targetPackageId: 'beta-host',
        tools: ['beta_list'],
        shareEntityBindings: false,
        bindingScopes: ['scope-a'],
      },
    })
    const resShareOn = validatePlatformPackageManifest({
      ...baseManifest,
      version: '1.0.1',
      peerAccess: {
        targetPackageId: 'beta-host',
        tools: ['beta_list'],
        shareEntityBindings: true,
        bindingScopes: ['scope-a'],
      },
    })
    expect(resShareOff.ok && resShareOn.ok).toBe(true)
    const shareOff = (resShareOff as { ok: true; manifest: PlatformPackageManifest }).manifest
    const shareOn = (resShareOn as { ok: true; manifest: PlatformPackageManifest }).manifest
    const shareFlipDiff = diffPackageManifests(shareOff, shareOn)
    expect(shareFlipDiff.addedPeerBindingScopes).toEqual(['beta-host:scope-a'])
    expect(shareFlipDiff.hasRiskExpansion).toBe(true)
  })
})
