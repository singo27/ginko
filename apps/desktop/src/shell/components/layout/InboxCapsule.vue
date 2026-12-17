<!--
  全视图 52px 顶带右侧复用的授权待确认图标按钮（原琥珀文字胶囊升级为 28×28 盾牌图标 + 琥珀数字角标 + 慢呼吸环）：
  - 浏览态地址栏支持用户常驻（alwaysShow），未常驻时在 inboxCount > 0 自动强制显现；
  - 平台工作台与设置页同坐标复用，零视口抖动。
-->
<template>
  <button
    v-if="visible"
    type="button"
    data-testid="inbox-button"
    :class="
      cn(
        'shell-nav-btn relative shrink-0',
        hasPending && 'shell-nav-btn-inbox-alert',
        hasSurfaceKey(ui.surfaces, 'inbox') && 'active',
      )
    "
    :title="
      hasPending
        ? `有 ${inboxCount} 项 Agent 操作待确认或需人工处理，点击开关收件箱`
        : '授权与待确认收件箱（当前暂无待办）'
    "
    :aria-label="hasPending ? `授权待确认，${inboxCount} 项` : '授权与待确认收件箱'"
    @click="toggleInbox"
    @contextmenu.prevent="emit('contextmenu', $event)"
  >
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.9"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3l7 3v5.5c0 4.5-3 8.2-7 9.5-4-1.3-7-5-7-9.5V6l7-3z" />
      <polyline points="9 12.2 11.2 14.4 15.4 10.2" />
    </svg>
    <span
      v-if="hasPending"
      data-testid="inbox-badge"
      class="shell-icon-badge shell-icon-badge-warning shell-icon-badge-breath"
    >
      {{ badgeText }}
    </span>
  </button>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { cn } from '../../cn'
import { useInbox } from '../../composables/useInbox'
import { hasSurfaceKey } from '../../surfaces'

const props = withDefaults(defineProps<{ alwaysShow?: boolean }>(), { alwaysShow: false })
const emit = defineEmits<{ contextmenu: [event: MouseEvent] }>()

const { ui, inboxCount, toggleInbox } = useInbox()
const hasPending = computed(() => inboxCount.value > 0)
const visible = computed(() => hasPending.value || props.alwaysShow)
const badgeText = computed(() => (inboxCount.value > 99 ? '99+' : String(inboxCount.value)))
</script>
