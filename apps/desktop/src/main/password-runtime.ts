/**
 * 浏览器底层密码记忆与自动填充运行时协调器（main 权威，纯 TS，零 electron 依赖，可单测）。
 *
 * 纪律（security.md S1 / S5 / I16 / I20）：
 * - 仅未借出的人类可见标签 ① 启用捕捉与填充；受控标签（借出 ① / Agent 标签 ② / OSR ③）一律禁用并下发 `set-enabled: false`；
 * - 明文密码永不进入浮层 props、快照、事件流或审计日志；
 * - 仅 HTTPS 顶层帧且当前身份恰好 1 条有效凭据时自动静默填入；多账号 / 同源子帧 / HTTP 仅在聚焦后由人点选填充（跨源子帧禁弹浮层防 UI 诱导）；
 * - 切标签、切身份、借出、关窗或停机时立即清理内存待存态与自动填充浮层。
 */
import { GinkoError, newId, normalizeCredentialOrigin, type Clock } from '@ginko/browser-core'
import type {
  PasswordAutofillCandidateView,
  PasswordPageCommand,
  PasswordPageEvent,
  PasswordScope,
  SurfaceRequest,
  SurfaceSpec,
  ViewportRect,
} from '@ginko/desktop-contracts'
import type { PasswordVault } from './password-vault'

const PENDING_CAPTURE_TTL_MS = 60_000
const BLUR_CLOSE_DELAY_MS = 220
const SUPPRESS_AUTOFILL_REOPEN_MS = 600
const AUTOFILL_POPUP_MIN_WIDTH = 260
const AUTOFILL_POPUP_MAX_WIDTH = 340
const AUTOFILL_CHROME_HEIGHT = 48
const AUTOFILL_ITEM_HEIGHT = 46
const AUTOFILL_POPUP_MAX_HEIGHT = 278
const SAVE_PROMPT_WIDTH = 324
const SAVE_PROMPT_HEIGHT = 252

export type PasswordTabTarget = {
  tabId: string
  sessionId: string
  windowId: string | null
  owner: 'human' | { clientId: string }
  controlled: boolean
  activeInWindow: boolean
  zoomFactor: number
}

export type PasswordRuntimeOptions = {
  vault: PasswordVault
  clock: Clock
  resolveTarget: (webContentsId: number) => PasswordTabTarget | null
  getSessionName: (sessionId: string) => string | undefined
  getWindowPageRect: (windowId: string) => ViewportRect | null
  getWindowUiScale?: (windowId: string) => number
  openSurface: (windowId: string, request: SurfaceRequest) => SurfaceSpec | null
  closeSurface: (windowId: string, surfaceId: string) => void
  sendCommand: (webContentsId: number, frameTreeNodeId: number | null, command: PasswordPageCommand) => void
}

type PendingCapture = {
  tabId: string
  sessionId: string
  windowId: string | null
  origin: string
  username: string
  password: string
  typedAt: number
}

type ActiveSavePrompt = {
  promptId: string
  windowId: string
  tabId: string
  sessionId: string
  origin: string
  username: string
  password: string
  mode: 'save' | 'update'
  defaultScope: PasswordScope
  surfaceId: string
}

type ActiveAutofillSession = {
  requestId: string
  windowId: string
  tabId: string
  sessionId: string
  webContentsId: number
  frameTreeNodeId: number | null
  origin: string
  surfaceId: string
  geometrySignature: string
}

export class PasswordRuntime {
  private readonly options: PasswordRuntimeOptions
  private readonly pendingByTab = new Map<string, PendingCapture>()
  private readonly autoFilledByTab = new Map<string, { sessionId: string; origin: string }>()
  private readonly promptsById = new Map<string, ActiveSavePrompt>()
  private readonly promptBySurfaceId = new Map<string, string>()
  private readonly autofillById = new Map<string, ActiveAutofillSession>()
  private readonly autofillByWindow = new Map<string, ActiveAutofillSession>()
  private readonly autofillBySurfaceId = new Map<string, string>()
  private readonly autofillSuppressedUntilByTab = new Map<string, number>()
  private readonly blurTimersByWindow = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly closingSurfaces = new Set<string>()
  private disposed = false

