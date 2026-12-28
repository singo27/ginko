#!/usr/bin/env node
/**
 * 托管插件源契约门禁（`docs/decisions/05-packages-rpa-and-data.md`）：
 * 取代旧 `0054` 的静态 `BUILTIN_PLATFORM_PACKAGES` 双源比对，改为直接对
 * `<src>/<id>@<semver>/`（默认 `examples/hello-plugin`）插件清单与声明做强校验，并保证桌面安装包零内置插件目录。
 *
 * 用法：node scripts/check-packages.mjs [--require-assets]
 */
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const requireFromDesktop = createRequire(join(ROOT, 'apps/desktop/package.json'))
const { load: loadYaml } = requireFromDesktop('js-yaml')

function resolvePackagesSrcRel() {
  const srcIdx = process.argv.indexOf('--src')
  if (srcIdx >= 0 && process.argv[srcIdx + 1]) return process.argv[srcIdx + 1]
  const envSrc = process.env['GINKO_PACKAGES_SRC_DIR']?.trim()
  if (envSrc) return envSrc
  return 'examples/hello-plugin'
}

const OFFICIAL_ROOT = resolvePackagesSrcRel()
const LEGACY_BUNDLED_ROOT = 'apps/desktop/packages'
const requireAssets = process.argv.includes('--require-assets')

const DIRECTORY_NAME_PATTERN = /^([a-z][a-z0-9-]*)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const ALLOWED_ACCENTS = new Set(['slate', 'orange', 'rose', 'indigo', 'emerald', 'amber', 'sky', 'violet'])
const ALLOWED_CATEGORIES = new Set(['ecommerce', 'social', 'marketing', 'analytics', 'tools'])
const errors = []

function fail(message) {
  errors.push(message)
}

function checkNoLegacyBundledPackages() {
  const legacyDir = join(ROOT, LEGACY_BUNDLED_ROOT)
  if (existsSync(legacyDir)) {
    fail(`${LEGACY_BUNDLED_ROOT} 不得存在（0064 纯净底座零内置，官方插件请放 ${OFFICIAL_ROOT}/）`)
  }
}

function checkTreeNoSymlinks(dir, relPrefix) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    const rel = `${relPrefix}/${entry.name}`
    const kind = entry.isSymbolicLink() || entry.isDirectory() || entry.isFile() ? entry : lstatSync(full)
    if (kind.isSymbolicLink()) {
      fail(`${rel}：官方插件源码禁止包含符号链接`)
      continue
    }
    if (kind.isDirectory()) {
      checkTreeNoSymlinks(full, rel)
    } else if (!kind.isFile()) {
      fail(`${rel}：官方插件源码只允许普通文件与目录`)
    }
  }
}

