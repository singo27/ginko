/**
 * 官方包资产打包校验（M15）：源目录必须只含 `<id>@<semver>/` 且各含 `package.yaml`；
 * 产物要做集合相等（多出来的目录同样致命——运行期会整体 `INVALID_SOURCE`）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  officialPackagesExtraResources,
  stageLegalFiles,
  trayIconExtraResource,
  verifyExtraResourcesCopied,
} from '../../scripts/package-staging.mjs'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ginko-packaging-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function makePackage(root: string, name: string, withManifest = true): void {
  mkdirSync(join(root, name), { recursive: true })
  if (withManifest) writeFileSync(join(root, name, 'package.yaml'), 'id: x\n', 'utf8')
}

describe('stageLegalFiles & officialPackagesExtraResources', () => {
  it('将仓库根 MPL-2.0 LICENSE 与 THIRD_PARTY_NOTICES.txt 打入 staging 目录', () => {
    const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
    const stageDir = tempDir()
    stageLegalFiles({ desktopRoot, stageDir })
    expect(readFileSync(join(stageDir, 'LICENSE'), 'utf8')).toContain('Mozilla Public License')
    const notices = readFileSync(join(stageDir, 'THIRD_PARTY_NOTICES.txt'), 'utf8')
    expect(notices).toContain('Vue.js')
    expect(notices).toContain('Electron & Chromium')
  })

  it('零内置平台包检查通过，若误存在 apps/desktop/packages 则立即报错阻断', () => {
    const fakeDesktop = tempDir()
    expect(officialPackagesExtraResources({ desktopRoot: fakeDesktop, log: () => undefined })).toEqual([])
    mkdirSync(join(fakeDesktop, 'packages'), { recursive: true })
    expect(() => officialPackagesExtraResources({ desktopRoot: fakeDesktop, log: () => undefined })).toThrow(/0064/)
  })
})

describe('verifyExtraResourcesCopied', () => {
  it('产物缺项或多出项都失败', () => {
    const source = tempDir()
    makePackage(source, 'alpha@0.1.0')
    const resources = tempDir()
    const extraResources = [{ from: source, to: 'packages' }]

    // 缺项
    mkdirSync(join(resources, 'packages'), { recursive: true })
    expect(() => verifyExtraResourcesCopied({ resourcesDir: resources, extraResources })).toThrow(/缺失/)

    // 多出项（来源没有、产物有）
    makePackage(join(resources, 'packages'), 'alpha@0.1.0')
    makePackage(join(resources, 'packages'), 'stray@0.0.1')
    expect(() => verifyExtraResourcesCopied({ resourcesDir: resources, extraResources })).toThrow(/stray@0\.0\.1/)
  })

  it('单文件条目（托盘图标）：缺文件或字节不一致都失败，一致时通过', () => {
    const resources = tempDir()
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const sourceFile = join(tempDir(), 'icon.png')
    writeFileSync(sourceFile, bytes)
    const extraResources = [{ from: sourceFile, to: 'tray-icon.png' }]

    expect(() => verifyExtraResourcesCopied({ resourcesDir: resources, extraResources })).toThrow(/未复制/)

    writeFileSync(join(resources, 'tray-icon.png'), bytes)
    expect(() => verifyExtraResourcesCopied({ resourcesDir: resources, extraResources })).not.toThrow()

    writeFileSync(join(resources, 'tray-icon.png'), Buffer.from([0x89]))
    expect(() => verifyExtraResourcesCopied({ resourcesDir: resources, extraResources })).toThrow(/不一致/)
  })

  it('trayIconExtraResource 指向专用 build/tray-icon.png 且 build.mjs 同步复制三平台托盘图标', () => {
    const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
    const entry = trayIconExtraResource(desktopRoot)
    expect(entry).toEqual({
      from: join(desktopRoot, 'build', 'tray-icon.png'),
      to: 'tray-icon.png',
    })
    expect(existsSync(entry.from)).toBe(true)
    const buildScript = readFileSync(join(desktopRoot, 'scripts', 'build.mjs'), 'utf8')
    for (const asset of ['tray-icon.png', 'tray-iconTemplate.png', 'tray-iconTemplate@2x.png']) {
      expect(existsSync(join(desktopRoot, 'build', asset))).toBe(true)
      expect(buildScript).toContain(asset)
    }
  })

  it('verifyPackagedDesktopRuntime 调用 asar.extractFile 使用跨平台 path.join，避免 Windows 正斜杠查找失败', () => {
    const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
    const stagingScript = readFileSync(join(desktopRoot, 'scripts', 'package-staging.mjs'), 'utf8')
    expect(stagingScript).toContain("asar.extractFile(asarPath, join('dist', 'electron', 'main.cjs'))")
    expect(stagingScript).not.toContain("asar.extractFile(asarPath, 'dist/electron/main.cjs')")
  })
})