  constructor(options: PasswordRuntimeOptions) {
    this.options = options
  }

  async handlePageEvent(
    webContentsId: number,
    frameTreeNodeId: number | null,
    event: PasswordPageEvent,
  ): Promise<void> {
    if (this.disposed) return
    const target = this.options.resolveTarget(webContentsId)
    if (target === null) return
    if (target.owner !== 'human' || target.controlled) {
      this.options.sendCommand(webContentsId, frameTreeNodeId, { kind: 'set-enabled', enabled: false })
      this.invalidateTab(target.tabId)
      return
    }
    if (!(await this.options.vault.isAvailable())) return

    switch (event.kind) {
      case 'page-ready':
        await this.handlePageReady(webContentsId, frameTreeNodeId, target, event)
        return
      case 'field-focus':
        this.handleFieldFocus(webContentsId, frameTreeNodeId, target, event)
        return
      case 'field-blur':
        if (target.windowId !== null) this.scheduleBlurClose(target.windowId)
        return
      case 'credentials-typed':
        this.recordPendingCapture(target, event.origin, event.username, event.password)
        return
      case 'form-submitted':
        this.recordPendingCapture(target, event.origin, event.username, event.password)
        await this.tryPromptSave(target.tabId, target.windowId)
        return
      case 'form-disappeared': {
        const pending = this.pendingByTab.get(target.tabId)
        if (pending !== undefined && pending.origin === normalizeCredentialOrigin(event.origin)) {
          await this.tryPromptSave(target.tabId, target.windowId)
        }
        return
      }
    }
  }

  private async handlePageReady(
    webContentsId: number,
    frameTreeNodeId: number | null,
    target: PasswordTabTarget,
    event: Extract<PasswordPageEvent, { kind: 'page-ready' }>,
  ): Promise<void> {
    if (!event.topLevel || !event.hasPasswordField || !event.hasEmptyCredentials) return
    const origin = normalizeCredentialOrigin(event.origin)
    if (origin === null || !origin.startsWith('https://')) return
    // 同标签同站点仅在每次导航后自动静默填充一次，避免用户手动清空输入框时反复重填
    if (this.autoFilledByTab.get(target.tabId)?.origin === origin) return

    const candidates = this.options.vault.listForOrigin(target.sessionId, origin)
    if (candidates.length !== 1) return

    try {
      const revealed = await this.options.vault.reveal(candidates[0]!.id)
      // 异步解密后二次确认标签仍未借出且属于同一身份
      const latest = this.options.resolveTarget(webContentsId)
      if (latest === null || latest.owner !== 'human' || latest.controlled || latest.sessionId !== target.sessionId) {
        return
      }
      this.autoFilledByTab.set(target.tabId, { sessionId: target.sessionId, origin })
      this.options.sendCommand(webContentsId, frameTreeNodeId, {
        kind: 'fill',
        origin,
        username: revealed.record.username,
        password: revealed.password,
        preferEmptyOnly: true,
        mode: 'auto',
      })
    } catch {
      // 解密失败时静默跳过自动填充，不影响页面浏览
    }
  }

