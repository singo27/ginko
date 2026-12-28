/**
 * 单标签 CDP 会话（main 精确按标签 attach，供客户端受控输入与写端点闸门）。
 *
 * 权威出处：`docs/design/01-browser/tab-model.md` §2（读取未借出人的标签不挂 CDP）、
 * §3.3（收回第二段 `Fetch.failRequest` 全部 settle 后才 detach）、
 * `docs/design/invariants.md` I12。
 *
 * M1b 边界：只有「客户端自有标签（②③）」与「借出中的 ①」才 attach；
 * 未借出的人的标签永远走探针 + capturePage，不碰 debugger。
 */
import type { WebContents } from 'electron'
import { GinkoError } from '@ginko/browser-core'
import type { GateRequestDetails } from '@ginko/control-plane'
import { runSystemEventFrame } from '../../main/event/cause'

export type CdpSessionOptions = {
  /** CDP 被外部断开（崩溃 / 抢占）时回调；调用方必须立即作废租约。 */
  onDetach?: (reason: string) => void
}

/** 单个按键的 CDP 键码与文本映射。 */
type KeyDescriptor = {
  key: string
  code: string
  windowsVirtualKeyCode: number
  text?: string
  shiftedKey?: string
}

/** 修饰键定义与 CDP `modifiers` 位掩码（Alt=1, Control=2, Meta=4, Shift=8）。 */
type ModifierDescriptor = {
  bit: number
  key: string
  code: string
  windowsVirtualKeyCode: number
}

const MODIFIER_ALT = 1
const MODIFIER_CONTROL = 2
const MODIFIER_META = 4
const MODIFIER_SHIFT = 8

const MODIFIER_KEYS: Record<string, ModifierDescriptor> = {
  Alt: { bit: MODIFIER_ALT, key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18 },
  Control: { bit: MODIFIER_CONTROL, key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 },
  Meta: { bit: MODIFIER_META, key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91 },
  Shift: { bit: MODIFIER_SHIFT, key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 },
}

/** 命名非修饰键 → CDP `Input.dispatchKeyEvent` 键码。 */
const NAMED_KEYS: Record<string, KeyDescriptor> = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Insert: { key: 'Insert', code: 'Insert', windowsVirtualKeyCode: 45 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  F1: { key: 'F1', code: 'F1', windowsVirtualKeyCode: 112 },
  F2: { key: 'F2', code: 'F2', windowsVirtualKeyCode: 113 },
  F3: { key: 'F3', code: 'F3', windowsVirtualKeyCode: 114 },
  F4: { key: 'F4', code: 'F4', windowsVirtualKeyCode: 115 },
  F5: { key: 'F5', code: 'F5', windowsVirtualKeyCode: 116 },
  F6: { key: 'F6', code: 'F6', windowsVirtualKeyCode: 117 },
  F7: { key: 'F7', code: 'F7', windowsVirtualKeyCode: 118 },
  F8: { key: 'F8', code: 'F8', windowsVirtualKeyCode: 119 },
  F9: { key: 'F9', code: 'F9', windowsVirtualKeyCode: 120 },
  F10: { key: 'F10', code: 'F10', windowsVirtualKeyCode: 121 },
  F11: { key: 'F11', code: 'F11', windowsVirtualKeyCode: 122 },
  F12: { key: 'F12', code: 'F12', windowsVirtualKeyCode: 123 },
}

const SHIFTED_DIGITS = ')!@#$%^&*('

