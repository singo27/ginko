/**
 * 平台包清单契约（v0.6.0 单一真源复用 `@ginko/plugin-sdk` + 桌面端独有 semver/权限 Diff 辅助函数）。
 *
 * 纯度：零 `node:` / `electron` / `vue` / 第三方运行时依赖。
 */
import { PACKAGE_SEMVER_PATTERN, type PlatformPackageManifest } from '@ginko/plugin-sdk'

export {
  DEFAULT_PACKAGE_ACCESS,
  isPureJsExtensionEntry,
  PACKAGE_ACCESS_MODES,
  PACKAGE_ACCENTS,
  PACKAGE_CATEGORIES,
  PURE_JS_EXTENSION_ENTRY_RE,
  resolvePackageAccess,
  validatePlatformPackageManifest,
  type ManifestIssue,
  type ManifestIssueCode,
  type ManifestValidationResult,
  type NativeRuntimeManifestRef,
  type PackageAccess,
  type PackageAccent,
  type PackageCategory,
  type PlatformPackageAuthor,
  type PlatformPackageCompatibility,
  type PlatformPackageDisplay,
  type PlatformPackageDisplayPortal,
  type PlatformPackageDisplayScript,
  type PlatformPackageDownload,
  type PlatformPackageIdentityProbe,
  type PlatformPackageManifest,
  type PlatformPackagePlatform,
} from '@ginko/plugin-sdk'

/** 升级 / 安装前的机械权限 Diff（纯函数计算，不可由远程描述伪造）。 */
export type PackagePermissionDiff = {
  isFirstInstall: boolean
  addedOrigins: readonly string[]
  removedOrigins: readonly string[]
  addedDownloadHosts: readonly string[]
  removedDownloadHosts: readonly string[]
  addedWriteActions: readonly string[]
  addedCompanion: boolean
  addedNativeRuntimes: boolean
  extendsPackageChanged: boolean
  hasRiskExpansion: boolean
}

const NUMERIC_IDENT_PATTERN = /^\d+$/

function parseSemverParts(version: string): { core: number[]; prerelease: string } {
  const plus = version.indexOf('+')
  const withoutBuild = plus === -1 ? version : version.slice(0, plus)
  const dash = withoutBuild.indexOf('-')
  const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash)
  const prerelease = dash === -1 ? '' : withoutBuild.slice(dash + 1)
  return {
    core: core.split('.').map((part) => Number.parseInt(part, 10)),
    prerelease,
  }
}

function comparePrerelease(left: string, right: string): number {
  const leftIds = left.split('.')
  const rightIds = right.split('.')
  const minLength = Math.min(leftIds.length, rightIds.length)
  for (let index = 0; index < minLength; index += 1) {
    const a = leftIds[index]!
    const b = rightIds[index]!
    if (a === b) continue
    const aNum = NUMERIC_IDENT_PATTERN.test(a)
    const bNum = NUMERIC_IDENT_PATTERN.test(b)
    if (aNum && bNum) {
      const diff = Number(a) - Number(b)
      if (diff !== 0) return diff < 0 ? -1 : 1
      continue
    }
    if (aNum) return -1
    if (bNum) return 1
    return a < b ? -1 : 1
  }
  if (leftIds.length === rightIds.length) return 0
  return leftIds.length < rightIds.length ? -1 : 1
}

/** 比较两个 semver（主版本/次版本/修订号数值比较；正式版高于预发布版）。 */
export function compareSemver(left: string, right: string): number {
  const leftParsed = parseSemverParts(left)
  const rightParsed = parseSemverParts(right)
  const length = Math.max(leftParsed.core.length, rightParsed.core.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (leftParsed.core[index] ?? 0) - (rightParsed.core[index] ?? 0)
    if (diff !== 0) return diff
  }
  if (leftParsed.prerelease === rightParsed.prerelease) return 0
  if (leftParsed.prerelease === '') return 1
  if (rightParsed.prerelease === '') return -1
  return comparePrerelease(leftParsed.prerelease, rightParsed.prerelease)
}

/** 判定当前浏览器底座版本是否满足插件声明的 `minAppVersion`。 */
export function isAppVersionCompatible(appVersion: string, minAppVersion: string | undefined): boolean {
  if (minAppVersion === undefined || minAppVersion.trim() === '') return true
  if (!PACKAGE_SEMVER_PATTERN.test(appVersion) || !PACKAGE_SEMVER_PATTERN.test(minAppVersion)) return false
  return compareSemver(appVersion, minAppVersion) >= 0
}

/**
 * 机械计算两个包版本之间的权限/风险 Diff（纯函数，不可由远程描述伪造）。
 */
export function diffPackageManifests(
  prev: PlatformPackageManifest | undefined,
  next: PlatformPackageManifest,
  extras: {
    prevWriteActions?: readonly string[]
    nextWriteActions?: readonly string[]
    prevHasCompanion?: boolean
    nextHasCompanion?: boolean
    prevHasNativeRuntimes?: boolean
    nextHasNativeRuntimes?: boolean
  } = {},
): PackagePermissionDiff {
  const prevOrigins = new Set(prev?.origins ?? [])
  const nextOrigins = new Set(next.origins)
  const addedOrigins = [...nextOrigins].filter((item) => !prevOrigins.has(item))
  const removedOrigins = [...prevOrigins].filter((item) => !nextOrigins.has(item))

  const prevHosts = new Set(prev?.download?.allowedHosts ?? [])
  const nextHosts = new Set(next.download?.allowedHosts ?? [])
  const addedDownloadHosts = [...nextHosts].filter((item) => !prevHosts.has(item))
  const removedDownloadHosts = [...prevHosts].filter((item) => !nextHosts.has(item))

  const prevWrites = new Set(extras.prevWriteActions ?? [])
  const nextWrites = new Set(extras.nextWriteActions ?? [])
  const addedWriteActions = [...nextWrites].filter((item) => !prevWrites.has(item))

  const prevHasCompanion = extras.prevHasCompanion === true
  const nextHasCompanion = extras.nextHasCompanion === true
  const addedCompanion = !prevHasCompanion && nextHasCompanion

  const prevHasNative = extras.prevHasNativeRuntimes ?? (prev?.nativeRuntimes?.length ?? 0) > 0
  const nextHasNative = extras.nextHasNativeRuntimes ?? (next.nativeRuntimes?.length ?? 0) > 0
  const addedNativeRuntimes = !prevHasNative && nextHasNative

  const extendsPackageChanged = prev !== undefined && prev.extendsPackage !== next.extendsPackage

  const hasRiskExpansion =
    addedOrigins.length > 0 ||
    addedDownloadHosts.length > 0 ||
    addedWriteActions.length > 0 ||
    addedCompanion ||
    addedNativeRuntimes ||
    extendsPackageChanged

  return {
    isFirstInstall: prev === undefined,
    addedOrigins,
    removedOrigins,
    addedDownloadHosts,
    removedDownloadHosts,
    addedWriteActions,
    addedCompanion,
    addedNativeRuntimes,
    extendsPackageChanged,
    hasRiskExpansion,
  }
}