  private handleFieldFocus(
    webContentsId: number,
    frameTreeNodeId: number | null,
    target: PasswordTabTarget,
    event: Extract<PasswordPageEvent, { kind: 'field-focus' }>,
  ): void {
    const windowId = target.windowId
    if (windowId === null || !target.activeInWindow) return
    this.clearBlurTimer(windowId)

    const origin = normalizeCredentialOrigin(event.origin)
    if (origin === null) {
      this.closeAutofillForWindow(windowId)
      return
    }
    const suppressedUntil = this.autofillSuppressedUntilByTab.get(target.tabId)
    if (suppressedUntil !== undefined) {
      if (this.options.clock.now() < suppressedUntil) return
      this.autofillSuppressedUntilByTab.delete(target.tabId)
    }
    const candidates = this.options.vault.listForOrigin(target.sessionId, origin)
    if (candidates.length === 0) {
      this.closeAutofillForWindow(windowId)
      return
    }

    const pageRect = this.options.getWindowPageRect(windowId)
    if (pageRect === null || pageRect.width <= 0 || pageRect.height <= 0) return

    const zoom = Number.isFinite(target.zoomFactor) && target.zoomFactor > 0 ? target.zoomFactor : 1
    const uiScale = this.uiScaleOf(windowId)
    const width = Math.max(
      Math.round(AUTOFILL_POPUP_MIN_WIDTH * uiScale),
      Math.min(Math.round(AUTOFILL_POPUP_MAX_WIDTH * uiScale), Math.round(event.anchorRect.width * zoom)),
    )
    const rawUiHeight = Math.min(
      AUTOFILL_POPUP_MAX_HEIGHT,
      AUTOFILL_CHROME_HEIGHT + candidates.length * AUTOFILL_ITEM_HEIGHT,
    )
    const height = Math.ceil(rawUiHeight * uiScale)
    const originX = Math.max(pageRect.x + 8, Math.round(pageRect.x + event.anchorRect.x * zoom))
    const originY = Math.max(
      pageRect.y + 4,
      Math.round(pageRect.y + (event.anchorRect.y + event.anchorRect.height) * zoom + 4),
    )
    const geometrySignature = `${target.tabId}|${frameTreeNodeId ?? 'main'}|${origin}|${originX},${originY},${width},${height}|${candidates.map((c) => `${c.id}:${c.updatedAt}`).join(',')}`
    const existing = this.autofillByWindow.get(windowId)
    if (existing !== undefined && existing.geometrySignature === geometrySignature) {
      return
    }

    const items: PasswordAutofillCandidateView[] = candidates.map((record) => ({
      credentialId: record.id,
      username: record.username,
      scope: record.scope,
      ...(record.scope === 'session' && record.sessionId !== null
        ? { sessionName: this.options.getSessionName(record.sessionId) }
        : {}),
    }))

    const requestId = newId('pwda', this.options.clock.now())
    const surface = this.options.openSurface(windowId, {
      band: 'float',
      geometry: {
        kind: 'floating',
        origin: { x: originX, y: originY },
        size: { width, height },
      },
      dismissal: { esc: true, outside: 'none', closeButton: false },
      trust: 'trusted',
      restore: 'drop',
      content: {
        key: 'password-autofill',
        props: { requestId, origin, items },
      },
    })
    if (surface === null) return

    const prev = this.autofillByWindow.get(windowId)
    if (prev !== undefined) {
      this.autofillById.delete(prev.requestId)
      this.autofillBySurfaceId.delete(prev.surfaceId)
    }
    const active: ActiveAutofillSession = {
      requestId,
      windowId,
      tabId: target.tabId,
      sessionId: target.sessionId,
      webContentsId,
      frameTreeNodeId,
      origin,
      surfaceId: surface.surfaceId,
      geometrySignature,
    }
    this.autofillById.set(requestId, active)
    this.autofillByWindow.set(windowId, active)
    this.autofillBySurfaceId.set(surface.surfaceId, requestId)
  }

  private recordPendingCapture(target: PasswordTabTarget, rawOrigin: string, username: string, password: string): void {
    const origin = normalizeCredentialOrigin(rawOrigin)
    if (origin === null || password === '') return
    this.pendingByTab.set(target.tabId, {
      tabId: target.tabId,
      sessionId: target.sessionId,
      windowId: target.windowId,
      origin,
      username: username.trim(),
      password,
      typedAt: this.options.clock.now(),
    })
  }

