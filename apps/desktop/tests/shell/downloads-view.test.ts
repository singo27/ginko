/** 下载条目展示口径单测：中文状态、未知总量、动作可见性与进度边界。 */
import { describe, expect, it } from 'vitest'
import { describeDownload, downloadHostLabel } from '../../src/shell/downloads-view'

describe('下载展示口径', () => {
  it('四种状态都有中文文案与色调', () => {
    expect(describeDownload({ state: 'progressing', receivedBytes: 10, totalBytes: 100 }).stateLabel).toBe('下载中')
    expect(describeDownload({ state: 'completed', receivedBytes: 100, totalBytes: 100 }).stateLabel).toBe('已完成')
    expect(describeDownload({ state: 'cancelled', receivedBytes: 10, totalBytes: 100 }).stateLabel).toBe('已取消')
    expect(describeDownload({ state: 'interrupted', receivedBytes: 10, totalBytes: 100 }).stateLabel).toBe('已中断')
  })

  it('进度只在进行中展示，并夹在 0–100', () => {
    expect(describeDownload({ state: 'progressing', receivedBytes: 25, totalBytes: 100 }).progressPercent).toBe(25)
    expect(describeDownload({ state: 'progressing', receivedBytes: 0, totalBytes: 100 }).progressPercent).toBe(0)
    expect(describeDownload({ state: 'progressing', receivedBytes: 200, totalBytes: 100 }).progressPercent).toBe(100)
    expect(describeDownload({ state: 'completed', receivedBytes: 100, totalBytes: 100 }).progressPercent).toBeNull()
  })

  it('总量未知（0 / 非有限）时只显示已下载并标注未知', () => {
    const view = describeDownload({ state: 'progressing', receivedBytes: 2048, totalBytes: 0 })
    expect(view.progressPercent).toBeNull()
    expect(view.sizeLabel).toBe('2.0 KB（总大小未知）')
    expect(
      describeDownload({ state: 'progressing', receivedBytes: 1, totalBytes: Number.NaN }).progressPercent,
    ).toBeNull()
  })

  it('动作可见性跟状态绑定', () => {
    expect(describeDownload({ state: 'progressing', receivedBytes: 1, totalBytes: 2 })).toMatchObject({
      canOpen: false,
      canCancel: true,
      canRetry: false,
      canReveal: false,
    })
    expect(describeDownload({ state: 'completed', receivedBytes: 2, totalBytes: 2 })).toMatchObject({
      canOpen: true,
      canCancel: false,
      canRetry: false,
      canReveal: true,
    })
    expect(describeDownload({ state: 'interrupted', receivedBytes: 1, totalBytes: 2 })).toMatchObject({
      canOpen: false,
      canCancel: false,
      canRetry: true,
      canReveal: true,
    })
    expect(describeDownload({ state: 'cancelled', receivedBytes: 1, totalBytes: 2 }).canRetry).toBe(true)
  })

  it('主机名解析坏 URL 不抛错', () => {
    expect(downloadHostLabel('https://example.com/a.zip')).toBe('example.com')
    expect(downloadHostLabel('not a url')).toBe('')
  })
})
