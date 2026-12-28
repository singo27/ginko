/**
 * 身份会话（左中列表 / 快速切换 / 新建编辑 / 删除确认 / 切窗）的共享状态与动作。
 *
 * 业务状态只来自快照（Pinia）；这里的 `editor` 草稿是纯表单瞬态，打开弹层时重置。
 */
import { computed, reactive, ref } from 'vue'
import type { ProxyProfileSummary, SessionSummary } from '@ginko/desktop-contracts'
import { COLOR_TOKENS, canMoveSessionInGroup, computeSessionDropPlan } from '../identity'
import { identityEditorOf } from '../surfaces'
import { useShellStore } from '../store'
import { registerShellComposableReset } from './reset'

export type IdentityProxyMode = 'system' | 'direct' | 'inherit' | 'profile' | 'fixed_servers'

/** 新建 / 编辑身份表单草稿（打开弹层时整体重置）。 */
const editor = reactive({
  name: '',
  color: 'crimson',
  accountHint: '',
  proxyMode: 'inherit' as IdentityProxyMode,
  proxyProfileId: '',
  proxyRules: '',
  proxyBypass: '',
  userAgent: '',
  showAdvanced: false,
})
const colorTokens = COLOR_TOKENS
const editorProfiles = ref<ProxyProfileSummary[]>([])

registerShellComposableReset(() => {
  resetCreateEditor(0)
  editorProfiles.value = []
})

function applySessionToEditor(session: SessionSummary): void {
  editor.name = session.name
  editor.color = session.color
  editor.accountHint = session.accountHint ?? ''
  const mode = session.proxy?.mode ?? 'system'
  editor.proxyMode = mode
  editor.proxyProfileId = session.proxy?.mode === 'profile' ? session.proxy.profileId : ''
  editor.proxyRules = session.proxy?.mode === 'fixed_servers' ? session.proxy.rules : ''
  editor.proxyBypass = session.proxy?.mode === 'fixed_servers' ? (session.proxy.bypassList ?? '') : ''
  editor.userAgent = session.userAgent ?? ''
  editor.showAdvanced = mode === 'fixed_servers' || (session.userAgent ?? '').trim() !== ''
}

function resetCreateEditor(sessionCount: number): void {
  editor.name = ''
  editor.color = colorTokens[sessionCount % colorTokens.length] ?? 'crimson'
  editor.accountHint = ''
  editor.proxyMode = 'inherit'
  editor.proxyProfileId = ''
  editor.proxyRules = ''
  editor.proxyBypass = ''
  editor.userAgent = ''
  editor.showAdvanced = false
}