  private async tryPromptSave(tabId: string, preferredWindowId: string | null): Promise<void> {
    const pending = this.pendingByTab.get(tabId)
    if (pending === undefined) return
    this.pendingByTab.delete(tabId)

    const now = this.options.clock.now()
    if (now - pending.typedAt > PENDING_CAPTURE_TTL_MS) return
    const windowId = preferredWindowId ?? pending.windowId
    if (windowId === null) return

    const match = await this.options.vault.matchForCapture(
      pending.sessionId,
      pending.origin,
      pending.username,
      pending.password,
    )
    if (match.kind === 'unchanged') return

    const mode: 'save' | 'update' = match.kind === 'update' ? 'update' : 'save'
    const existingScope = match.kind === 'update' ? match.record.scope : undefined
    const defaultScope: PasswordScope = existingScope ?? 'session'
    const promptId = newId('pwdp', now)
    const uiScale = this.uiScaleOf(windowId)
    // 提交表单即将弹保存气泡前先收起同窗自动填充下拉，避免不相交 float 冲突
    this.closeAutofillForWindow(windowId)

    const surface = this.options.openSurface(windowId, {
      band: 'float',
      geometry: {
        kind: 'floating',
        dock: 'top-right',
        size: {
          width: Math.ceil(SAVE_PROMPT_WIDTH * uiScale),
          height: Math.ceil(SAVE_PROMPT_HEIGHT * uiScale),
        },
      },
      dismissal: { esc: true, outside: 'none', closeButton: true },
      trust: 'trusted',
      restore: 'drop',
      content: {
        key: 'password-save',
        props: {
          promptId,
          origin: pending.origin,
          username: pending.username,
          mode,
          defaultScope,
          ...(existingScope !== undefined ? { existingScope } : {}),
        },
      },
    })
    if (surface === null) return

    this.clearPromptsForWindow(windowId, surface.surfaceId)
    const active: ActiveSavePrompt = {
      promptId,
      windowId,
      tabId: pending.tabId,
      sessionId: pending.sessionId,
      origin: pending.origin,
      username: pending.username,
      password: pending.password,
      mode,
      defaultScope,
      surfaceId: surface.surfaceId,
    }
    this.promptsById.set(promptId, active)
    this.promptBySurfaceId.set(surface.surfaceId, promptId)
  }

  async applyAutofill(windowId: string, requestId: string, credentialId: string): Promise<void> {
    this.clearBlurTimer(windowId)
    const active = this.autofillById.get(requestId)
    if (active === undefined || active.windowId !== windowId) {
      throw new GinkoError('NOT_FOUND', `自动填充请求不存在或已失效：${requestId}`)
    }
    const target = this.options.resolveTarget(active.webContentsId)
    if (
      target === null ||
      target.owner !== 'human' ||
      target.controlled ||
      target.sessionId !== active.sessionId ||
      target.tabId !== active.tabId
    ) {
      this.closeAutofillForWindow(windowId)
      throw new GinkoError('STAGE_UNAVAILABLE', '目标标签已切换或进入受控态，已取消自动填充')
    }
    const revealed = await this.options.vault.reveal(credentialId)
    if (
      revealed.record.origin !== active.origin ||
      (revealed.record.scope === 'session' && revealed.record.sessionId !== active.sessionId)
    ) {
      throw new GinkoError('INVALID_INPUT', '所选凭据与当前站点或身份不匹配')
    }
    this.autoFilledByTab.set(active.tabId, { sessionId: active.sessionId, origin: active.origin })
    this.autofillSuppressedUntilByTab.set(active.tabId, this.options.clock.now() + SUPPRESS_AUTOFILL_REOPEN_MS)
    this.options.sendCommand(active.webContentsId, active.frameTreeNodeId, {
      kind: 'fill',
      origin: active.origin,
      username: revealed.record.username,
      password: revealed.password,
      preferEmptyOnly: false,
      mode: 'manual',
    })
    this.closeAutofillForWindow(windowId)
  }

