/**
 * 透明拦截层 preload（Layer 2）：把人的物理输入转成「收回控制权」信号。
 *
 * 安全语义（tab-model §3.2 / §3.3、decisions/0042）：
 * - 拦截层是独立透明 `WebContentsView`，物理输入只进这里，客户端 CDP 输入物理上不经过它；
 * - 人的**每一次** `pointerdown` / `keydown` 都上报 main（不再一次性锁死）；
 * - main 判定「窗口激活首击」时返回 hint，本 preload 在自身 DOM 内显示固定提示；
 * - 鼠标移动与滚轮被吞掉，允许人把鼠标移上去准备点击而不误触收回；
 * - 页面世界零暴露（preload 不 `exposeInMainWorld`）。
 */
import { ipcRenderer } from 'electron'

let hintElement: HTMLDivElement | null = null
let hintTimer: ReturnType<typeof setTimeout> | null = null

function clearGraceHint(): void {
  if (hintTimer !== null) {
    clearTimeout(hintTimer)
    hintTimer = null
  }
  if (hintElement !== null) {
    hintElement.remove()
    hintElement = null
  }
}

/** 固定文案提示：只含客户端名与固定短语，不注入任何页面派生文本。 */
function showGraceHint(clientName?: string): void {
  if (document.body === null) return
  if (hintElement === null) {
    const element = document.createElement('div')
    element.setAttribute('data-testid', 'shield-grace-hint')
    element.style.cssText = [
      'position:fixed',
      'top:14px',
      'left:50%',
      'transform:translateX(-50%)',
      'z-index:2147483647',
      'padding:8px 14px',
      'border-radius:999px',
      'background:rgba(17,21,32,.82)',
      'color:#f2f5fa',
      'font:12px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif',
      'box-shadow:0 6px 24px rgba(0,0,0,.28)',
      'pointer-events:none',
      'transition:opacity .18s ease',
      'opacity:0',
      'white-space:nowrap',
    ].join(';')
    document.body.appendChild(element)
    hintElement = element
  }
  hintElement.textContent = `当前由 ${clientName ?? '客户端'} 操作中，再点一次收回`
  hintElement.style.opacity = '1'
  if (hintTimer !== null) clearTimeout(hintTimer)
  hintTimer = setTimeout(() => {
    if (hintElement !== null) hintElement.style.opacity = '0'
  }, 1_500)
}

let ring: HTMLDivElement | null = null
let capsule: HTMLDivElement | null = null
let capsuleLabel: HTMLSpanElement | null = null
let pendingShieldState: { clientName?: unknown; action?: unknown; visible?: unknown } | undefined

/** 段二：受控页内框 ring + 顶部胶囊（全部固定文本，不注入页面派生内容）。 */
function ensureCapsule(): void {
  if (document.body === null || capsule !== null) return
  const ringElement = document.createElement('div')
  ringElement.setAttribute('data-testid', 'shield-ring')
  ringElement.style.cssText = [
    'position:fixed',
    'inset:0',
    'pointer-events:none',
    'z-index:2147483646',
    'box-shadow:inset 0 0 0 2px rgba(111,157,255,.72), inset 0 0 28px rgba(111,157,255,.22)',
  ].join(';')
  document.body.appendChild(ringElement)
  ring = ringElement

  const bar = document.createElement('div')
  bar.setAttribute('data-testid', 'shield-capsule')
  bar.style.cssText = [
    'position:fixed',
    'top:10px',
    'left:50%',
    'transform:translateX(-50%)',
    'z-index:2147483647',
    'display:flex',
    'align-items:center',
    'gap:8px',
    'padding:6px 10px 6px 12px',
    'border-radius:999px',
    'background:rgba(17,21,32,.88)',
    'color:#f2f5fa',
    'font:12px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif',
    'box-shadow:0 8px 28px rgba(0,0,0,.32)',
    'white-space:nowrap',
  ].join(';')
  const dot = document.createElement('span')
  dot.style.cssText = 'width:7px;height:7px;border-radius:50%;background:#6f9dff;display:inline-block'
  const label = document.createElement('span')
  label.setAttribute('data-testid', 'shield-capsule-label')
  label.textContent = 'Agent 正在操作此页 · 操作中'
  const button = document.createElement('button')
  button.setAttribute('data-testid', 'shield-capsule-reclaim')
  button.textContent = '立即收回'
  button.style.cssText =
    'border:1px solid rgba(111,157,255,.72);background:rgba(111,157,255,.18);color:#f2f5fa;border-radius:999px;padding:2px 8px;font:inherit;cursor:pointer'
  bar.append(dot, label, button)
  document.body.appendChild(bar)
  capsule = bar
  capsuleLabel = label
}