export function useIdentities() {
  const store = useShellStore()
  const ui = computed(() => store.ui)
  const sessions = computed(() => store.sessions)
  const activeSession = computed(() => store.activeSession)

  function sessionNameOf(sessionId: string): string {
    return sessions.value.find((session) => session.id === sessionId)?.name ?? '另一身份'
  }

  async function loadEditorProfiles(): Promise<void> {
    const result = await store.invoke('proxy_profile_list', {})
    editorProfiles.value = result?.profiles ?? []
  }

  async function selectSession(sessionId: string): Promise<void> {
    await store.closeIdentitySwitcher()
    await store.selectSessionView()
    if (activeSession.value?.id !== sessionId) {
      await store.invoke('session_switch', { sessionId })
    }
  }

  async function openSessionEditor(session: SessionSummary): Promise<void> {
    applySessionToEditor(session)
    await loadEditorProfiles()
    await store.openIdentityEditor('edit', session.id)
  }

  async function openIdentityEditor(mode: 'create' | 'edit'): Promise<void> {
    await store.closeIdentitySwitcher()
    if (mode === 'edit') {
      const session = activeSession.value
      if (session === null) return
      await openSessionEditor(session)
      return
    }
    resetCreateEditor(sessions.value.length)
    await loadEditorProfiles()
    await store.openIdentityEditor('create')
  }

  function closeIdentityEditor(): void {
    void store.closeIdentityEditor()
  }

  async function openIdentityExposure(sessionId: string): Promise<void> {
    await store.openIdentityExposure(sessionId)
  }

  function closeIdentityExposure(): void {
    void store.closeIdentityExposure()
  }

  function buildProxyInput():
    | { mode: 'system' }
    | { mode: 'direct' }
    | { mode: 'inherit' }
    | { mode: 'profile'; profileId: string }
    | { mode: 'fixed_servers'; rules: string; bypassList?: string } {
    if (editor.proxyMode === 'fixed_servers') {
      const rules = editor.proxyRules.trim()
      return {
        mode: 'fixed_servers',
        rules,
        ...(editor.proxyBypass.trim() !== '' ? { bypassList: editor.proxyBypass.trim() } : {}),
      }
    }
    if (editor.proxyMode === 'profile') {
      return { mode: 'profile', profileId: editor.proxyProfileId }
    }
    return { mode: editor.proxyMode }
  }

  async function submitIdentityEditor(): Promise<void> {
    const editorState = identityEditorOf(ui.value.surfaces)
    const mode = editorState?.mode
    if (mode === 'create') {
      const userAgent = editor.userAgent.trim()
      const result = await store.invoke('session_create', {
        name: editor.name.trim(),
        color: editor.color,
        proxy: buildProxyInput(),
        ...(userAgent !== '' ? { userAgent } : {}),
        ...(editor.accountHint.trim() !== '' ? { accountHint: editor.accountHint.trim() } : {}),
      })
      if (result !== null) {
        await store.closeIdentityEditor()
        await store.selectSessionView()
      }
      return
    }
    const sessionId = editorState?.sessionId
    if (sessionId === undefined) return
    const result = await store.invoke('session_update', {
      sessionId,
      patch: {
        name: editor.name.trim(),
        color: editor.color,
        accountHint: editor.accountHint.trim(),
        proxy: buildProxyInput(),
        userAgent: editor.userAgent.trim(),
      },
    })
    if (result !== null) await store.closeIdentityEditor()
  }

  function closeIdentitySwitcher(): void {
    void store.closeIdentitySwitcher()
  }

  async function openIdentitySwitcher(): Promise<void> {
    await store.openIdentitySwitcher()
  }

  async function openSessionInNewWindow(sessionId: string): Promise<void> {
    await store.closeIdentitySwitcher()
    await store.invoke('app_newWindow', { sessionId })
  }

  /** 删除身份：main 先生成安全决定浮层，人确认后才真正删除。 */
  async function requestDeleteIdentity(): Promise<void> {
    const session = activeSession.value
    if (session === null) return
    await store.closeIdentitySwitcher()
    await store.invoke('session_delete', { sessionId: session.id })
  }

  async function togglePinSession(sessionId: string): Promise<void> {
    await store.invoke('session_togglePin', { sessionId })
  }

  async function reorderSession(sessionId: string, toIndex: number): Promise<void> {
    await store.invoke('session_reorder', { sessionId, toIndex })
  }

  /** 执行拖拽放置：支持同组调序以及跨分隔线自动切换固定态并落位。 */
  async function dropSessionOn(
    dragSessionId: string,
    targetSessionId: string,
    edge: 'before' | 'after',
  ): Promise<void> {
    const plan = computeSessionDropPlan(sessions.value, dragSessionId, targetSessionId, edge)
    if (plan === null) return
    if (plan.togglePin) {
      const toggled = await store.invoke('session_togglePin', { sessionId: dragSessionId })
      if (toggled === null) return
    }
    if (plan.toIndex !== null) {
      await store.invoke('session_reorder', { sessionId: dragSessionId, toIndex: plan.toIndex })
    }
  }

  function canMoveSession(sessionId: string, delta: -1 | 1): boolean {
    return canMoveSessionInGroup(sessions.value, sessionId, delta)
  }

  async function moveSession(sessionId: string, delta: -1 | 1): Promise<void> {
    if (!canMoveSession(sessionId, delta)) return
    const index = sessions.value.findIndex((session) => session.id === sessionId)
    if (index < 0) return
    await reorderSession(sessionId, index + delta)
  }

  function openSessionMenu(sessionId: string): void {
    void store.shellUi('session_showMenu', { sessionId })
  }

  return {
    ui,
    sessions,
    activeSession,
    editor,
    editorProfiles,
    colorTokens,
    applySessionToEditor,
    resetCreateEditor,
    loadEditorProfiles,
    sessionNameOf,
    selectSession,
    openSessionEditor,
    openIdentityEditor,
    closeIdentityEditor,
    openIdentityExposure,
    closeIdentityExposure,
    submitIdentityEditor,
    closeIdentitySwitcher,
    openIdentitySwitcher,
    openSessionInNewWindow,
    requestDeleteIdentity,
    togglePinSession,
    reorderSession,
    dropSessionOn,
    canMoveSession,
    moveSession,
    openSessionMenu,
  }
}