  async resolvePrompt(
    windowId: string,
    input: {
      promptId: string
      action: 'save' | 'dismiss'
      scope?: PasswordScope
      username?: string
      password?: string
    },
  ): Promise<{ saved: boolean }> {
    const prompt = this.promptsById.get(input.promptId)
    if (prompt === undefined) {
      throw new GinkoError('NOT_FOUND', `保存提示不存在或已关闭：${input.promptId}`)
    }
    if (prompt.windowId !== windowId) {
      throw new GinkoError('INVALID_INPUT', '该保存提示属于另一窗口')
    }
    this.removePrompt(prompt, true)
    if (input.action === 'dismiss') return { saved: false }

    const scope = input.scope ?? prompt.defaultScope
    const username = input.username !== undefined ? input.username.trim() : prompt.username
    const password = input.password !== undefined && input.password !== '' ? input.password : prompt.password
    await this.options.vault.save({
      scope,
      sessionId: scope === 'global' ? null : prompt.sessionId,
      origin: prompt.origin,
      username,
      password,
    })
    return { saved: true }
  }

  async onTabNavigated(tabId: string, windowId: string | null): Promise<void> {
    this.autoFilledByTab.delete(tabId)
    this.autofillSuppressedUntilByTab.delete(tabId)
    if (windowId !== null) {
      const autofill = this.autofillByWindow.get(windowId)
      if (autofill?.tabId === tabId) this.closeAutofillForWindow(windowId)
    }
    if (this.pendingByTab.has(tabId)) {
      await this.tryPromptSave(tabId, windowId)
    }
  }

  onTabActivated(windowId: string, tabId: string | null): void {
    const autofill = this.autofillByWindow.get(windowId)
    if (autofill !== undefined && autofill.tabId !== tabId) {
      this.closeAutofillForWindow(windowId)
    }
  }

  invalidateTab(tabId: string): void {
    this.pendingByTab.delete(tabId)
    this.autoFilledByTab.delete(tabId)
    this.autofillSuppressedUntilByTab.delete(tabId)
    for (const active of [...this.autofillById.values()]) {
      if (active.tabId === tabId) this.closeAutofillForWindow(active.windowId)
    }
    for (const prompt of [...this.promptsById.values()]) {
      if (prompt.tabId === tabId) this.removePrompt(prompt, true)
    }
  }

  /**
   * 按会话存活未借出人类标签集合对账：已关闭、借出、转受控或会话被删的标签立即清空明文暂存并关闭关联浮层。
   */
  reconcileSessionTabs(sessionId: string, liveUncontrolledHumanTabIds: ReadonlySet<string>): void {
    for (const [tabId, pending] of [...this.pendingByTab.entries()]) {
      if (pending.sessionId === sessionId && !liveUncontrolledHumanTabIds.has(tabId)) {
        this.pendingByTab.delete(tabId)
      }
    }
    for (const [tabId, entry] of [...this.autoFilledByTab.entries()]) {
      if (entry.sessionId === sessionId && !liveUncontrolledHumanTabIds.has(tabId)) {
        this.autoFilledByTab.delete(tabId)
        this.autofillSuppressedUntilByTab.delete(tabId)
      }
    }
    for (const active of [...this.autofillById.values()]) {
      if (active.sessionId === sessionId && !liveUncontrolledHumanTabIds.has(active.tabId)) {
        this.closeAutofillForWindow(active.windowId)
      }
    }
    for (const prompt of [...this.promptsById.values()]) {
      if (prompt.sessionId === sessionId && !liveUncontrolledHumanTabIds.has(prompt.tabId)) {
        this.removePrompt(prompt, true)
      }
    }
  }

  onWindowSessionSwitched(windowId: string): void {
    this.closeAutofillForWindow(windowId)
    this.clearPromptsForWindow(windowId, null, true)
  }

  onWindowClosed(windowId: string): void {
    this.clearBlurTimer(windowId)
    const autofill = this.autofillByWindow.get(windowId)
    if (autofill !== undefined) {
      this.autofillByWindow.delete(windowId)
      this.autofillById.delete(autofill.requestId)
      this.autofillBySurfaceId.delete(autofill.surfaceId)
    }
    this.clearPromptsForWindow(windowId, null, false)
  }

