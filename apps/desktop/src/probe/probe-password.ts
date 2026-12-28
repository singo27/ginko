/**
 * 浏览器底层隔离世界密码捕捉与自动填充探针（纯 DOM 逻辑，零 `window` 暴露、零 `electron` 依赖）。
 *
 * 纪律（security.md S5 / I12 / I22）：
 * - 不向页面 `window` 挂载任何属性；
 * - 只处理真实用户输入（`event.isTrusted === true`）；
 * - 收到 `set-enabled: false`（标签借出 / 受控 / OSR）立即静音并清空全部内存暂存；
 * - 写入使用 `HTMLInputElement.prototype` 原生 setter + `InputEvent('input')` + `Event('change')`，
 *   兼容 React / Vue / Angular / Shadow DOM，且填充期间屏蔽反向捕捉。
 */
import type { PasswordPageCommand, PasswordPageEvent } from '@ginko/desktop-contracts'

export type PasswordProbeOptions = {
  document: Document
  window: Window
  location: Location
  emit: (event: PasswordPageEvent) => void
}

export type PasswordProbeHandle = {
  handleCommand(command: PasswordPageCommand): void
  dispose(): void
}

const USERNAME_AUTOCOMPLETE_TOKENS = new Set(['username', 'email', 'tel', 'tel-national'])
const EXCLUDED_INPUT_PATTERN =
  /\b(otp|totp|2fa|mfa|sms|captcha|vcode|verify|verification|search|query|filter|coupon|promo|zip|postal|code)\b|验证码|搜索|校验码|动态码|短信/i
const USERNAME_HINT_PATTERN =
  /\b(user|username|account|login|email|mail|phone|mobile|tel|uid|member|passport|identifier)\b|账号|用户名|手机|邮箱|登录名|工号/i
const TWO_STEP_USERNAME_TTL_MS = 120_000
const TYPED_DEBOUNCE_MS = 180
const MUTATION_DEBOUNCE_MS = 220

function getHttpOrigin(loc: Location): string | null {
  try {
    const origin = loc.origin
    if (typeof origin !== 'string') return null
    if (!origin.startsWith('https://') && !origin.startsWith('http://')) return null
    return origin.toLowerCase()
  } catch {
    return null
  }
}

function isTopLevelWindow(win: Window): boolean {
  try {
    return win === win.top
  } catch {
    return false
  }
}

function resolveTopViewportAnchorRect(
  win: Window,
  input: HTMLInputElement,
): { x: number; y: number; width: number; height: number } | null {
  const rect = input.getBoundingClientRect()
  if (rect.width < 8 || rect.height < 8) return null
  let offsetX = 0
  let offsetY = 0
  let cursor: Window = win
  for (let depth = 0; depth < 16; depth += 1) {
    let isTop = false
    try {
      isTop = cursor === cursor.top
    } catch {
      return null
    }
    if (isTop) {
      return {
        x: Math.round((rect.left ?? rect.x) + offsetX),
        y: Math.round((rect.top ?? rect.y) + offsetY),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      }
    }
    try {
      const frameEl = cursor.frameElement as HTMLElement | null
      if (frameEl === null || frameEl === undefined) return null
      const frameRect = frameEl.getBoundingClientRect()
      if (frameRect.width < 16 || frameRect.height < 16) return null
      offsetX += (frameRect.left ?? frameRect.x) + (frameEl.clientLeft ?? 0)
      offsetY += (frameRect.top ?? frameRect.y) + (frameEl.clientTop ?? 0)
      if (cursor.parent === cursor) return null
      cursor = cursor.parent
    } catch {
      // 跨源父帧无法读取 frameElement 偏移，拒绝上报锚点以防错位或 UI 诱导
      return null
    }
  }
  return null
}

function isInputElement(node: unknown): node is HTMLInputElement {
  return (
    node !== null &&
    typeof node === 'object' &&
    (node as { nodeType?: number }).nodeType === 1 &&
    (node as { tagName?: string }).tagName?.toUpperCase() === 'INPUT'
  )
}

function isVisibleInput(win: Window, input: HTMLInputElement): boolean {
  if (!input.isConnected) return false
  if (input.disabled || input.readOnly) return false
  if (input.getAttribute('aria-hidden') === 'true') return false
  try {
    const style = win.getComputedStyle(input)
    if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity || '1') <= 0) {
      return false
    }
    const rect = input.getBoundingClientRect()
    return rect.width >= 8 && rect.height >= 8
  } catch {
    return false
  }
}

