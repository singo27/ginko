/**
 * 站点设备权限白名单（设置「身份与网络」）：读取当前身份的永久授权并可逐项撤销。
 *
 * 授权写入口仍是设备权限决定浮层（security.md S4）；这里只做可见性与撤销，
 * 因此撤销后站点再次请求会重新弹卡，而不是继续静默放行。
 */
import { computed, ref } from 'vue'
import type { DevicePermissionKind } from '@ginko/desktop-contracts'
import { useShellStore } from '../store'
import { registerShellComposableReset } from './reset'

export type PermissionGrant = { origin: string; permissions: DevicePermissionKind[] }

const grants = ref<PermissionGrant[]>([])
let loadedFor: string | null = null

registerShellComposableReset(() => {
  grants.value = []
  loadedFor = null
})

export function usePermissions() {
  const store = useShellStore()
  const activeSession = computed(() => store.activeSession)

  async function load(): Promise<void> {
    const sessionId = activeSession.value?.id
    if (sessionId === undefined) {
      grants.value = []
      loadedFor = null
      return
    }
    const result = await store.invoke('permission_list', { sessionId })
    grants.value = result?.grants ?? []
    loadedFor = sessionId
  }

  async function ensureLoaded(): Promise<void> {
    if (loadedFor === (activeSession.value?.id ?? null)) return
    await load()
  }

  async function revoke(origin: string, permission?: DevicePermissionKind): Promise<void> {
    const sessionId = activeSession.value?.id
    if (sessionId === undefined) return
    const result = await store.invoke('permission_revoke', {
      sessionId,
      origin,
      ...(permission !== undefined ? { permission } : {}),
    })
    if (result !== null) {
      store.pushNotice('info', permission === undefined ? `已撤销 ${origin} 的全部设备权限` : '已撤销该项权限')
      await load()
    }
  }

  return { activeSession, grants, load, ensureLoaded, revoke }
}