  onSurfaceClosed(surfaceId: string, reason?: string): void {
    if (this.closingSurfaces.has(surfaceId)) return
    const promptId = this.promptBySurfaceId.get(surfaceId)
    if (promptId !== undefined) {
      const prompt = this.promptsById.get(promptId)
      if (prompt !== undefined) this.removePrompt(prompt, false)
      return
    }
    const requestId = this.autofillBySurfaceId.get(surfaceId)
    if (requestId !== undefined) {
      const active = this.autofillById.get(requestId)
      this.autofillBySurfaceId.delete(surfaceId)
      this.autofillById.delete(requestId)
      if (active !== undefined) {
        if (reason === undefined || reason === 'close') {
          // 用户主动点 × 或按 Esc 关闭后，抑制焦点归还 pageView 引发的瞬时重弹
          this.autofillSuppressedUntilByTab.set(active.tabId, this.options.clock.now() + SUPPRESS_AUTOFILL_REOPEN_MS)
        }
        if (this.autofillByWindow.get(active.windowId)?.requestId === requestId) {
          this.autofillByWindow.delete(active.windowId)
        }
      }
    }
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.blurTimersByWindow.values()) clearTimeout(timer)
    this.blurTimersByWindow.clear()
    this.pendingByTab.clear()
    this.autoFilledByTab.clear()
    this.autofillSuppressedUntilByTab.clear()
    this.promptsById.clear()
    this.promptBySurfaceId.clear()
    this.autofillById.clear()
    this.autofillByWindow.clear()
    this.autofillBySurfaceId.clear()
    this.options.vault.clearCache()
  }

  private uiScaleOf(windowId: string): number {
    const raw = this.options.getWindowUiScale?.(windowId) ?? 1
    return Number.isFinite(raw) && raw > 0 ? raw : 1
  }

  private scheduleBlurClose(windowId: string): void {
    this.clearBlurTimer(windowId)
    const timer = setTimeout(() => {
      this.blurTimersByWindow.delete(windowId)
      this.closeAutofillForWindow(windowId)
    }, BLUR_CLOSE_DELAY_MS)
    timer.unref?.()
    this.blurTimersByWindow.set(windowId, timer)
  }

  private clearBlurTimer(windowId: string): void {
    const timer = this.blurTimersByWindow.get(windowId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.blurTimersByWindow.delete(windowId)
    }
  }

  private closeAutofillForWindow(windowId: string): void {
    this.clearBlurTimer(windowId)
    const active = this.autofillByWindow.get(windowId)
    if (active === undefined) return
    this.autofillByWindow.delete(windowId)
    this.autofillById.delete(active.requestId)
    this.autofillBySurfaceId.delete(active.surfaceId)
    this.closeSurfaceSafely(windowId, active.surfaceId)
  }

  private removePrompt(prompt: ActiveSavePrompt, closeUi: boolean): void {
    this.promptsById.delete(prompt.promptId)
    this.promptBySurfaceId.delete(prompt.surfaceId)
    if (closeUi) this.closeSurfaceSafely(prompt.windowId, prompt.surfaceId)
  }

  private clearPromptsForWindow(windowId: string, keepSurfaceId: string | null, closeUi = false): void {
    for (const prompt of [...this.promptsById.values()]) {
      if (prompt.windowId !== windowId || prompt.surfaceId === keepSurfaceId) continue
      this.removePrompt(prompt, closeUi)
    }
  }

  private closeSurfaceSafely(windowId: string, surfaceId: string): void {
    this.closingSurfaces.add(surfaceId)
    try {
      this.options.closeSurface(windowId, surfaceId)
    } catch {
      // 窗口已关或浮层已消失时忽略
    } finally {
      this.closingSurfaces.delete(surfaceId)
    }
  }
}