function applyShieldState(payload: { clientName?: unknown; action?: unknown; visible?: unknown } | undefined): void {
  if (document.body === null) {
    pendingShieldState = payload
    return
  }
  if (payload?.visible === false) {
    clearGraceHint()
    if (ring !== null) ring.style.display = 'none'
    if (capsule !== null) capsule.style.display = 'none'
    return
  }
  ensureCapsule()
  if (ring !== null) ring.style.display = 'block'
  if (capsule === null) return
  capsule.style.display = 'flex'
  const clientName =
    typeof payload?.clientName === 'string' && payload.clientName.trim() !== '' ? payload.clientName : 'Agent'
  const action = typeof payload?.action === 'string' && payload.action.trim() !== '' ? payload.action : '操作中'
  if (capsuleLabel !== null) capsuleLabel.textContent = `${clientName} 正在操作此页 · ${action}`
}

ipcRenderer.on(
  'ginko:shield-state',
  (_event, payload: { clientName?: unknown; action?: unknown; visible?: unknown } | undefined) => {
    applyShieldState(payload)
  },
)

document.addEventListener('DOMContentLoaded', () => {
  ensureCapsule()
  if (pendingShieldState !== undefined) {
    const cached = pendingShieldState
    pendingShieldState = undefined
    applyShieldState(cached)
  }
})

ipcRenderer.on('ginko:shield-hint', (_event, payload: { clientName?: unknown } | undefined) => {
  const name = typeof payload?.clientName === 'string' ? payload.clientName.trim() : ''
  showGraceHint(name === '' ? undefined : name)
})

const IGNORED_MODIFIER_KEYS = new Set([
  'Meta',
  'Control',
  'Alt',
  'Shift',
  'CapsLock',
  'AltGraph',
  'OS',
  'Dead',
  'Process',
])

function reportInput(kind: 'pointerdown' | 'keydown', immediate = false): void {
  // 每次输入都上报：main 对同一按下幂等，并在审计失败后仍允许再次收回。
  try {
    void ipcRenderer.invoke('ginko:shield-input', { kind, at: Date.now(), immediate }).catch(() => {
      // main 已退出：忽略
    })
  } catch {
    // main 已退出：忽略
  }
}

window.addEventListener(
  'pointerdown',
  (event) => {
    event.preventDefault()
    event.stopPropagation()
    const target = event.target instanceof Element ? event.target : null
    const immediate = target !== null && target.closest('[data-testid="shield-capsule-reclaim"]') !== null
    reportInput('pointerdown', immediate)
  },
  true,
)

window.addEventListener(
  'keydown',
  (event) => {
    if (event.isComposing || IGNORED_MODIFIER_KEYS.has(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    reportInput('keydown', false)
  },
  true,
)

window.addEventListener(
  'wheel',
  (event) => {
    event.preventDefault()
  },
  { capture: true, passive: false },
)

window.addEventListener(
  'pointermove',
  () => {
    // 吞掉移动，避免把悬停事件透传到下层页面语义；不触发收回
  },
  { capture: true, passive: true },
)

window.addEventListener(
  'contextmenu',
  (event) => {
    event.preventDefault()
  },
  true,
)

document.addEventListener('DOMContentLoaded', () => {
  document.body.style.background = 'transparent'
  document.body.style.margin = '0'
  document.body.style.height = '100vh'
  document.body.style.cursor = 'default'
  document.title = 'ginko-shield'
})