function validateOfficialManifest(manifest, dirName) {
  const where = `${OFFICIAL_ROOT}/${dirName}/package.yaml`
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    fail(`${where}：清单必须是对象`)
    return
  }
  const {
    id,
    version,
    sdk,
    kind,
    compatibility,
    display,
    origins,
    download,
    extendsPackage,
    extensionEntry,
    nativeRuntimes,
  } = manifest
  if (typeof id !== 'string' || typeof version !== 'string' || `${id}@${version}` !== dirName) {
    fail(`${where}：manifest 身份 ${String(id)}@${String(version)} 与目录名 ${dirName} 不一致`)
  }
  if (sdk !== 1) fail(`${where}：sdk 必须为 1`)
  if (kind !== 'platform' && kind !== 'extension') fail(`${where}：kind 必须为 platform 或 extension`)

  if (compatibility !== undefined) {
    if (typeof compatibility !== 'object' || compatibility === null || Array.isArray(compatibility)) {
      fail(`${where}：compatibility 必须是对象`)
    } else if (
      compatibility.minAppVersion !== undefined &&
      (typeof compatibility.minAppVersion !== 'string' || !SEMVER_PATTERN.test(compatibility.minAppVersion))
    ) {
      fail(`${where}：compatibility.minAppVersion 必须是合法 semver`)
    }
  }

  if (!Array.isArray(origins) || origins.some((o) => typeof o !== 'string' || o.trim() === '')) {
    fail(`${where}：origins 必须是非空字符串数组`)
  }
  const originSet = new Set(Array.isArray(origins) ? origins : [])

  if (
    extendsPackage !== undefined &&
    (typeof extendsPackage !== 'string' || !/^[a-z][a-z0-9-]*$/.test(extendsPackage))
  ) {
    fail(`${where}：extendsPackage 必须是合法包 ID`)
  }
  if (extensionEntry !== undefined) {
    if (
      typeof extensionEntry !== 'string' ||
      extensionEntry.trim() === '' ||
      isAbsolute(extensionEntry) ||
      extensionEntry.includes('..') ||
      extensionEntry.includes('\\') ||
      extensionEntry.split('/').some((seg) => seg === '' || seg.startsWith('.')) ||
      !/\.(?:cjs|mjs|js)$/i.test(extensionEntry)
    ) {
      fail(`${where}：extensionEntry 必须是安全的包内纯 JS 相对路径（仅允许 .cjs / .mjs / .js）`)
    }
    if (extendsPackage === undefined) {
      fail(`${where}：声明 extensionEntry 时必须同时声明 extendsPackage`)
    }
  }
  if (kind === 'extension' && extendsPackage === undefined) {
    fail(`${where}：kind: extension 必须声明 extendsPackage`)
  }
  if (extendsPackage !== undefined && extensionEntry === undefined) {
    fail(`${where}：声明 extendsPackage 时必须同时声明 extensionEntry`)
  }
  if (nativeRuntimes !== undefined) {
    if (!Array.isArray(nativeRuntimes)) {
      fail(`${where}：nativeRuntimes 必须是数组`)
    } else {
      for (const [idx, rt] of nativeRuntimes.entries()) {
        if (!rt || typeof rt !== 'object' || Array.isArray(rt)) {
          fail(`${where}：nativeRuntimes[${idx}] 必须是对象`)
          continue
        }
        const keys = Object.keys(rt)
        if (keys.some((k) => k !== 'manifestPath')) {
          fail(`${where}：nativeRuntimes[${idx}] 仅允许 manifestPath 字段（禁止已退役字段）`)
        }
        const mp = typeof rt.manifestPath === 'string' ? rt.manifestPath.trim() : ''
        if (
          mp === '' ||
          isAbsolute(mp) ||
          mp.includes('..') ||
          mp.includes('\\') ||
          !mp.endsWith('.json') ||
          mp.split('/').some((seg) => seg === '' || seg.startsWith('.'))
        ) {
          fail(`${where}：nativeRuntimes[${idx}].manifestPath 必须是安全的包内 .json 相对路径`)
        }
      }
    }
  }

  if (download !== undefined) {
    if (typeof download !== 'object' || download === null || Array.isArray(download)) {
      fail(`${where}：download 必须是对象`)
    } else if (download.allowedHosts !== undefined) {
      if (!Array.isArray(download.allowedHosts) || download.allowedHosts.length === 0) {
        fail(`${where}：download.allowedHosts 若声明必须是非空数组`)
      } else {
        for (const host of download.allowedHosts) {
          if (typeof host !== 'string' || host.trim() === '' || /[*:/\s]/.test(host)) {
            fail(`${where}：download.allowedHosts 仅允许精确域名（禁通配符/协议/路径）：${String(host)}`)
          }
        }
      }
    }
  }

  if (typeof display !== 'object' || display === null || Array.isArray(display)) {
    fail(`${where}：官方托管插件必须声明完整的 display 元数据`)
    return
  }
  if (typeof display.name !== 'string' || display.name.trim() === '') fail(`${where}：display.name 必须非空`)
  if (
    typeof display.shortBadge !== 'string' ||
    [...display.shortBadge].length === 0 ||
    [...display.shortBadge].length > 4
  ) {
    fail(`${where}：display.shortBadge 必须是 1–4 字非空字符串`)
  }
  if (typeof display.accent !== 'string' || !ALLOWED_ACCENTS.has(display.accent)) {
    fail(`${where}：display.accent 必须属于安全色板枚举`)
  }
  if (typeof display.description !== 'string' || display.description.trim() === '') {
    fail(`${where}：display.description 必须非空`)
  }
  if (
    display.category !== undefined &&
    (typeof display.category !== 'string' || !ALLOWED_CATEGORIES.has(display.category))
  ) {
    fail(`${where}：display.category 必须属于分类闭集`)
  }
  if (display.comingSoon !== undefined && typeof display.comingSoon !== 'boolean') {
    fail(`${where}：display.comingSoon 必须是布尔值`)
  }
  if (!Array.isArray(display.portals)) {
    fail(`${where}：display.portals 必须是数组`)
    return
  }
  for (const [index, portal] of display.portals.entries()) {
    const pWhere = `${where} display.portals[${index}]`
    if (typeof portal !== 'object' || portal === null) {
      fail(`${pWhere}：必须是对象`)
      continue
    }
    if (typeof portal.name !== 'string' || portal.name.trim() === '') fail(`${pWhere}：name 必须非空`)
    if (typeof portal.desc !== 'string' || portal.desc.trim() === '') fail(`${pWhere}：desc 必须非空`)
    if (typeof portal.url !== 'string') {
      fail(`${pWhere}：url 必须是字符串`)
      continue
    }
    let parsed
    try {
      parsed = new URL(portal.url)
    } catch {
      fail(`${pWhere}：url 不可解析：${portal.url}`)
      continue
    }
    const localhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && localhost)) {
      fail(`${pWhere}：url 只允许 https（http://localhost 例外）：${portal.url}`)
    } else if (!originSet.has(parsed.origin)) {
      fail(`${pWhere}：origin（${parsed.origin}）未声明在 manifest.origins 中`)
    }
  }
}

