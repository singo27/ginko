/**
 * 设置页 Grant 权限管理共享状态（0025：四范围 × 二深度 + 有效期 + 即时撤销）。
 */
import { ref } from 'vue'
import type { AdminGrantView, GrantAdminDepth, GrantAdminScopeKind, GrantAdminTtl } from '@ginko/desktop-contracts'
import { useShellStore } from '../store'
import { registerShellComposableReset } from './reset'

const grants = ref<AdminGrantView[]>([])
let loaded = false

registerShellComposableReset(() => {
  grants.value = []
  loaded = false
})

export type GrantScopeBadge = {
  kindLabel: string
  detail: string
  /** 完整作用域文本（用于 hover tooltip，保留协议与全部站点）。 */
  fullDetail: string
  danger: boolean
}

function formatOriginDisplay(origin: string): string {
  return origin.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
}

export function describeGrantScope(
  grant: AdminGrantView,
  sessionNameById: ReadonlyMap<string, string>,
): GrantScopeBadge {
  if (grant.allSessions === true) {
    const excludedCount = grant.excludeSessions?.length ?? 0
    const detail = excludedCount > 0 ? `全部身份（排除 ${excludedCount} 个）` : '全部身份 · 全站'
    return {
      kindLabel: '全浏览器',
      detail,
      fullDetail: detail,
      danger: true,
    }
  }
  const sessionNames = grant.sessions.map((id) => sessionNameById.get(id) ?? id)
  const sessionLabel = sessionNames.length > 0 ? sessionNames.join('、') : '未绑定身份'
  if (grant.origins === 'all') {
    const detail = `${sessionLabel} · 全站`
    return {
      kindLabel: '单身份',
      detail,
      fullDetail: detail,
      danger: false,
    }
  }
  if (grant.origins.length > 0) {
    const hosts = grant.origins.map(formatOriginDisplay)
    return {
      kindLabel: grant.origins.length === 1 ? '单站点' : `多站点 (${grant.origins.length})`,
      detail: `${sessionLabel} · ${hosts.join('、')}`,
      fullDetail: `${sessionLabel} · ${grant.origins.join('、')}`,
      danger: false,
    }
  }
  if (grant.global === true) {
    return {
      kindLabel: '全局只读',
      detail: '全局共享书签',
      fullDetail: '全局共享书签',
      danger: false,
    }
  }
  return {
    kindLabel: '自定义',
    detail: sessionLabel,
    fullDetail: sessionLabel,
    danger: false,
  }
}

export function describeGrantDepth(grant: AdminGrantView): string {
  const hasOperate = grant.capabilities.some(
    (cap) => cap === 'page_act' || cap === 'tab_open' || cap === 'page_navigate',
  )
  if (hasOperate) return '操作'
  if (
    grant.capabilities.some(
      (cap) =>
        cap === 'page_snapshot' ||
        cap === 'tab_list' ||
        cap === 'data_query' ||
        cap.endsWith('_query') ||
        cap.endsWith('_catalog') ||
        cap.endsWith('_health'),
    )
  ) {
    return '只读'
  }
  return `单项（${grant.capabilities.slice(0, 2).join('、')}${grant.capabilities.length > 2 ? '…' : ''}）`
}

export function describeGrantExpiry(expiresAt: number | null): string {
  if (expiresAt === null) return '长期有效'
  const date = new Date(expiresAt)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hour = String(date.getHours()).padStart(2, '0')
  const minute = String(date.getMinutes()).padStart(2, '0')
  return `${month}-${day} ${hour}:${minute} 到期`
}

export function useGrants() {
  const store = useShellStore()

  async function loadGrants(clientId?: string): Promise<void> {
    const result = await store.invoke('grant_admin_list', clientId !== undefined ? { clientId } : {})
    if (result === null) return
    grants.value = result.grants
    loaded = true
  }

  async function ensureGrantsLoaded(): Promise<void> {
    if (loaded) return
    await loadGrants()
  }

  function grantsForClient(clientId: string): AdminGrantView[] {
    return grants.value.filter((item) => item.clientId === clientId)
  }

  async function createGrant(input: {
    clientId: string
    scopeKind: GrantAdminScopeKind
    depth: GrantAdminDepth
    sessionId?: string
    origin?: string
    allowSubdomains?: boolean
    excludeSessions?: string[]
    ttl: GrantAdminTtl
  }): Promise<AdminGrantView | null> {
    const result = await store.invoke('grant_admin_create', input)
    if (result === null) return null
    await loadGrants()
    store.pushNotice('info', '已添加权限')
    return result.grant
  }

  async function revokeGrant(grantId: string): Promise<boolean> {
    const result = await store.invoke('grant_admin_revoke', { grantId })
    if (result === null) return false
    await loadGrants()
    store.pushNotice('info', '已撤销权限')
    return true
  }

  return {
    grants,
    loadGrants,
    ensureGrantsLoaded,
    grantsForClient,
    createGrant,
    revokeGrant,
  }
}