/** 可打印 ASCII 符号键（US 键盘布局）。 */
const SYMBOL_KEYS: Record<string, KeyDescriptor> = {
  ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  '`': { key: '`', shiftedKey: '~', code: 'Backquote', windowsVirtualKeyCode: 192, text: '`' },
  '~': { key: '~', code: 'Backquote', windowsVirtualKeyCode: 192, text: '~' },
  '-': { key: '-', shiftedKey: '_', code: 'Minus', windowsVirtualKeyCode: 189, text: '-' },
  _: { key: '_', code: 'Minus', windowsVirtualKeyCode: 189, text: '_' },
  '=': { key: '=', shiftedKey: '+', code: 'Equal', windowsVirtualKeyCode: 187, text: '=' },
  '+': { key: '+', code: 'Equal', windowsVirtualKeyCode: 187, text: '+' },
  '[': { key: '[', shiftedKey: '{', code: 'BracketLeft', windowsVirtualKeyCode: 219, text: '[' },
  '{': { key: '{', code: 'BracketLeft', windowsVirtualKeyCode: 219, text: '{' },
  ']': { key: ']', shiftedKey: '}', code: 'BracketRight', windowsVirtualKeyCode: 221, text: ']' },
  '}': { key: '}', code: 'BracketRight', windowsVirtualKeyCode: 221, text: '}' },
  '\\': { key: '\\', shiftedKey: '|', code: 'Backslash', windowsVirtualKeyCode: 220, text: '\\' },
  '|': { key: '|', code: 'Backslash', windowsVirtualKeyCode: 220, text: '|' },
  ';': { key: ';', shiftedKey: ':', code: 'Semicolon', windowsVirtualKeyCode: 186, text: ';' },
  ':': { key: ':', code: 'Semicolon', windowsVirtualKeyCode: 186, text: ':' },
  "'": { key: "'", shiftedKey: '"', code: 'Quote', windowsVirtualKeyCode: 222, text: "'" },
  '"': { key: '"', code: 'Quote', windowsVirtualKeyCode: 222, text: '"' },
  ',': { key: ',', shiftedKey: '<', code: 'Comma', windowsVirtualKeyCode: 188, text: ',' },
  '<': { key: '<', code: 'Comma', windowsVirtualKeyCode: 188, text: '<' },
  '.': { key: '.', shiftedKey: '>', code: 'Period', windowsVirtualKeyCode: 190, text: '.' },
  '>': { key: '>', code: 'Period', windowsVirtualKeyCode: 190, text: '>' },
  '/': { key: '/', shiftedKey: '?', code: 'Slash', windowsVirtualKeyCode: 191, text: '/' },
  '?': { key: '?', code: 'Slash', windowsVirtualKeyCode: 191, text: '?' },
  '!': { key: '!', code: 'Digit1', windowsVirtualKeyCode: 49, text: '!' },
  '@': { key: '@', code: 'Digit2', windowsVirtualKeyCode: 50, text: '@' },
  '#': { key: '#', code: 'Digit3', windowsVirtualKeyCode: 51, text: '#' },
  $: { key: '$', code: 'Digit4', windowsVirtualKeyCode: 52, text: '$' },
  '%': { key: '%', code: 'Digit5', windowsVirtualKeyCode: 53, text: '%' },
  '^': { key: '^', code: 'Digit6', windowsVirtualKeyCode: 54, text: '^' },
  '&': { key: '&', code: 'Digit7', windowsVirtualKeyCode: 55, text: '&' },
  '*': { key: '*', code: 'Digit8', windowsVirtualKeyCode: 56, text: '*' },
  '(': { key: '(', code: 'Digit9', windowsVirtualKeyCode: 57, text: '(' },
  ')': { key: ')', code: 'Digit0', windowsVirtualKeyCode: 48, text: ')' },
}

function resolveMainKey(name: string): KeyDescriptor | undefined {
  if (Object.hasOwn(NAMED_KEYS, name)) return NAMED_KEYS[name]
  if (name.length !== 1) return undefined
  const codePoint = name.charCodeAt(0)
  if (codePoint >= 97 && codePoint <= 122) {
    const upper = name.toUpperCase()
    return {
      key: name,
      shiftedKey: upper,
      code: `Key${upper}`,
      windowsVirtualKeyCode: upper.charCodeAt(0),
      text: name,
    }
  }
  if (codePoint >= 65 && codePoint <= 90) {
    return {
      key: name,
      code: `Key${name}`,
      windowsVirtualKeyCode: codePoint,
      text: name,
    }
  }
  if (codePoint >= 48 && codePoint <= 57) {
    return {
      key: name,
      shiftedKey: SHIFTED_DIGITS[codePoint - 48],
      code: `Digit${name}`,
      windowsVirtualKeyCode: codePoint,
      text: name,
    }
  }
  if (Object.hasOwn(SYMBOL_KEYS, name)) return SYMBOL_KEYS[name]
  return undefined
}