function checkOfficialPackages() {
  const root = isAbsolute(OFFICIAL_ROOT) ? OFFICIAL_ROOT : join(ROOT, OFFICIAL_ROOT)
  if (!existsSync(root)) {
    if (requireAssets) fail(`${OFFICIAL_ROOT}：--require-assets 要求官方插件目录存在，但目录缺失`)
    else console.log(`check-packages: SKIP（${OFFICIAL_ROOT} 不存在）`)
    return 0
  }

  const entries = readdirSync(root).filter((name) => !name.startsWith('.'))
  let checked = 0
  for (const name of entries) {
    const dir = join(root, name)
    if (!lstatSync(dir).isDirectory()) {
      fail(`${OFFICIAL_ROOT}/${name}：根目录下只允许 <id>@<semver> 目录`)
      continue
    }
    if (!DIRECTORY_NAME_PATTERN.test(name)) {
      fail(`${OFFICIAL_ROOT}/${name}：目录名必须是 <id>@<semver>`)
      continue
    }
    checkTreeNoSymlinks(dir, `${OFFICIAL_ROOT}/${name}`)

    const manifestPath = join(dir, 'package.yaml')
    if (!existsSync(manifestPath)) {
      fail(`${OFFICIAL_ROOT}/${name}：缺少 package.yaml`)
      continue
    }

    let parsed
    try {
      parsed = loadYaml(readFileSync(manifestPath, 'utf8'))
    } catch (error) {
      fail(
        `${OFFICIAL_ROOT}/${name}/package.yaml：YAML 解析失败（${error instanceof Error ? error.message : String(error)}）`,
      )
      continue
    }

    validateOfficialManifest(parsed, name)
    validateBundledCompanionIfPresent(dir, name, parsed)
    checked += 1
  }

  if (checked === 0 && requireAssets) {
    fail(`${OFFICIAL_ROOT}：目录存在但没有任何合法 <id>@<semver> 官方插件`)
  }
  return checked
}

function validateBundledCompanionIfPresent(pkgDir, dirName, manifest) {
  const companionDir = join(pkgDir, 'companion')
  const companionJsonPath = join(companionDir, 'companion.json')
  if (!existsSync(companionJsonPath)) return
  const where = `${OFFICIAL_ROOT}/${dirName}/companion/companion.json`
  let comp
  try {
    comp = JSON.parse(readFileSync(companionJsonPath, 'utf8'))
  } catch (error) {
    fail(`${where}：JSON 解析失败（${error instanceof Error ? error.message : String(error)}）`)
    return
  }
  if (typeof comp !== 'object' || comp === null || Array.isArray(comp)) {
    fail(`${where}：必须是对象`)
    return
  }
  if (comp.packageId !== manifest?.id || comp.version !== manifest?.version) {
    fail(`${where}：packageId/version 与 package.yaml 不一致`)
  }
  if (typeof comp.entry !== 'string' || comp.entry.trim() === '' || isAbsolute(comp.entry)) {
    fail(`${where}：entry 必须是相对路径`)
    return
  }
  const rootResolved = resolve(companionDir)
  const entryPath = resolve(rootResolved, comp.entry)
  if (!entryPath.startsWith(`${rootResolved}/`) && !entryPath.startsWith(`${rootResolved}\\`)) {
    fail(`${where}：entry 不得穿越 companion 目录`)
    return
  }
  if (!existsSync(entryPath)) {
    fail(`${where}：entry 文件不存在：${comp.entry}`)
  }
}

checkNoLegacyBundledPackages()
const count = checkOfficialPackages()

if (errors.length > 0) {
  console.error('check-packages: FAIL')
  for (const error of errors) console.error(`  - ${error}`)
  process.exit(1)
}
console.log(`check-packages: ok（官方插件源码 ${count} 个，底座零内置校验通过）`)
