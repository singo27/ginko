/**
 * 全局收件箱（确认卡 / 借用申请 / 需人工处理）的共享状态（模块级单例 + `ensureLoaded()`）。
 *
 * 设置页分栏与收件箱弹层读同一份数据，避免「各拉一份、互相不同步」；处理动作后统一刷新。
 */
import { computed, ref } from 'vue'
import type { ConfirmationSummary, DecisionView } from '@ginko/desktop-contracts'
import { useShellStore } from '../store'
import { registerShellComposableReset } from './reset'

type InboxCard = ConfirmationSummary
type LendRequest = {
  tabId: string
  sessionId: string
  title: string
  url: string
  clientId: string
  clientDisplayName: string
  reason?: string
  requestedAt: number
  writeGateStatus?: 'active' | 'entity_bound_no_endpoints' | 'unprotected'
}
type NeedsHumanItem = {
  tabId: string
  sessionId: string
  title: string
  url: string
  reason: string
  clientId: string | null
  clientName: string | null
  flaggedAt: number
}

const inboxCards = ref<InboxCard[]>([])
const lendRequests = ref<LendRequest[]>([])
const needsHumanItems = ref<NeedsHumanItem[]>([])
const pendingDecisions = ref<DecisionView[]>([])
let loaded = false

registerShellComposableReset(() => {
  inboxCards.value = []
  lendRequests.value = []
  needsHumanItems.value = []
  pendingDecisions.value = []
  loaded = false
})

export function needsHumanLabel(reason: string): string {
  if (reason === 'login') return '需要登录'
  if (reason === 'challenge') return '需要验证'
  if (reason === 'window_open') return '弹窗已拦截'
  if (reason === 'file_chooser') return '需要选择文件'
  return '需要接管'
}

export function useInbox() {
  const store = useShellStore()
  const ui = computed(() => store.ui)
  const inboxCount = computed(() => store.snapshot?.window.inboxCount ?? store.overlayInboxCount)

  async function loadInbox(): Promise<void> {
    const [confirmations, lends, needs, decisions] = await Promise.all([
      store.invoke('confirmation_list', {}),
      store.invoke('lend_listRequests', {}),
      store.invoke('needsHuman_list', {}),
      store.invoke('decision_listPending', {}),
    ])
    inboxCards.value = confirmations?.confirmations ?? []
    lendRequests.value = lends?.requests ?? []
    needsHumanItems.value = needs?.items ?? []
    pendingDecisions.value = decisions?.decisions ?? []
  }

  /** 首次读取（模块级单例的懒加载入口；弹层打开时仍会新鲜度刷新）。 */
  async function ensureLoaded(): Promise<void> {
    if (loaded) return
    await loadInbox()
    loaded = true
  }

  async function openInbox(): Promise<void> {
    if (store.ui.surfaces.some((surface) => surface.content.key === 'settings')) {
      await store.closeSettings()
    }
    await store.openPanel('inbox')
    await loadInbox()
  }

  async function toggleInbox(): Promise<void> {
    if (store.ui.surfaces.some((surface) => surface.content.key === 'inbox')) {
      await store.closePanel('inbox')
      return
    }
    await openInbox()
  }

  async function closeInbox(): Promise<void> {
    await store.closePanel('inbox')
  }

  async function approveLendRequest(tabId: string): Promise<void> {
    await store.invoke('tab_approveLend', { tabId })
    await loadInbox()
  }

  async function rejectLendRequest(tabId: string): Promise<void> {
    await store.invoke('tab_rejectLend', { tabId })
    await loadInbox()
  }

  async function approveActiveLend(): Promise<void> {
    const activeTab = store.activeTab
    if (activeTab === null) return
    await store.invoke('tab_approveLend', { tabId: activeTab.tabId })
  }

  async function rejectActiveLend(): Promise<void> {
    const activeTab = store.activeTab
    if (activeTab === null) return
    await store.invoke('tab_rejectLend', { tabId: activeTab.tabId })
  }

  async function reclaimActiveLend(): Promise<void> {
    const activeTab = store.activeTab
    if (activeTab === null) return
    await store.invoke('tab_reclaim', { tabId: activeTab.tabId })
  }

  async function handleNeedsHumanItem(tabId: string): Promise<void> {
    await store.invoke('needsHuman_handle', { tabId })
    await store.closePanel('inbox')
    await store.selectSessionView()
    await loadInbox()
  }

  async function approveConfirmation(
    card: { confirmationId: string },
    mode: 'once' | 'day' | 'forever',
  ): Promise<void> {
    await store.invoke('confirmation_approve', { confirmationId: card.confirmationId, mode })
    await loadInbox()
  }

  async function rejectConfirmation(card: { confirmationId: string }): Promise<void> {
    await store.invoke('confirmation_reject', { confirmationId: card.confirmationId })
    await loadInbox()
  }

  async function resolveInboxDecision(decisionId: string, actionId: string): Promise<void> {
    await store.invoke('ui_resolveDecision', { decisionId, actionId })
    await loadInbox()
  }

  return {
    ui,
    inboxCount,
    inboxCards,
    lendRequests,
    needsHumanItems,
    pendingDecisions,
    loadInbox,
    ensureLoaded,
    openInbox,
    toggleInbox,
    closeInbox,
    approveLendRequest,
    rejectLendRequest,
    approveActiveLend,
    rejectActiveLend,
    reclaimActiveLend,
    handleNeedsHumanItem,
    approveConfirmation,
    rejectConfirmation,
    resolveInboxDecision,
  }
}