function parseKeySpec(keySpec: string): { modifiers: ModifierDescriptor[]; mainKey: KeyDescriptor; mask: number } {
  if (keySpec.length === 0) {
    throw new GinkoError('INVALID_INPUT', '按键名不能为空')
  }
  let modifierNames: string[]
  let mainKeyName: string
  if (keySpec === '+') {
    modifierNames = []
    mainKeyName = '+'
  } else if (keySpec.endsWith('++')) {
    const prefix = keySpec.slice(0, -2)
    if (prefix.length === 0) {
      throw new GinkoError('INVALID_INPUT', '不支持的按键组合')
    }
    modifierNames = prefix.split('+')
    mainKeyName = '+'
  } else {
    const parts = keySpec.split('+')
    modifierNames = parts.slice(0, -1)
    mainKeyName = parts[parts.length - 1] ?? ''
  }

  const modifiers: ModifierDescriptor[] = []
  let mask = 0
  for (const modName of modifierNames) {
    if (!Object.hasOwn(MODIFIER_KEYS, modName)) {
      throw new GinkoError('INVALID_INPUT', '不支持的修饰键')
    }
    const mod = MODIFIER_KEYS[modName]!
    if ((mask & mod.bit) !== 0) {
      throw new GinkoError('INVALID_INPUT', '组合键存在重复修饰键')
    }
    mask |= mod.bit
    modifiers.push(mod)
  }

  const mainKey = resolveMainKey(mainKeyName)
  if (mainKey === undefined) {
    throw new GinkoError('INVALID_INPUT', '不支持的按键名')
  }
  return { modifiers, mainKey, mask }
}

const MAC_META_COMMANDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  a: ['selectAll'],
  c: ['copy'],
  v: ['paste'],
  x: ['cut'],
  z: ['undo'],
})

const OOPIF_ORIGIN_FALLBACK_MAX_DIST_PX = 250

export class CdpSession {
  private readonly webContents: WebContents
  private readonly options: CdpSessionOptions
  private attached = false
  private draining = false
  /** 写端点闸门挂起的请求 → 失败命令 Promise（收回第二段等待全部 settle）。 */
  private readonly pendingWrites = new Map<string, Promise<void>>()
  private readonly detachListener: (event: Electron.Event, reason: string) => void
  private guardListener: ((event: Electron.Event, method: string, params: unknown) => void) | null = null
  private fetchListener: ((event: Electron.Event, method: string, params: unknown, sessionId?: string) => void) | null =
    null
  private targetListener:
    | ((event: Electron.Event, method: string, params: unknown, sessionId?: string) => void)
    | null = null
  private deferredSubframeAttachListener: (() => void) | null = null
  private subframeAutoAttached = false
  /** CDP flattened OOPIF 子目标会话（sessionId -> targetId/url/parentSessionId）。 */
  private readonly subframeSessions = new Map<
    string,
    { sessionId: string; targetId: string; url: string; parentSessionId?: string }
  >()
  /** 被写端点闸门挂起的请求（requestId -> 结算函数与所属 flattened sessionId）。 */
  private readonly pausedRequests = new Map<string, { settle: () => void; sessionId?: string }>()
  private interceptionHandler: ((details: GateRequestDetails) => Promise<'continue' | 'hold'>) | null = null

  constructor(webContents: WebContents, options: CdpSessionOptions = {}) {
    this.webContents = webContents
    this.options = options
    this.detachListener = (_event, reason) => {
      this.cleanupSession(false)
      this.options.onDetach?.(reason)
    }
  }

  get isAttached(): boolean {
    return this.attached
  }

  get isDraining(): boolean {
    return this.draining
  }

  get pendingWriteCount(): number {
    return this.pendingWrites.size
  }

  /** 精确 attach 到该标签（幂等）。失败抛 `STAGE_UNAVAILABLE`（失败即关闭）。 */
  attach(): void {
    if (this.attached) return
    const debuggerSession = this.webContents.debugger
    try {
      debuggerSession.attach('1.3')
    } catch (error) {
      throw new GinkoError('STAGE_UNAVAILABLE', 'CDP 附加失败（标签可能已被调试占用）', {
        reason: 'cdp_attach_failed',
        cause: error instanceof Error ? error.message : String(error),
      })
    }
    this.attached = true
    debuggerSession.on('detach', this.detachListener)
  }

