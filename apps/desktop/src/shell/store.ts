/**
 * 壳层全局状态（Pinia）：main 推送投影的只读镜像 + 纯 ephemeral UI。
 *
 * 规则（`docs/design/01-browser/window-and-surface.md` §9、W1 / W2、I9）：
 * - 视图模式、浮层栈、主题偏好、一次性提示全部由 main 持有；壳层只读投影、只发意图；
 * - 组件直接读 `ui.surfaces` / `viewMode`，禁止 `LegacyOverlay` 与 `*Open` 布尔派生。
 *
 * 拆分模块：
 * - `store-types.ts`：状态类型、初始态与视图模式转换；
 * - `store-snapshot-sharing.ts`：结构共享、`WeakMap` 索引缓存与三平面投影落态；
 * - `store-sidebar-bridge.ts`：侧栏展开/收起 1:1 视口快照桥接状态机；
 * - `store-commands.ts`：主进程 `UiCommand` 分发器。
 */
import { markRaw } from 'vue'
import { defineStore } from 'pinia'
import type {
  AddressBarPinKey,
  BookmarkScope,
  CloseBehavior,
  CommandInput,
  CommandName,
  CommandOutput,
  DataPanelId,
  DipDelta,
  InvokeResult,
  NoticeSeverity,
  Outbound,
  OverlayAnchorRect,
  ShellSnapshot,
  ShellUiCommandName,
  ShellUiInput,
  ShellUiOutput,
  SurfaceRequest,
  SurfaceSpec,
  ThemePreference,
  UiCommand,
  ViewportRect,
  WindowProjection,
  WindowViewModeView,
} from '@ginko/desktop-contracts'
import { DEFAULT_DATA_PANEL_ID, resolveEffectiveTheme } from '@ginko/desktop-contracts'
import { getBridge, invokeShellUi } from './bridge'
import { dispatchUiCommand } from './store-commands'
import {
  abortSidebarBridge as abortSidebarBridgeState,
  finishSidebarTransition as finishSidebarTransitionState,
  registerViewportMeasurer as registerViewportMeasurerFn,
  toggleSidebarCollapsed as toggleSidebarCollapsedState,
} from './store-sidebar-bridge'
import {
  applyOverlayNoticesState,
  applyOverlaySurfacesState,
  applyProjectionState,
  applySnapshotState,
  lookupSessionById,
  lookupTabById,
  shallowEqualRecord,
} from './store-snapshot-sharing'
import {
  applyViewMode,
  createInitialShellState,
  defaultToolbarAnchorRect,
  pickStartedPackageId,
  systemPrefersDark,
  type PackageId,
  type PersonalDataSection,
  type RightViewMode,
  type SettingsSection,
  type ShellTheme,
  type UiState,
} from './store-types'

export { shallowEqualRecord }
export type { PackageId, PersonalDataSection, RightViewMode, SettingsSection, ShellTheme, UiState }