function inputTypeOf(input: HTMLInputElement): string {
  return (input.type || input.getAttribute('type') || '').toLowerCase()
}

function isPasswordInput(win: Window, input: HTMLInputElement): boolean {
  if (inputTypeOf(input) !== 'password') return false
  return isVisibleInput(win, input)
}

function inputHintText(input: HTMLInputElement): string {
  return [
    input.name ?? input.getAttribute('name') ?? '',
    input.id ?? input.getAttribute('id') ?? '',
    input.placeholder ?? input.getAttribute('placeholder') ?? '',
    input.getAttribute('autocomplete') ?? '',
    input.getAttribute('aria-label') ?? '',
  ].join(' ')
}

function isExcludedAsUsername(input: HTMLInputElement): boolean {
  const ac = (input.getAttribute('autocomplete') ?? '').trim().toLowerCase()
  if (ac === 'one-time-code' || ac.includes('cc-') || ac.includes('new-password') || ac.includes('current-password')) {
    return true
  }
  const type = inputTypeOf(input) || 'text'
  if (type !== 'text' && type !== 'email' && type !== 'tel' && type !== '') return true
  return EXCLUDED_INPUT_PATTERN.test(inputHintText(input))
}

function isExplicitUsernameInput(win: Window, input: HTMLInputElement): boolean {
  if (!isVisibleInput(win, input) || isExcludedAsUsername(input)) return false
  const acTokens = (input.getAttribute('autocomplete') ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (acTokens.some((token) => USERNAME_AUTOCOMPLETE_TOKENS.has(token))) return true
  const type = inputTypeOf(input) || 'text'
  if (type === 'email' || type === 'tel') return true
  return USERNAME_HINT_PATTERN.test(inputHintText(input))
}

function collectInputsDeep(root: Document | ShadowRoot | Element, out: HTMLInputElement[] = []): HTMLInputElement[] {
  const walker = (node: ParentNode): void => {
    const rawChildren = node.children
    const children =
      rawChildren !== undefined && rawChildren !== null
        ? rawChildren
        : (node as Document).documentElement
          ? [(node as Document).documentElement]
          : (node as Document).body
            ? [(node as Document).body]
            : []
    for (let i = 0; i < children.length; i += 1) {
      const el = children[i]!
      if (isInputElement(el)) out.push(el)
      const shadow = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot
      if (shadow !== null && shadow !== undefined) walker(shadow)
      walker(el)
    }
  }
  walker(root)
  return out
}

function findScopeContainer(input: HTMLInputElement, doc: Document): ParentNode {
  if (input.form !== null && input.form !== undefined) return input.form
  let cursor: Node | null = input.parentNode
  for (let depth = 0; depth < 6 && cursor !== null; depth += 1) {
    if (cursor.nodeType === 11) return cursor as ShadowRoot
    if (cursor.nodeType === 1) {
      const el = cursor as Element
      const tag = el.tagName.toUpperCase()
      if (tag === 'FORM' || tag === 'MAIN' || tag === 'SECTION' || el.getAttribute('role') === 'dialog') {
        return el
      }
      const inputs = collectInputsDeep(el)
      if (inputs.length >= 2 && inputs.length <= 20) return el
    }
    cursor = cursor.parentNode
  }
  return doc
}

function findUsernameForPassword(win: Window, doc: Document, passwordInput: HTMLInputElement): HTMLInputElement | null {
  const container = findScopeContainer(passwordInput, doc)
  const inputs = collectInputsDeep(container as Element)
  const pwdIdx = inputs.indexOf(passwordInput)
  const before = pwdIdx > 0 ? inputs.slice(0, pwdIdx).reverse() : []

  for (const candidate of before) {
    if (isExplicitUsernameInput(win, candidate)) return candidate
  }
  for (const candidate of before) {
    if (isVisibleInput(win, candidate) && !isExcludedAsUsername(candidate)) return candidate
  }
  // 极少数表单把账号放在密码框之后（CSS flex-reverse）
  const after = pwdIdx >= 0 ? inputs.slice(pwdIdx + 1) : inputs
  for (const candidate of after) {
    if (isExplicitUsernameInput(win, candidate)) return candidate
  }
  return null
}

function findPasswordForUsername(win: Window, doc: Document, usernameInput: HTMLInputElement): HTMLInputElement | null {
  const container = findScopeContainer(usernameInput, doc)
  const inputs = collectInputsDeep(container as Element)
  const userIdx = inputs.indexOf(usernameInput)
  const after = userIdx >= 0 ? inputs.slice(userIdx + 1) : inputs
  for (const candidate of after) {
    if (isPasswordInput(win, candidate)) return candidate
  }
  for (const candidate of inputs) {
    if (isPasswordInput(win, candidate)) return candidate
  }
  return null
}

function setNativeInputValue(win: Window, input: HTMLInputElement, value: string): void {
  const winInput = (win as unknown as { HTMLInputElement?: typeof HTMLInputElement }).HTMLInputElement
  const proto =
    winInput?.prototype ?? (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : undefined)
  const setter = proto !== undefined ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined
  if (typeof setter === 'function') {
    setter.call(input, value)
  } else {
    input.value = value
  }
  try {
    // 禁止把明文密码写入 InputEvent.data 暴露给主世界全局监听器（data 固定 null，框架经 target.value 读取）
    input.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        composed: true,
        inputType: 'insertReplacementText',
        data: null,
      }),
    )
  } catch {
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  }
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function eventTargetInput(event: Event): HTMLInputElement | null {
  if (typeof event.composedPath === 'function') {
    const path = event.composedPath()
    for (const item of path) {
      if (isInputElement(item)) return item
    }
  }
  return isInputElement(event.target) ? event.target : null
}