  /** 发送 CDP 命令（可选 flattened 子目标 `sessionId` 用于跨源 OOPIF 输入投递）。 */
  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    if (!this.attached) {
      throw new GinkoError('STAGE_UNAVAILABLE', 'CDP 未附加到该标签', { reason: 'cdp_not_attached' })
    }
    try {
      return sessionId !== undefined
        ? await this.webContents.debugger.sendCommand(method, params, sessionId)
        : await this.webContents.debugger.sendCommand(method, params)
    } catch (error) {
      throw new GinkoError('STAGE_UNAVAILABLE', `CDP 命令失败：${method}`, {
        reason: 'cdp_command_failed',
        cause: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /** 开启 CDP flattened 子目标自动附加（幂等），用于跨源 OOPIF 鼠标/滚轮输入（Electron OSR 必需）。 */
  async ensureSubframeTargets(): Promise<void> {
    if (!this.attached || this.subframeAutoAttached) return
    if (this.targetListener === null) {
      this.targetListener = (_event, method, params, parentSessionId?: string) => {
        if (method === 'Target.attachedToTarget') {
          const p = params as { sessionId?: string; targetInfo?: { targetId?: string; type?: string; url?: string } }
          if (p.sessionId !== undefined && p.targetInfo?.type === 'iframe' && p.targetInfo.targetId !== undefined) {
            const childSessionId = p.sessionId
            const isNew = !this.subframeSessions.has(childSessionId)
            this.subframeSessions.set(childSessionId, {
              sessionId: childSessionId,
              targetId: p.targetInfo.targetId,
              url: p.targetInfo.url ?? '',
              ...(typeof parentSessionId === 'string' && parentSessionId !== '' ? { parentSessionId } : {}),
            })
            if (isNew) {
              // 递归对新附加的子 OOPIF 开启 flattened autoAttach，覆盖三层及以上嵌套跨源 iframe
              void this.send(
                'Target.setAutoAttach',
                { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
                childSessionId,
              ).catch(() => {})
              // BR-CDP1：写端点拦截已开启时，对新附加的跨源 OOPIF 子目标立即下发 Fetch.enable（I18）。
              if (this.fetchListener !== null) {
                void this.enableFetchOnSession(childSessionId).catch(() => {})
              }
            }
          }
          return
        }
        if (method === 'Target.targetInfoChanged') {
          const p = params as { targetInfo?: { targetId?: string; url?: string } }
          if (p.targetInfo?.targetId !== undefined) {
            for (const entry of this.subframeSessions.values()) {
              if (entry.targetId === p.targetInfo.targetId && p.targetInfo.url !== undefined) {
                entry.url = p.targetInfo.url
              }
            }
          }
          return
        }
        if (method === 'Target.detachedFromTarget') {
          const p = params as { sessionId?: string }
          if (p.sessionId !== undefined) this.subframeSessions.delete(p.sessionId)
        }
      }
      this.webContents.debugger.on('message', this.targetListener)
    }
    await this.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    })
    this.subframeAutoAttached = true
  }

  /** 为跨源 OOPIF 查找对应的 CDP flattened `sessionId`（无匹配返回 `undefined`，回退主会话）。 */
  async resolveSubframeSessionId(hint: {
    url: string
    origin: string
    topFrameRect?: { x: number; y: number; width: number; height: number }
  }): Promise<string | undefined> {
    if (!this.attached) return undefined
    try {
      await this.ensureSubframeTargets()
    } catch {
      return undefined
    }
    const normalizeHref = (raw: string): string => {
      try {
        return new URL(raw).href
      } catch {
        return raw.trim()
      }
    }
    const originOf = (raw: string): string => {
      try {
        return new URL(raw).origin
      } catch {
        return ''
      }
    }
    const findCandidates = (): {
      candidates: Array<{ sessionId: string; targetId: string; url: string; parentSessionId?: string }>
      exactMatch: boolean
    } => {
      const all = [...this.subframeSessions.values()]
      const targetHref = normalizeHref(hint.url)
      const exact = targetHref !== '' ? all.filter((s) => normalizeHref(s.url) === targetHref) : []
      if (exact.length > 0) return { candidates: exact, exactMatch: true }
      const byOrigin = hint.origin !== '' ? all.filter((s) => originOf(s.url) === hint.origin) : []
      return { candidates: byOrigin, exactMatch: false }
    }
    let found = findCandidates()
    if (found.candidates.length === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
      found = findCandidates()
    }
    const { candidates, exactMatch } = found
    if (candidates.length === 0) return undefined
    if (exactMatch && (candidates.length === 1 || hint.topFrameRect === undefined)) {
      return candidates[0]!.sessionId
    }
    if (hint.topFrameRect === undefined) {
      return candidates.length === 1 ? candidates[0]!.sessionId : undefined
    }

    // 读取主视口滚动偏移，将 DOM.getBoxModel 文档坐标转换为视口坐标后再与 topFrameRect 比对
    let scrollX = 0
    let scrollY = 0
    try {
      const metrics = (await this.send('Page.getLayoutMetrics')) as {
        cssLayoutViewport?: { pageX?: number; pageY?: number }
        layoutViewport?: { pageX?: number; pageY?: number }
      }
      const vp = metrics?.cssLayoutViewport ?? metrics?.layoutViewport
      if (typeof vp?.pageX === 'number' && Number.isFinite(vp.pageX)) scrollX = vp.pageX
      if (typeof vp?.pageY === 'number' && Number.isFinite(vp.pageY)) scrollY = vp.pageY
    } catch {
      // 忽略（如精简单测桩未实现 Page.getLayoutMetrics 时保持 0）
    }

    // 多个同 URL OOPIF 或 origin 回退消歧：按视口坐标匹配最近目标
    let bestSessionId: string | undefined = exactMatch ? candidates[0]!.sessionId : undefined
    let bestDist = Number.POSITIVE_INFINITY
    const targetX = hint.topFrameRect.x
    const targetY = hint.topFrameRect.y
    for (const candidate of candidates) {
      try {
        const owner = (await this.send(
          'DOM.getFrameOwner',
          { frameId: candidate.targetId },
          candidate.parentSessionId,
        )) as { backendNodeId?: number }
        if (typeof owner?.backendNodeId !== 'number') continue
        const box = (await this.send(
          'DOM.getBoxModel',
          { backendNodeId: owner.backendNodeId },
          candidate.parentSessionId,
        )) as { model?: { content?: number[] } }
        const quad = box?.model?.content
        if (Array.isArray(quad) && quad.length >= 2) {
          const vpX = (quad[0] ?? 0) - (candidate.parentSessionId === undefined ? scrollX : 0)
          const vpY = (quad[1] ?? 0) - (candidate.parentSessionId === undefined ? scrollY : 0)
          const dist = Math.hypot(vpX - targetX, vpY - targetY)
          if (dist < bestDist) {
            bestDist = dist
            bestSessionId = candidate.sessionId
          }
        }
      } catch {
        // 忽略单个目标消歧失败
      }
    }
    if (!exactMatch && bestDist > OOPIF_ORIGIN_FALLBACK_MAX_DIST_PX) {
      return candidates.length === 1 && !Number.isFinite(bestDist) ? candidates[0]!.sessionId : undefined
    }
    return bestSessionId
  }

  /** 将指针移动到视口坐标（触发 `:hover` / `mouseenter` / `mouseover`）。 */
  async hover(x: number, y: number, sessionId?: string): Promise<void> {
    await this.send(
      'Input.dispatchMouseEvent',
      {
        type: 'mouseMoved',
        x,
        y,
        button: 'none',
        clickCount: 0,
      },
      sessionId,
    )
  }

  /** 点击视口坐标（可信输入，物理上不经过透明拦截层；支持单击、双击与跨源 OOPIF flattened session）。 */
  async click(x: number, y: number, clickCount = 1, sessionId?: string): Promise<void> {
    if (!Number.isInteger(clickCount) || clickCount < 1) {
      throw new GinkoError('INVALID_INPUT', `不支持的点击次数：${String(clickCount)}`)
    }
    await this.hover(x, y, sessionId)
    for (let current = 1; current <= clickCount; current += 1) {
      await this.send(
        'Input.dispatchMouseEvent',
        {
          type: 'mousePressed',
          x,
          y,
          button: 'left',
          buttons: 1,
          clickCount: current,
        },
        sessionId,
      )
      await this.send(
        'Input.dispatchMouseEvent',
        {
          type: 'mouseReleased',
          x,
          y,
          button: 'left',
          buttons: 0,
          clickCount: current,
        },
        sessionId,
      )
    }
  }

  /** 在焦点元素上插入文本（先由探针 focus + select，替换已有内容；支持跨源 OOPIF flattened session）。 */
  async insertText(text: string, sessionId?: string): Promise<void> {
    await this.send('Input.insertText', { text }, sessionId)
  }

  /** 按键（单键或修饰键组合，如 `Enter`、`a`、`Control+a`、`Control+Shift+z`；支持跨源 OOPIF flattened session）。 */
  async press(keySpec: string, sessionId?: string): Promise<void> {
    const { modifiers, mainKey, mask } = parseKeySpec(keySpec)
    const hasShift = (mask & MODIFIER_SHIFT) !== 0
    const hasCommandModifier = (mask & (MODIFIER_ALT | MODIFIER_CONTROL | MODIFIER_META)) !== 0
    const resolvedKey = hasShift && mainKey.shiftedKey !== undefined ? mainKey.shiftedKey : mainKey.key
    const text =
      !hasCommandModifier && mainKey.text !== undefined
        ? hasShift && mainKey.shiftedKey !== undefined
          ? mainKey.shiftedKey
          : mainKey.text
        : undefined

    const pressedModifiers: ModifierDescriptor[] = []
    let activeModifiers = 0
    let caughtError: unknown = null
    let hasError = false
    const macCommands =
      process.platform === 'darwin' && (mask & MODIFIER_META) !== 0 && (mask & (MODIFIER_CONTROL | MODIFIER_ALT)) === 0
        ? (mask & MODIFIER_SHIFT) !== 0 && mainKey.key.toLowerCase() === 'z'
          ? ['redo']
          : (mask & MODIFIER_SHIFT) === 0
            ? MAC_META_COMMANDS[mainKey.key.toLowerCase()]
            : undefined
        : undefined
    try {
      for (const mod of modifiers) {
        const nextModifiers = activeModifiers | mod.bit
        await this.send(
          'Input.dispatchKeyEvent',
          {
            type: 'keyDown',
            key: mod.key,
            code: mod.code,
            windowsVirtualKeyCode: mod.windowsVirtualKeyCode,
            nativeVirtualKeyCode: mod.windowsVirtualKeyCode,
            modifiers: nextModifiers,
          },
          sessionId,
        )
        activeModifiers = nextModifiers
        pressedModifiers.push(mod)
      }
      await this.send(
        'Input.dispatchKeyEvent',
        {
          type: 'keyDown',
          key: resolvedKey,
          code: mainKey.code,
          windowsVirtualKeyCode: mainKey.windowsVirtualKeyCode,
          nativeVirtualKeyCode: mainKey.windowsVirtualKeyCode,
          modifiers: activeModifiers,
          ...(text !== undefined ? { text } : {}),
          ...(macCommands !== undefined ? { commands: [...macCommands] } : {}),
        },
        sessionId,
      )
      await this.send(
        'Input.dispatchKeyEvent',
        {
          type: 'keyUp',
          key: resolvedKey,
          code: mainKey.code,
          windowsVirtualKeyCode: mainKey.windowsVirtualKeyCode,
          nativeVirtualKeyCode: mainKey.windowsVirtualKeyCode,
          modifiers: activeModifiers,
        },
        sessionId,
      )
    } catch (error) {
      caughtError = error
      hasError = true
    }

    let releaseError: unknown = null
    let hasReleaseError = false
    while (pressedModifiers.length > 0) {
      const mod = pressedModifiers.pop()!
      activeModifiers &= ~mod.bit
      if (hasError && !this.attached) continue
      try {
        await this.send(
          'Input.dispatchKeyEvent',
          {
            type: 'keyUp',
            key: mod.key,
            code: mod.code,
            windowsVirtualKeyCode: mod.windowsVirtualKeyCode,
            nativeVirtualKeyCode: mod.windowsVirtualKeyCode,
            modifiers: activeModifiers,
          },
          sessionId,
        )
      } catch (error) {
        if (!hasReleaseError) {
          releaseError = error
          hasReleaseError = true
        }
      }
    }
    if (hasError) throw caughtError
    if (hasReleaseError) throw releaseError
  }

  /** 鼠标滚轮到视口坐标（支持跨源 OOPIF flattened session）。 */
  async scroll(x: number, y: number, deltaY: number, sessionId?: string): Promise<void> {
    await this.send(
      'Input.dispatchMouseEvent',
      {
        type: 'mouseWheel',
        x,
        y,
        deltaX: 0,
        deltaY,
      },
      sessionId,
    )
  }

  /**
   * 受控标签原生 UI 守卫：JS 对话框自动 dismiss（confirm→false / prompt→取消）、
   * 文件选择器拦截并转人工（tab-model §8）。仅对 ②③ / 借出中的 ① 开启。
   */
  enableControlledGuards(onEvent: (type: string, detail?: unknown) => void): void {
    if (this.guardListener !== null) return
    this.guardListener = (_event, method, params) => {
      if (method === 'Page.javascriptDialogOpening') {
        void this.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {})
        onEvent('dialog_dismissed', params)
        return
      }
      if (method === 'Page.fileChooserOpened') {
        // 保持 setInterceptFileChooserDialog(true) 开启直到收回 detach，避免第二次点击弹出原生文件框（I4）。
        onEvent('file_chooser', params)
      }
    }
    this.webContents.debugger.on('message', this.guardListener)
    void this.send('Page.enable').catch(() => {})
    void this.send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {})
  }

