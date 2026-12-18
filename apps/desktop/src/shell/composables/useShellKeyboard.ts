/**
 * 壳层键盘入口：每个渲染器只挂一处 `window` keydown。
 * 统一 `event.isComposing` IME 守卫、非输入态 600ms 内连按两次 `Esc` 紧急收回借出页，
 * 并由调用方按 `focusOwner` 决定其余按键消费（tab-model.md §3.3 / browser-shell.md §2.4）。
 */
import { onBeforeUnmount, onMounted } from 'vue'
import { isImeComposing } from '../ime'
import { useShellStore } from '../store'

export const DOUBLE_ESC_RECLAIM_WINDOW_MS = 600

export type KeyboardTargetLike = {
  tagName?: string
  isContentEditable?: boolean
} | null

/** 判断事件目标是否处于可编辑输入态（输入框/文本域/下拉框/contenteditable 不截走 Esc）。 */
export function isEditableEventTarget(target: KeyboardTargetLike): boolean {
  if (target === null || target === undefined) return false
  if (target.isContentEditable === true) return true
  const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : ''
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

export type DoubleEscReclaimEvent = {
  key: string
  isComposing?: boolean
  keyCode?: number
  repeat?: boolean
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  target?: EventTarget | KeyboardTargetLike
  preventDefault?: () => void
}

export type DoubleEscReclaimContext = {
  /** 当前激活借出标签 id；未处于借出态（或有浮层打开）时返回 null。 */
  activeLentTabId: () => string | null
  onReclaim: (tabId: string) => void
  now?: () => number
  windowMs?: number
}

/** 600ms 内非输入态连按两次 `Escape` 触发 `tab.reclaim`；任意其他键重置窗口。 */
export function createDoubleEscReclaimTracker(
  context: DoubleEscReclaimContext,
): (event: DoubleEscReclaimEvent) => boolean {
  const now = context.now ?? (() => Date.now())
  const windowMs = context.windowMs ?? DOUBLE_ESC_RECLAIM_WINDOW_MS
  let lastEscAt = 0
  let lastEscTabId: string | null = null

  return (event: DoubleEscReclaimEvent): boolean => {
    if (isImeComposing(event)) return false
    if (event.key !== 'Escape') {
      lastEscAt = 0
      lastEscTabId = null
      return false
    }
    if (
      event.repeat === true ||
      event.metaKey === true ||
      event.ctrlKey === true ||
      event.altKey === true ||
      event.shiftKey === true
    ) {
      return false
    }
    if (isEditableEventTarget((event.target ?? null) as KeyboardTargetLike)) {
      lastEscAt = 0
      lastEscTabId = null
      return false
    }
    const tabId = context.activeLentTabId()
    if (tabId === null) {
      lastEscAt = 0
      lastEscTabId = null
      return false
    }
    const ts = now()
    if (lastEscTabId === tabId && lastEscAt > 0 && ts - lastEscAt <= windowMs) {
      lastEscAt = 0
      lastEscTabId = null
      event.preventDefault?.()
      context.onReclaim(tabId)
      return true
    }
    lastEscAt = ts
    lastEscTabId = tabId
    return false
  }
}

function isLentActiveStatus(status: string | undefined): boolean {
  return status === 'active' || status === 'suspended' || status === 'reclaiming'
}

export function useShellKeyboard(handler: (event: KeyboardEvent) => void): void {
  const store = useShellStore()
  const handleDoubleEsc = createDoubleEscReclaimTracker({
    activeLentTabId: () => {
      if (store.snapshot === null) return null
      if (store.ui.surfaces.length > 0) return null
      const tab = store.activeTab
      if (tab === null || !isLentActiveStatus(tab.lendStatus)) return null
      return tab.tabId
    },
    onReclaim: (tabId) => {
      void store.invoke('tab.reclaim', { tabId })
    },
  })

  function onKeyDown(event: KeyboardEvent): void {
    if (isImeComposing(event)) return
    if (handleDoubleEsc(event)) return
    handler(event)
  }

  onMounted(() => {
    window.addEventListener('keydown', onKeyDown)
  })
  onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeyDown)
  })
}
