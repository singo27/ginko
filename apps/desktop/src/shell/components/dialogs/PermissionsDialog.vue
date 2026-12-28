<!-- 站点设备权限锚定气泡：当前页 origin 的永久授权，可逐项撤销（地址栏权限入口）。 -->
<template>
  <PopoverSurface
    :surface-id="surface.surfaceId"
    :anchor="anchor"
    :width="360"
    :preferred-max-height="360"
    @close="close"
  >
    <div data-testid="permissions-popover" class="flex min-h-0 flex-1 flex-col">
      <div class="mb-2 flex items-center justify-between">
        <span class="text-xs font-semibold">站点权限</span>
        <button class="shell-nav-btn" title="关闭（Esc）" @click="close">×</button>
      </div>
      <p class="mb-2 break-all text-2xs text-text-secondary">
        {{ origin || '当前页面不是 http(s) 站点' }}
      </p>
      <div class="min-h-0 flex-1 overflow-y-auto">
        <div
          v-for="permission in currentPermissions"
          :key="permission"
          class="flex items-center gap-2 border-t border-border-subtle py-2 text-xs"
        >
          <span class="min-w-0 flex-1 truncate">{{ devicePermissionLabel(permission) }}</span>
          <button class="shrink-0 text-2xs text-danger hover:underline" @click="revokeGuarded(origin, permission)">
            撤销
          </button>
        </div>
        <p v-if="currentPermissions.length === 0" class="py-4 text-center text-xs text-text-muted">暂无已允许的权限</p>
      </div>
      <div class="mt-2 border-t border-border-subtle pt-2 text-right text-2xs">
        <button class="text-accent hover:underline" @click="openSettings">管理全部 →</button>
      </div>
    </div>
  </PopoverSurface>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { devicePermissionLabel, type OverlayAnchorRect, type SurfaceSpec } from '@ginko/desktop-contracts'
import { usePermissions } from '../../composables/usePermissions'
import { useShellStore } from '../../store'
import PopoverSurface from '../overlay/PopoverSurface.vue'

const props = defineProps<{ surface: SurfaceSpec }>()
const anchor = computed<OverlayAnchorRect>(() =>
  props.surface.geometry.kind === 'anchored' ? props.surface.geometry.anchor : { x: 0, y: 0, width: 0, height: 0 },
)

const store = useShellStore()
const { grants, load, revoke } = usePermissions()

onMounted(() => {
  void load()
})

const origin = computed(() => {
  const url = store.activeTab?.url ?? ''
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : ''
  } catch {
    return ''
  }
})

const currentPermissions = computed(
  () => grants.value.find((grant) => grant.origin === origin.value)?.permissions ?? [],
)

const revoking = ref(false)

async function revokeGuarded(
  origin: string,
  permission?: import('@ginko/desktop-contracts').DevicePermissionKind,
): Promise<void> {
  if (revoking.value) return
  revoking.value = true
  try {
    await revoke(origin, permission)
  } finally {
    revoking.value = false
  }
}

async function close(): Promise<void> {
  await store.closeSurfaceByKey('popover:permissions')
}

async function openSettings(): Promise<void> {
  await store.closeSurfaceByKey('popover:permissions')
  await store.selectSettingsView('identities')
}
</script>
