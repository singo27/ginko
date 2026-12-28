/**
 * 设置分栏白名单单测：个人数据三栏（下载 / 历史 / 书签）随 `0050` 进入 `SettingsSectionView`。
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_DATA_PANEL_ID, isDataPanelId } from '@ginko/desktop-contracts'
import { isSettingsSection } from '../../src/main/bedrock/tab-summary'

describe('isSettingsSection', () => {
  it('接受全部现行设置分栏', () => {
    const sections = [
      'packages',
      'pairing',
      'identities',
      'appearance',
      'downloads',
      'history',
      'bookmarks',
      'passwords',
      'records',
      'migration',
      'diagnostics',
      'system',
      'about',
    ]
    for (const section of sections) expect(isSettingsSection(section)).toBe(true)
  })

  it('拒绝旧个人数据 app 路由与未知值', () => {
    expect(isSettingsSection('browse')).toBe(false)
    expect(isSettingsSection('theatre')).toBe(false)
    expect(isSettingsSection('bookmarks-page')).toBe(false)
    expect(isSettingsSection('')).toBe(false)
    expect(isSettingsSection(null)).toBe(false)
  })
})

describe('isDataPanelId（`docs/design/01-browser/window-and-surface.md` §3 插件工作台安全路由标识符）', () => {
  it('接受默认与插件自定义安全面板标识符', () => {
    expect(DEFAULT_DATA_PANEL_ID).toBe('overview')
    for (const panel of ['overview', 'analytics', 'coverage', 'imports', 'custom_tab-1'] as const) {
      expect(isDataPanelId(panel)).toBe(true)
    }
  })

  it('拒绝壳层保留视图态、越界字符与非字符串输入（main 的 ui_setViewMode 校验同源）', () => {
    expect(isDataPanelId('browse')).toBe(false)
    expect(isDataPanelId('session')).toBe(false)
    expect(isDataPanelId('settings')).toBe(false)
    expect(isDataPanelId('theatre')).toBe(false)
    expect(isDataPanelId('../escape')).toBe(false)
    expect(isDataPanelId('123-num-head')).toBe(false)
    expect(isDataPanelId('')).toBe(false)
    expect(isDataPanelId(null)).toBe(false)
    expect(isDataPanelId(undefined)).toBe(false)
    expect(isDataPanelId(42)).toBe(false)
  })
})
