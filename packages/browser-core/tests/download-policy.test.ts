/**
 * 危险文件下载提示策略单测（M1a 0029 §2.7；只做提示，不做杀毒 / 信誉查询）。
 */
import { describe, expect, it } from 'vitest'
import {
  classifyDownloadRisk,
  downloadExtension,
  downloadNameWithSuffix,
  DANGEROUS_DOWNLOAD_EXTENSIONS,
  sanitizeDownloadFileName,
} from '../src/download-policy'

describe('下载安全策略：危险扩展名提示', () => {
  it('可执行 / 脚本类扩展名需要确认', () => {
    for (const extension of DANGEROUS_DOWNLOAD_EXTENSIONS) {
      const risk = classifyDownloadRisk(`setup.${extension}`)
      expect(risk.needsConfirmation, `${extension} 应需要确认`).toBe(true)
      expect(risk.extension).toBe(extension)
    }
  })

  it('大小写与路径不影响判定', () => {
    expect(classifyDownloadRisk('C:\\Users\\x\\Downloads\\Setup.EXE').needsConfirmation).toBe(true)
    expect(classifyDownloadRisk('/tmp/payload.DmG').extension).toBe('dmg')
  })

  it('普通文件与无扩展名不提示', () => {
    expect(classifyDownloadRisk('report.xlsx')).toEqual({ needsConfirmation: false, extension: null })
    expect(classifyDownloadRisk('data.csv').needsConfirmation).toBe(false)
    expect(classifyDownloadRisk('README').needsConfirmation).toBe(false)
    expect(classifyDownloadRisk('archive.tar.gz').needsConfirmation).toBe(false)
    expect(classifyDownloadRisk('trailing.').needsConfirmation).toBe(false)
  })

  it('扩展名解析只取最后一段', () => {
    expect(downloadExtension('a.b.c.exe')).toBe('exe')
    expect(downloadExtension('no-extension')).toBe('')
    expect(downloadExtension('')).toBe('')
  })
})

describe('下载落盘文件名消毒', () => {
  it('只保留基础名，挡住路径穿越', () => {
    expect(sanitizeDownloadFileName('../../Library/evil.sh')).toBe('evil.sh')
    expect(sanitizeDownloadFileName('..\\..\\Windows\\x.exe')).toBe('x.exe')
    expect(sanitizeDownloadFileName('/etc/passwd')).toBe('passwd')
    expect(sanitizeDownloadFileName('C:\\Users\\me\\报表.xlsx')).toBe('报表.xlsx')
  })

  it('清掉控制字符与首尾空白，空名回落', () => {
    expect(sanitizeDownloadFileName('a\u0000b.txt')).toBe('ab.txt')
    expect(sanitizeDownloadFileName('  report.pdf  ')).toBe('report.pdf')
    expect(sanitizeDownloadFileName('')).toBe('download')
    expect(sanitizeDownloadFileName('.')).toBe('download')
    expect(sanitizeDownloadFileName('..')).toBe('download')
    expect(sanitizeDownloadFileName('dir/')).toBe('download')
    expect(sanitizeDownloadFileName('a:b?.txt')).toBe('a_b_.txt')
    expect(sanitizeDownloadFileName('report.pdf. ')).toBe('report.pdf')
  })

  it('超长名截断但仍保留扩展名', () => {
    const name = `${'a'.repeat(400)}.tar.gz`
    const sanitized = sanitizeDownloadFileName(name)
    expect(sanitized.length).toBeLessThanOrEqual(180)
    expect(sanitized.endsWith('.gz')).toBe(true)
  })

  it('同名候选名按 Chrome 习惯加序号', () => {
    expect(downloadNameWithSuffix('report.pdf', 0)).toBe('report.pdf')
    expect(downloadNameWithSuffix('report.pdf', 2)).toBe('report (2).pdf')
    expect(downloadNameWithSuffix('README', 1)).toBe('README (1)')
  })
})