  private enableFetchOnSession(sessionId?: string): Promise<unknown> {
    return this.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId)
  }

  /**
   * 开启写端点闸门（CDP `Fetch` 拦截 Request 阶段，覆盖主帧及全部 flattened OOPIF 子目标，I18）。
   * `handler` 决定放行（continue）还是挂起（hold，等确认卡票据）。
   */
  async enableRequestInterception(
    handler: (details: GateRequestDetails) => Promise<'continue' | 'hold'>,
  ): Promise<void> {
    if (this.fetchListener !== null) {
      this.interceptionHandler = handler
      return
    }
    this.interceptionHandler = handler
    this.fetchListener = (_event, method, params, sessionId?: string) => {
      if (method !== 'Fetch.requestPaused') return
      const payload = params as {
        requestId: string
        request: { url: string; method: string; postData?: string }
        resourceType: string
      }
      const targetSessionId = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
      runSystemEventFrame('Fetch.requestPaused', {}, () => {
        void this.handlePausedRequest(
          {
            requestId: payload.requestId,
            url: payload.request.url,
            method: payload.request.method,
            ...(payload.request.postData !== undefined ? { postData: payload.request.postData } : {}),
            resourceType: payload.resourceType,
          },
          targetSessionId,
        )
      })
    }
    this.webContents.debugger.on('message', this.fetchListener)
    try {
      await this.enableFetchOnSession()
    } catch (error) {
      try {
        if (this.fetchListener !== null) {
          this.webContents.debugger.removeListener('message', this.fetchListener)
        }
      } catch {
        // 忽略清理异常
      }
      this.fetchListener = null
      this.interceptionHandler = null
      throw error
    }
    // BR-CDP1：对已有 OOPIF 子目标立即启用 Fetch.enable，并开启后续子目标自动附加。
    // Electron 45 中未加载文档的全新离屏 WebContents 上立即调用 Target.setAutoAttach 会挂死渲染进程：
    // 仅在文档已导航（或无 getURL 的精简桩）时立即执行，未导航标签推迟到首次 did-navigate。
    const hasGetUrl = typeof this.webContents.getURL === 'function'
    const currentUrl = hasGetUrl ? this.webContents.getURL() : 'https://stub.local/'
    const tasks: Array<Promise<unknown>> = [...this.subframeSessions.keys()].map((sid) =>
      this.enableFetchOnSession(sid).catch(() => {}),
    )
    if (currentUrl !== '' && currentUrl !== 'about:blank') {
      tasks.push(this.ensureSubframeTargets().catch(() => {}))
    } else if (
      this.deferredSubframeAttachListener === null &&
      typeof (this.webContents as unknown as { once?: unknown }).once === 'function'
    ) {
      const listener = () => {
        this.deferredSubframeAttachListener = null
        if (this.attached && this.fetchListener !== null) {
          void this.ensureSubframeTargets().catch(() => {})
        }
      }
      this.deferredSubframeAttachListener = listener
      this.webContents.once('did-navigate', listener)
    }
    await Promise.all(tasks)
  }

  /** 进入收回/关闭结清阶段：后续新到请求一律立即 fail，同时排空既有挂起请求。 */
  beginDrain(): void {
    this.draining = true
    void this.failAllPausedRequests('BlockedByClient')
  }

  /**
   * 收回结清超时进入 `reclaim_stuck` 时调用：盾牌已摘、控制权已归还人类，
   * 必须立即停用 Fetch 拦截并放行后续人类流量，严禁 `draining=true` 静默掐断人类上网。
   */
  releaseHumanTrafficOnStuck(): void {
    this.draining = false
    this.interceptionHandler = null
    if (this.fetchListener !== null) {
      try {
        this.webContents.debugger.removeListener('message', this.fetchListener)
      } catch {
        // 忽略清理异常
      }
      this.fetchListener = null
    }
    if (!this.attached) return
    void this.send('Fetch.disable').catch(() => undefined)
    for (const sid of this.subframeSessions.keys()) {
      void this.send('Fetch.disable', {}, sid).catch(() => undefined)
    }
  }

  private async handlePausedRequest(details: GateRequestDetails, sessionId?: string): Promise<void> {
    // 先占位登记结算 Promise，避免 `await handler` 期间收回/作废漏掉在途请求。
    let settle: (() => void) | null = null
    const settled = new Promise<void>((resolve) => {
      settle = resolve
    })
    this.pausedRequests.set(details.requestId, {
      settle: () => settle?.(),
      ...(sessionId !== undefined ? { sessionId } : {}),
    })
    this.trackPendingWrite(details.requestId, settled)

    if (this.draining || !this.attached) {
      await this.failPausedRequest(details.requestId, 'BlockedByClient')
      return
    }
    const handler = this.interceptionHandler
    if (handler === null) {
      await this.continuePausedRequest(details.requestId)
      return
    }
    let decision: 'continue' | 'hold' = 'continue'
    try {
      decision = await handler(details)
    } catch {
      // 闸门处理失败必须 fail-closed：失败该请求，绝不静默放行到服务端
      await this.failPausedRequest(details.requestId, 'BlockedByClient')
      return
    }
    if (this.draining || !this.attached) {
      await this.failPausedRequest(details.requestId, 'BlockedByClient')
      return
    }
    if (!this.pausedRequests.has(details.requestId)) return
    if (decision === 'continue') {
      await this.continuePausedRequest(details.requestId)
    }
  }

  /** 放行被挂起的请求（票据 CAS 成功后调用）。 */
  async continuePausedRequest(requestId: string): Promise<void> {
    const entry = this.pausedRequests.get(requestId)
    this.pausedRequests.delete(requestId)
    try {
      await this.send('Fetch.continueRequest', { requestId }, entry?.sessionId)
    } catch {
      // 页面已取消请求：忽略
    }
    entry?.settle()
  }

  /** 拒绝 / 收回：失败该请求（服务端零请求到达）。 */
  async failPausedRequest(requestId: string, errorReason = 'BlockedByClient'): Promise<void> {
    const entry = this.pausedRequests.get(requestId)
    this.pausedRequests.delete(requestId)
    try {
      await this.send('Fetch.failRequest', { requestId, errorReason }, entry?.sessionId)
    } catch {
      // 已失败 / 页面已取消：忽略
    }
    entry?.settle()
  }

  /** 收回 / 关闭：并发失败该标签全部挂起写请求（BR-CDP1）。 */
  async failAllPausedRequests(errorReason = 'BlockedByClient'): Promise<void> {
    await Promise.all(
      [...this.pausedRequests.keys()].map((requestId) => this.failPausedRequest(requestId, errorReason)),
    )
  }

  get pausedRequestCount(): number {
    return this.pausedRequests.size
  }

  /** 记录一个被闸门挂起的请求（供收回第二段等待）。 */
  trackPendingWrite(requestId: string, promise: Promise<void>): void {
    this.pendingWrites.set(requestId, promise)
    void promise.finally(() => {
      this.pendingWrites.delete(requestId)
    })
  }

  /**
   * 收回第二段：循环等待所有挂起写请求（含结清期内新到请求）settle（有界）。
   * @returns 是否在期限内全部结清（false 表示需要 `reclaim_stuck` 告警并保持 attached）
   */
  async settlePendingWrites(timeoutMs = 2_000): Promise<boolean> {
    const deadline = Date.now() + Math.max(1, timeoutMs)
    while (this.pendingWrites.size > 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return false
      const snapshot = [...this.pendingWrites.values()]
      let timer: NodeJS.Timeout | null = null
      let timedOut = false
      try {
        await Promise.race([
          Promise.allSettled(snapshot),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true
              resolve()
            }, remaining)
            timer.unref?.()
          }),
        ])
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
      if (timedOut) return false
    }
    return true
  }

  private cleanupSession(callNativeDetach: boolean): void {
    this.attached = false
    try {
      const dbg = this.webContents.debugger
      dbg.removeListener('detach', this.detachListener)
      if (this.guardListener !== null) {
        dbg.removeListener('message', this.guardListener)
      }
      if (this.fetchListener !== null) {
        dbg.removeListener('message', this.fetchListener)
      }
      if (this.targetListener !== null) {
        dbg.removeListener('message', this.targetListener)
      }
      if (this.deferredSubframeAttachListener !== null) {
        this.webContents.removeListener?.('did-navigate', this.deferredSubframeAttachListener)
      }
      if (callNativeDetach) {
        dbg.detach()
      }
    } catch {
      // 已被外部 detach 或 webContents 已销毁时忽略
    } finally {
      this.guardListener = null
      this.fetchListener = null
      this.targetListener = null
      this.deferredSubframeAttachListener = null
      this.interceptionHandler = null
      this.draining = false
      this.subframeAutoAttached = false
      this.subframeSessions.clear()
      for (const entry of this.pausedRequests.values()) entry.settle()
      this.pausedRequests.clear()
      this.pendingWrites.clear()
    }
  }

  async detach(): Promise<void> {
    if (!this.attached) return
    this.cleanupSession(true)
  }
}