export function installPasswordProbe(options: PasswordProbeOptions): PasswordProbeHandle {
  const { document: doc, window: win, location: loc, emit } = options
  let enabled = true
  let suppressCapture = false
  let suppressTimer: ReturnType<typeof setTimeout> | null = null
  let typedTimer: ReturnType<typeof setTimeout> | null = null
  let mutationTimer: ReturnType<typeof setTimeout> | null = null
  let lastFocusedInput: HTMLInputElement | null = null
  let lastReadySignature = ''
  let twoStepUsername: { origin: string; value: string; at: number } | null = null
  const trackedPasswords = new Set<HTMLInputElement>()

  const readTwoStepUsername = (origin: string): string => {
    if (twoStepUsername === null) return ''
    if (twoStepUsername.origin !== origin || Date.now() - twoStepUsername.at > TWO_STEP_USERNAME_TTL_MS) {
      twoStepUsername = null
      return ''
    }
    return twoStepUsername.value
  }

  const getVisiblePasswords = (): HTMLInputElement[] =>
    collectInputsDeep(doc).filter((input) => isPasswordInput(win, input))

  const announceReadyIfNeeded = (): void => {
    if (!enabled) return
    const origin = getHttpOrigin(loc)
    if (origin === null) return
    const passwords = getVisiblePasswords()
    if (passwords.length === 0) return
    // 跳过明显的改密/注册双密码确认框（超过 1 个可见密码框且新密码标记）
    const isLikelySignup =
      passwords.length >= 2 &&
      passwords.some((el) => (el.getAttribute('autocomplete') ?? '').toLowerCase().includes('new-password'))
    if (isLikelySignup) return
    const primaryPwd = passwords[0]!
    const userEl = findUsernameForPassword(win, doc, primaryPwd)
    const hasEmptyCredentials = primaryPwd.value === '' && (userEl === null || userEl.value === '')
    const sig = `${origin}|${passwords.length}|${hasEmptyCredentials ? '1' : '0'}`
    if (sig === lastReadySignature) return
    lastReadySignature = sig
    emit({
      kind: 'page-ready',
      origin,
      topLevel: isTopLevelWindow(win),
      hasPasswordField: true,
      hasEmptyCredentials,
    })
  }

  const resolveUsernameValue = (origin: string, passwordInput: HTMLInputElement): string => {
    const userEl = findUsernameForPassword(win, doc, passwordInput)
    const direct = userEl?.value.trim() ?? ''
    if (direct !== '') return direct
    return readTwoStepUsername(origin)
  }

  const scheduleTypedEmit = (passwordInput: HTMLInputElement): void => {
    if (typedTimer !== null) clearTimeout(typedTimer)
    typedTimer = setTimeout(() => {
      typedTimer = null
      if (!enabled || suppressCapture) return
      const origin = getHttpOrigin(loc)
      if (origin === null) return
      const password = passwordInput.value
      if (password === '') return
      trackedPasswords.add(passwordInput)
      emit({
        kind: 'credentials-typed',
        origin,
        username: resolveUsernameValue(origin, passwordInput),
        password,
      })
    }, TYPED_DEBOUNCE_MS)
  }

  const onInputOrChange = (event: Event): void => {
    if (!enabled || suppressCapture || event.isTrusted !== true) return
    const input = eventTargetInput(event)
    if (input === null) return
    const origin = getHttpOrigin(loc)
    if (origin === null) return

    if (isPasswordInput(win, input)) {
      if (input.value !== '') scheduleTypedEmit(input)
      return
    }
    if (isExplicitUsernameInput(win, input) || (isVisibleInput(win, input) && !isExcludedAsUsername(input))) {
      const value = input.value.trim()
      if (value !== '') {
        twoStepUsername = { origin, value, at: Date.now() }
      }
      const pairedPwd = findPasswordForUsername(win, doc, input)
      if (pairedPwd !== null && pairedPwd.value !== '') {
        scheduleTypedEmit(pairedPwd)
      }
    }
  }

  const onFocusIn = (event: Event): void => {
    if (!enabled || suppressCapture) return
    // 页面 WebContents 未获原生焦点时（如用户正在地址栏输入），忽略网页脚本主动触发的 el.focus()
    if (typeof doc.hasFocus === 'function' && !doc.hasFocus()) return
    const input = eventTargetInput(event)
    if (input === null) return
    const origin = getHttpOrigin(loc)
    if (origin === null) return

    let fieldKind: 'username' | 'password' | null = null
    if (isPasswordInput(win, input)) {
      fieldKind = 'password'
    } else if (isVisibleInput(win, input) && !isExcludedAsUsername(input)) {
      const hasPairedPassword = findPasswordForUsername(win, doc, input) !== null
      if (hasPairedPassword || isExplicitUsernameInput(win, input)) {
        fieldKind = 'username'
      }
    }
    if (fieldKind === null) return
    lastFocusedInput = input
    const anchorRect = resolveTopViewportAnchorRect(win, input)
    if (anchorRect === null) return
    emit({
      kind: 'field-focus',
      origin,
      topLevel: isTopLevelWindow(win),
      fieldKind,
      anchorRect,
    })
  }

  const onFocusOut = (event: Event): void => {
    if (!enabled || suppressCapture) return
    const input = eventTargetInput(event)
    if (input === null || input !== lastFocusedInput) return
    emit({ kind: 'field-blur' })
  }

  const onSubmit = (event: Event): void => {
    if (!enabled || suppressCapture) return
    const origin = getHttpOrigin(loc)
    if (origin === null) return
    const form = event.target instanceof Element ? event.target : doc
    const passwords = collectInputsDeep(form).filter((el) => inputTypeOf(el) === 'password' && el.value !== '')
    if (passwords.length === 0) return
    // 双密码确认框内容不一致（未通过表单校验）时不提示保存
    if (passwords.length >= 2 && new Set(passwords.map((el) => el.value)).size > 1) return
    const primaryPwd = passwords[0]!
    const username = resolveUsernameValue(origin, primaryPwd)
    trackedPasswords.delete(primaryPwd)
    emit({
      kind: 'form-submitted',
      origin,
      username,
      password: primaryPwd.value,
    })
  }

  const checkTrackedDisappeared = (): void => {
    if (!enabled || trackedPasswords.size === 0) return
    const origin = getHttpOrigin(loc)
    if (origin === null) {
      trackedPasswords.clear()
      return
    }
    let disappeared = false
    for (const input of [...trackedPasswords]) {
      if (!isVisibleInput(win, input)) {
        trackedPasswords.delete(input)
        disappeared = true
      }
    }
    if (disappeared) {
      emit({ kind: 'form-disappeared', origin })
    }
  }

  const scheduleMutationCheck = (): void => {
    if (!enabled) return
    if (mutationTimer !== null) clearTimeout(mutationTimer)
    mutationTimer = setTimeout(() => {
      mutationTimer = null
      checkTrackedDisappeared()
      announceReadyIfNeeded()
    }, MUTATION_DEBOUNCE_MS)
  }

  const applyFill = (command: Extract<PasswordPageCommand, { kind: 'fill' }>): void => {
    if (!enabled) return
    const currentOrigin = getHttpOrigin(loc)
    if (currentOrigin === null || currentOrigin !== command.origin.trim().toLowerCase()) return
    let passwordEl: HTMLInputElement | null = null
    let usernameEl: HTMLInputElement | null = null

    if (lastFocusedInput !== null && lastFocusedInput.isConnected) {
      if (isPasswordInput(win, lastFocusedInput)) {
        passwordEl = lastFocusedInput
        usernameEl = findUsernameForPassword(win, doc, passwordEl)
      } else if (isVisibleInput(win, lastFocusedInput)) {
        usernameEl = lastFocusedInput
        passwordEl = findPasswordForUsername(win, doc, usernameEl)
      }
    }
    if (passwordEl === null) {
      const passwords = getVisiblePasswords()
      if (passwords.length > 0) {
        passwordEl = passwords[0]!
        usernameEl = usernameEl ?? findUsernameForPassword(win, doc, passwordEl)
      }
    }
    if (passwordEl === null && usernameEl === null) return

    if (command.preferEmptyOnly === true) {
      const pwdOccupied = passwordEl !== null && passwordEl.value !== ''
      const userOccupied =
        usernameEl !== null && usernameEl.value.trim() !== '' && usernameEl.value.trim() !== command.username.trim()
      if (pwdOccupied || userOccupied) return
    }

    suppressCapture = true
    if (suppressTimer !== null) clearTimeout(suppressTimer)
    try {
      if (usernameEl !== null && command.username !== '') {
        setNativeInputValue(win, usernameEl, command.username)
      }
      if (passwordEl !== null && command.password !== '') {
        setNativeInputValue(win, passwordEl, command.password)
      }
    } finally {
      suppressTimer = setTimeout(() => {
        suppressCapture = false
        suppressTimer = null
      }, 250)
    }
  }

  doc.addEventListener('input', onInputOrChange, true)
  doc.addEventListener('change', onInputOrChange, true)
  doc.addEventListener('focusin', onFocusIn, true)
  doc.addEventListener('focusout', onFocusOut, true)
  doc.addEventListener('submit', onSubmit, true)

  const onReady = () => announceReadyIfNeeded()
  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', onReady, { once: true })
  } else {
    queueMicrotask(onReady)
  }
  win.addEventListener('load', onReady, { once: true })

  let observer: MutationObserver | null = null
  const startObserver = () => {
    const ObserverCtor =
      (win as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver ?? globalThis.MutationObserver
    if (observer !== null || typeof ObserverCtor !== 'function') return
    const root = doc.documentElement ?? doc.body
    if (root === null) return
    const instance = new ObserverCtor(() => scheduleMutationCheck())
    instance.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'hidden', 'type'],
    })
    observer = instance
  }
  if (doc.documentElement !== null) startObserver()
  else doc.addEventListener('DOMContentLoaded', startObserver, { once: true })

  return {
    handleCommand(command: PasswordPageCommand): void {
      if (command.kind === 'set-enabled') {
        enabled = command.enabled
        if (!enabled) {
          trackedPasswords.clear()
          twoStepUsername = null
          lastFocusedInput = null
          if (typedTimer !== null) {
            clearTimeout(typedTimer)
            typedTimer = null
          }
          if (mutationTimer !== null) {
            clearTimeout(mutationTimer)
            mutationTimer = null
          }
        }
        return
      }
      if (command.kind === 'fill') {
        applyFill(command)
      }
    },
    dispose(): void {
      enabled = false
      doc.removeEventListener('input', onInputOrChange, true)
      doc.removeEventListener('change', onInputOrChange, true)
      doc.removeEventListener('focusin', onFocusIn, true)
      doc.removeEventListener('focusout', onFocusOut, true)
      doc.removeEventListener('submit', onSubmit, true)
      observer?.disconnect()
      observer = null
      if (typedTimer !== null) clearTimeout(typedTimer)
      if (mutationTimer !== null) clearTimeout(mutationTimer)
      if (suppressTimer !== null) clearTimeout(suppressTimer)
      trackedPasswords.clear()
      twoStepUsername = null
    },
  }
}