export const useShellStore = defineStore('shell', {
  state: createInitialShellState,
  getters: {
    sessions(state) {
      return state.snapshot?.sessions ?? state.overlaySessions
    },
    activeSession(state) {
      const id = state.snapshot?.window.activeSessionId ?? state.overlayActiveSessionId
      const sessions = state.snapshot?.sessions ?? state.overlaySessions
      return lookupSessionById(sessions, id)
    },
    tabs(state) {
      return state.snapshot?.window.tabs ?? state.overlayTabs
    },
    activeTab(state) {
      if (state.snapshot === null) return state.overlayActiveTab
      return lookupTabById(state.snapshot.window.tabs, state.snapshot.window.activeTabId)
    },
    maxVisibleTabsPerSession(state) {
      return state.snapshot?.window.maxVisibleTabsPerSession ?? 50
    },
    activeTabBookmarked(state) {
      return state.snapshot?.window.activeTabBookmarked ?? false
    },
    bookmarksRevision(state) {
      return state.snapshot?.window.bookmarksRevision ?? state.overlayBookmarksRevision
    },
    defaultBookmarkScope(state): BookmarkScope {
      return state.snapshot?.app.preferences.defaultBookmarkScope ?? state.overlayDefaultBookmarkScope
    },
    downloads(state) {
      return state.snapshot?.window.downloads ?? []
    },
    downloadsRevision(state) {
      return state.overlayDownloadsRevision
    },
    hasActiveDownloads(state) {
      if (state.snapshot !== null) {
        return state.snapshot.window.downloads.some((item) => item.state === 'progressing')
      }
      return state.overlayHasActiveDownloads
    },
    activeDownloadCount(state) {
      if (state.snapshot !== null) {
        return state.snapshot.window.downloads.filter((item) => item.state === 'progressing').length
      }
      return state.overlayActiveDownloadCount
    },
    find(state) {
      return state.snapshot?.window.find ?? state.overlayFind
    },
    canGoBack(state) {
      return state.snapshot?.window.canGoBack ?? false
    },
    canGoForward(state) {
      return state.snapshot?.window.canGoForward ?? false
    },
    isDefaultBrowser(state) {
      return state.snapshot?.app.isDefaultBrowser ?? false
    },
    platform(state) {
      return state.snapshot?.app.platform ?? state.overlayPlatform
    },
    windowMaximized(state): boolean {
      return state.snapshot?.window.maximized === true
    },
    installedPackages(state) {
      return state.snapshot?.app.installedPackages ?? state.overlayInstalledPackages
    },
    packageStore(state) {
      return state.snapshot?.app.packageStore ?? null
    },
    startedPackageIds(state) {
      return state.snapshot?.app.startedPackageIds ?? state.overlayStartedPackageIds
    },
    windows(state) {
      return state.snapshot?.windows ?? []
    },
    /** 栈顶浮层（按键路由 / 决定解析用）。 */
    topSurface(state): SurfaceSpec | null {
      const list = state.ui.surfaces
      return list[list.length - 1] ?? null
    },
  },
  actions: {
    applySnapshot(snapshot: ShellSnapshot) {
      applySnapshotState(this.$state, snapshot)
    },
    applyProjection(projection: WindowProjection, force = false) {
      applyProjectionState(this.$state, projection, force)
    },
    applyOutbound(outbound: Outbound) {
      const state = this.$state
      if (outbound.t === 'welcome') {
        state.projectionRevision = -1
        applyProjectionState(state, outbound.projection, true)
        return
      }
      if (outbound.t === 'projection') {
        applyProjectionState(state, outbound.projection)
        return
      }
      if (outbound.t === 'notices') {
        applyOverlayNoticesState(state, outbound)
        return
      }
      if (outbound.t === 'overlay-surfaces') {
        applyOverlaySurfacesState(state, outbound)
        return
      }
      if (outbound.t === 'command') {
        void this.handleUiCommand(outbound.command)
        return
      }
      if (outbound.t === 'latest' && outbound.channel === 'mirror') state.mirrorFrame = markRaw(outbound.frame)
    },
    /** 兼容旧代码的提示入口：统一交给 main 持有与投递（几何才准确）。 */
    pushNotice(kind: 'error' | 'info', message: string, dedupeKey?: string) {
      const severity: NoticeSeverity = kind === 'error' ? 'error' : 'info'
      void getBridge()
        .invoke('notice_raise', {
          severity,
          message,
          ...(dedupeKey !== undefined ? { dedupeKey } : {}),
        })
        .catch(() => {
          // 提示失败不阻塞业务；也不得反向触发提示（避免递归）
        })
    },
    dismissNotice(noticeId: string) {
      this.notices = this.notices.filter((notice) => notice.noticeId !== noticeId)
      void getBridge()
        .invoke('notice_dismiss', { noticeId })
        .catch(() => {})
    },
    setNoticeExpanded(noticeId: string, expanded: boolean) {
      // 主进程先行扩容后再下发展开态，避免壳层在旧视口高度内抢跑渲染导致顶部裁切。
      void getBridge()
        .invoke('notice_setExpanded', { noticeId, expanded })
        .catch(() => {})
    },
    /** 轻量纯 UI / 几何 / 拖拽 / omnibox / 右键菜单通道（绕过 ControlGate）。 */
    async shellUi<C extends ShellUiCommandName>(op: C, payload: ShellUiInput<C>): Promise<ShellUiOutput<C> | null> {
      const result: InvokeResult<ShellUiOutput<C>> = await invokeShellUi(op, payload)
      if (!result.ok) {
        this.pushNotice('error', result.error.message)
        return null
      }
      return result.data
    },
    /**
     * 数据视图专用：返回完整信封（含错误码），供导入向导区分 `NEEDS_HUMAN(file_dialog_required)`
     * 与真实失败；普通业务动作仍用 {@link invoke}（统一提示）。
     */
    async invokeResult<C extends CommandName>(
      channel: C,
      payload: CommandInput<C>,
    ): Promise<InvokeResult<CommandOutput<C>>> {
      return getBridge().invoke(channel, payload)
    },
    async invoke<C extends CommandName>(channel: C, payload: CommandInput<C>): Promise<CommandOutput<C> | null> {
      const result: InvokeResult<CommandOutput<C>> = await getBridge().invoke(channel, payload)
      if (!result.ok) {
        // nextAction 是给 Agent 排错用的英文指令，不能糊到人脸上；code 留给诊断日志。
        this.pushNotice('error', result.error.message)
        return null
      }
      return result.data
    },
    async setViewMode(mode: WindowViewModeView): Promise<void> {
      const previous = {
        rightView: this.ui.rightView,
        activePackageId: this.ui.activePackageId,
        settingsSection: this.ui.settingsSection,
        dataPanel: this.ui.dataPanel,
      }
      applyViewMode(this.ui, mode, this.snapshot?.app.startedPackageIds ?? [])
      const result = await this.invoke('ui_setViewMode', { mode })
      // main 拒绝（未启动的包 / 未实现的沉浸模式 / 零启动看板）时回滚乐观投影，等下一次快照校正
      if (result === null) Object.assign(this.ui, previous)
    },
    /** 打开一个浮层（壳层只能开无决定浮层；安全决定由 main 发起）。 */
    async openSurface(request: SurfaceRequest): Promise<string | null> {
      const result = await this.invoke('ui_openSurface', { surface: request })
      return result?.surfaceId ?? null
    },
    async closeSurface(surfaceId: string): Promise<void> {
      await this.invoke('ui_closeSurface', { surfaceId })
    },
    async closeActiveOverlay(): Promise<void> {
      const top = this.topSurface
      if (top === null) return
      await this.closeSurface(top.surfaceId)
    },
    async closeSurfaceByKey(key: string): Promise<void> {
      const surface = this.ui.surfaces.find((item) => item.content.key === key)
      if (surface !== undefined) await this.closeSurface(surface.surfaceId)
    },
    async resolveDecision(decisionId: string, actionId: string, reason?: string): Promise<void> {
      await this.invoke('ui_resolveDecision', {
        decisionId,
        actionId,
        ...(reason !== undefined ? { reason } : {}),
      })
    },
    /** 方式 A：切到左上已启动平台包的工作台页（保留上次停留视角；首次打开落总览）。 */
    async selectPackageView(packageId: PackageId, panel?: DataPanelId | string): Promise<void> {
      if (!(this.snapshot?.app.startedPackageIds ?? []).includes(packageId)) return
      const resolvedPanel = panel ?? this.ui.dataPanel ?? DEFAULT_DATA_PANEL_ID
      await this.setViewMode({ kind: 'workspace', packageId, panel: resolvedPanel })
    },
    async startPackage(packageId: PackageId): Promise<boolean> {
      return (await this.invoke('pkg_start', { packageId })) !== null
    },
    async stopPackage(packageId: PackageId): Promise<boolean> {
      return (await this.invoke('pkg_stop', { packageId })) !== null
    },
    async refreshPackageStore(force = false) {
      if (!force) {
        const result = await this.invokeResult('pkg_store_refresh', { force: false })
        return result.ok ? result.data : null
      }
      return this.invoke('pkg_store_refresh', { force: true })
    },
    async previewPackageInstall(packageId: PackageId, version?: string) {
      return this.invoke('pkg_store_preview', {
        packageId,
        ...(version === undefined ? {} : { version }),
      })
    },
    async installPackage(packageId: PackageId, version?: string, expectedDirSha256?: string) {
      return this.invoke('pkg_install', {
        packageId,
        ...(version === undefined ? {} : { version }),
        ...(expectedDirSha256 === undefined ? {} : { expectedDirSha256 }),
      })
    },
    async upgradePackage(packageId: PackageId, version?: string, expectedDirSha256?: string) {
      return this.invoke('pkg_upgrade', {
        packageId,
        ...(version === undefined ? {} : { version }),
        ...(expectedDirSha256 === undefined ? {} : { expectedDirSha256 }),
      })
    },
    async rollbackPackage(packageId: PackageId, targetVersion: string) {
      return this.invoke('pkg_rollback', { packageId, targetVersion })
    },
    async uninstallPackage(packageId: PackageId): Promise<boolean> {
      return (await this.invoke('pkg_uninstall', { packageId })) !== null
    },
    clearPendingPackageInstall(): void {
      this.ui.pendingPackageInstall = null
    },
    async selectSessionView(): Promise<void> {
      await this.setViewMode({ kind: 'browse' })
    },
    /** 打开首个已启动平台包工作台（用于快捷键或未指定包 ID 的入口）。 */
    async selectDataView(panel: DataPanelId = DEFAULT_DATA_PANEL_ID): Promise<void> {
      const started = this.snapshot?.app.startedPackageIds ?? []
      const packageId = pickStartedPackageId(started, this.ui.activePackageId)
      if (packageId === null) {
        this.pushNotice('info', '请先在设置启动平台包，再打开工作台')
        return
      }
      await this.setViewMode({ kind: 'workspace', packageId, panel })
    },
    /** 工作台内切换一级视图路由（保留当前平台包归属，仍经 main 的 viewMode）。 */
    async selectDataPanel(panel: DataPanelId): Promise<void> {
      const started = this.snapshot?.app.startedPackageIds ?? []
      const packageId = pickStartedPackageId(started, this.ui.activePackageId)
      if (this.ui.rightView === 'package' && this.ui.dataPanel === panel && this.ui.activePackageId === packageId) {
        return
      }
      if (packageId !== null) {
        await this.setViewMode({ kind: 'workspace', packageId, panel })
        return
      }
      await this.selectDataView(panel)
    },
    async selectSettingsView(section: SettingsSection = 'pairing'): Promise<void> {
      await this.setViewMode({ kind: 'settings', section })
    },
    async closeSettings(): Promise<void> {
      await this.closeSurfaceByKey('settings')
    },
    async openSettingsFromOverlay(section: SettingsSection): Promise<void> {
      await this.closeActiveOverlay()
      await this.selectSettingsView(section)
    },
    /** 打开个人数据设置分栏（下载 / 历史 / 书签）；先关浮层，避免 overlay 与设置页叠层。 */
    async openPersonalDataSection(section: PersonalDataSection): Promise<void> {
      await this.closeActiveOverlay()
      await this.selectSettingsView(section)
    },
    registerViewportMeasurer(fn: (() => ViewportRect | null) | null, expected?: () => ViewportRect | null): void {
      registerViewportMeasurerFn(fn, expected)
    },
    async toggleSidebarCollapsed(): Promise<void> {
      await toggleSidebarCollapsedState(this)
    },
    async finishSidebarTransition(expectedSeq?: number): Promise<void> {
      await finishSidebarTransitionState(this, expectedSeq)
    },
    abortSidebarBridge(): void {
      abortSidebarBridgeState(this)
    },
    async setThemePreference(preference: ThemePreference): Promise<void> {
      this.ui.themePreference = preference
      this.ui.theme = resolveEffectiveTheme(preference, systemPrefersDark())
      await this.invoke('ui_setThemePreference', { preference })
    },
    async setCloseBehavior(behavior: CloseBehavior): Promise<void> {
      await this.invoke('settings_update', { patch: { closeBehavior: behavior } })
    },
    /** 系统深浅变化（权威是 main；这里只做同帧乐观更新，随后被快照校正）。 */
    applySystemTheme(prefersDark: boolean): void {
      if (this.ui.themePreference !== 'system') return
      this.ui.theme = resolveEffectiveTheme('system', prefersDark)
    },
    async openIdentitySwitcher(): Promise<void> {
      await this.openSurface({ band: 'modal', content: { key: 'identity-switcher' } })
    },
    async closeIdentitySwitcher(): Promise<void> {
      await this.closeSurfaceByKey('identity-switcher')
    },
    async openCommandPalette(): Promise<void> {
      await this.openIdentitySwitcher()
    },
    async closeCommandPalette(): Promise<void> {
      await this.closeIdentitySwitcher()
    },
    async toggleCommandPalette(): Promise<void> {
      const existing = this.ui.surfaces.find((surface) => surface.content.key === 'identity-switcher')
      if (existing !== undefined) {
        await this.closeSurface(existing.surfaceId)
        return
      }
      await this.openIdentitySwitcher()
    },
    async openIdentityEditor(mode: 'create' | 'edit', sessionId?: string): Promise<void> {
      await this.openSurface({
        band: 'modal',
        content: {
          key: 'identity-editor',
          props: { mode, ...(sessionId !== undefined ? { sessionId } : {}) },
        },
      })
    },
    async closeIdentityEditor(): Promise<void> {
      await this.closeSurfaceByKey('identity-editor')
    },
    async openIdentityExposure(sessionId: string): Promise<void> {
      await this.openSurface({
        band: 'modal',
        content: {
          key: 'identity-exposure',
          props: { sessionId },
        },
      })
    },
    async closeIdentityExposure(): Promise<void> {
      await this.closeSurfaceByKey('identity-exposure')
    },
    async openAnchoredPopover(
      panel: 'agent-tabs' | 'bookmarks' | 'bookmark-star' | 'history' | 'downloads' | 'permissions',
      anchor: OverlayAnchorRect = defaultToolbarAnchorRect(),
    ): Promise<void> {
      const key = `popover:${panel}` as const
      const existing = this.ui.surfaces.find((surface) => surface.content.key === key)
      if (existing !== undefined) {
        await this.closeSurface(existing.surfaceId)
        return
      }
      await this.openSurface({
        band: 'float',
        geometry: { kind: 'anchored', anchor },
        content: { key },
        dismissal: { outside: 'close', esc: true },
      })
    },
    async openToolbarItemMenu(
      itemKey: AddressBarPinKey,
      anchor: OverlayAnchorRect = defaultToolbarAnchorRect(),
    ): Promise<void> {
      await this.closeSurfaceByKey('popover:toolbar-item-menu')
      await this.openSurface({
        band: 'float',
        geometry: { kind: 'anchored', anchor },
        content: { key: 'popover:toolbar-item-menu', props: { itemKey } },
        dismissal: { outside: 'close', esc: true },
      })
    },
    /** 非模态收件箱拖拽：只报 DIP 增量，经轻量 shell-ipc 就地更新 overlay。 */
    async moveFloatingInbox(delta: DipDelta): Promise<void> {
      const surface = this.ui.surfaces.find((item) => item.content.key === 'inbox')
      if (surface === undefined) return
      await this.shellUi('ui_moveSurface', { surfaceId: surface.surfaceId, delta })
    },
    async openPanel(
      panel:
        | 'migration'
        | 'settings'
        | 'history'
        | 'bookmarks'
        | 'bookmark-star'
        | 'downloads'
        | 'permissions'
        | 'inbox'
        | 'timeline',
      anchor?: OverlayAnchorRect,
    ): Promise<void> {
      if (panel === 'settings') return this.selectSettingsView('pairing')
      if (panel === 'migration') return this.selectSettingsView('migration')
      if (panel === 'timeline') return this.selectSettingsView('records')
      if (panel === 'inbox') {
        const existing = this.ui.surfaces.find((item) => item.content.key === 'inbox')
        if (existing !== undefined) return
        await this.openSurface({
          band: 'float',
          geometry: { kind: 'floating', dock: 'top-right' },
          content: { key: 'inbox' },
        })
        return
      }
      await this.openAnchoredPopover(panel, anchor ?? defaultToolbarAnchorRect())
    },
    async closePanel(
      panel:
        | 'migration'
        | 'settings'
        | 'history'
        | 'bookmarks'
        | 'bookmark-star'
        | 'downloads'
        | 'permissions'
        | 'inbox'
        | 'timeline',
    ): Promise<void> {
      if (panel === 'settings' || panel === 'migration' || panel === 'timeline') {
        await this.selectSessionView()
        return
      }
      await this.closeSurfaceByKey(panel === 'inbox' ? 'inbox' : `popover:${panel}`)
    },
    async reportPointerDown(region: 'chrome' | 'catcher'): Promise<void> {
      await this.shellUi('ui_pointerDown', { region })
    },
    async handleUiCommand(command: UiCommand): Promise<void> {
      await dispatchUiCommand(this, command)
    },
    async refreshSnapshot(): Promise<void> {
      const result = await this.invoke('session_list', {})
      void result
    },
  },
})
