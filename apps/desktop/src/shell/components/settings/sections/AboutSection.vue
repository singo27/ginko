<!-- 分栏：关于（软件信息、版本与运行环境、留白的检查更新入口）。 -->
<template>
  <!-- 1. 软件信息与检查更新 -->
  <section class="shell-settings-card" data-testid="about-overview-card">
    <div class="flex flex-wrap items-center justify-between gap-4 p-5">
      <div class="flex min-w-0 items-center gap-4">
        <div
          class="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-border-subtle bg-well text-text-primary"
        >
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">
            <defs>
              <path
                id="ginko-about-leaf"
                d="M 0,-72 C -26,-98 -66,-132 -94,-168 C -105,-182 -100,-202 -82,-216 C -62,-231 -34,-236 -19,-225 C -11,-219 -7,-206 -4,-196 C 0,-209 8,-234 28,-242 C 56,-252 88,-238 101,-216 C 111,-200 105,-181 92,-164 C 64,-128 26,-96 0,-72 Z"
              />
              <path
                id="ginko-about-stem"
                d="M 0,0 C -2,-26 -1,-50 0,-75"
                fill="none"
                stroke="currentColor"
                stroke-width="8"
                stroke-linecap="round"
              />
            </defs>
            <g transform="translate(11.8 21.2) scale(0.072)">
              <g transform="rotate(-35) scale(0.92)">
                <use href="#ginko-about-stem" stroke-opacity="0.32" />
                <use href="#ginko-about-leaf" fill="currentColor" fill-opacity="0.26" />
              </g>
              <g transform="rotate(-12) scale(1.00)">
                <use href="#ginko-about-stem" stroke-opacity="0.52" />
                <use href="#ginko-about-leaf" fill="currentColor" fill-opacity="0.46" />
              </g>
              <g transform="rotate(12) scale(0.99)">
                <use href="#ginko-about-stem" stroke-opacity="0.74" />
                <use href="#ginko-about-leaf" fill="currentColor" fill-opacity="0.70" />
              </g>
              <g transform="rotate(35) scale(0.91)">
                <use href="#ginko-about-stem" stroke-opacity="0.95" />
                <use href="#ginko-about-leaf" fill="currentColor" fill-opacity="0.95" />
              </g>
            </g>
          </svg>
        </div>

        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-lg font-semibold text-text-primary">{{ appName }}</span>
            <span
              data-testid="about-version"
              class="rounded-full border border-border-subtle bg-well px-2.5 py-0.5 font-mono text-xs font-medium text-text-secondary tabular-nums"
            >
              v{{ appVersion }}
            </span>
          </div>
          <p class="mt-1 text-xs text-text-secondary">多身份桌面浏览器</p>
        </div>
      </div>

      <button type="button" class="shell-btn !h-[30px] shrink-0" data-testid="about-copy-info" @click="copyVersionInfo">
        {{ copied ? '已复制' : '复制版本信息' }}
      </button>
    </div>

    <div class="shell-settings-row flex-wrap" data-testid="about-update-row">
      <div class="min-w-[180px] flex-1">
        <div class="text-sm font-medium text-text-primary">软件更新</div>
        <p
          class="mt-0.5 text-xs text-text-secondary"
          role="status"
          aria-live="polite"
          data-testid="about-update-status"
        >
          {{ updateStatusText }}
        </p>
      </div>

      <button
        type="button"
        class="shell-btn !h-[30px] shrink-0"
        data-testid="about-check-update"
        :disabled="checkingUpdate"
        @click="checkForUpdates"
      >
        检查更新
      </button>
    </div>
  </section>

  <!-- 2. 版本与运行环境 -->
  <section class="shell-settings-card" data-testid="about-details-card">
    <div class="shell-settings-card-header">
      <h2 class="text-sm font-semibold text-text-primary">版本与运行环境</h2>
    </div>

    <div v-for="row in runtimeRows" :key="row.label" class="shell-settings-row">
      <span class="text-sm font-medium text-text-primary">{{ row.label }}</span>
      <span class="font-mono text-xs text-text-secondary tabular-nums">{{ row.value }}</span>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { APP_DISPLAY_NAME } from '@ginko/desktop-contracts'
import { platformSystemLabel } from '../../../labels'
import { useShellStore } from '../../../store'

const store = useShellStore()
const appName = computed(() => store.snapshot?.app.name ?? APP_DISPLAY_NAME)
const appVersion = computed(() => store.snapshot?.app.version ?? '0.0.0')
const platform = computed(() => store.platform)
const runtime = computed(() => store.snapshot?.app.runtime)

const copied = ref(false)
const checkingUpdate = ref(false)
const updateStatus = ref<'idle' | 'unconfigured'>('idle')
let copyTimer: ReturnType<typeof setTimeout> | null = null

const updateStatusText = computed(() =>
  updateStatus.value === 'unconfigured' ? '检查更新方式暂未配置' : `当前版本 v${appVersion.value}`,
)

const runtimeRows = computed(() => {
  const info = runtime.value
  const osValue =
    info?.arch !== undefined && info.arch !== ''
      ? `${platformSystemLabel(platform.value)} (${info.arch})`
      : platformSystemLabel(platform.value)
  const rows: Array<{ label: string; value: string }> = [
    { label: '应用版本', value: `v${appVersion.value}` },
    { label: '开源许可', value: 'MPL-2.0' },
    { label: '操作系统', value: osValue },
  ]
  if (info?.electron !== undefined && info.electron !== '') {
    rows.push({ label: 'Electron', value: info.electron })
  }
  if (info?.chromium !== undefined && info.chromium !== '') {
    rows.push({ label: 'Chromium', value: info.chromium })
  }
  if (info?.node !== undefined && info.node !== '') {
    rows.push({ label: 'Node.js', value: info.node })
  }
  return rows
})

async function runUpdateCheck(): Promise<{ state: 'unconfigured' }> {
  // 暂未接入自动更新源，点击后显式告知用户。
  return { state: 'unconfigured' }
}

async function checkForUpdates(): Promise<void> {
  if (checkingUpdate.value) return
  checkingUpdate.value = true
  try {
    const result = await runUpdateCheck()
    if (result.state === 'unconfigured') {
      updateStatus.value = 'unconfigured'
    }
  } finally {
    checkingUpdate.value = false
  }
}

async function copyVersionInfo(): Promise<void> {
  const lines = [
    `${appName.value} v${appVersion.value}`,
    ...runtimeRows.value.filter((row) => row.label !== '应用版本').map((row) => `${row.label}: ${row.value}`),
  ]
  try {
    const clipboard = globalThis.navigator?.clipboard
    if (clipboard === undefined) {
      store.pushNotice('error', '复制版本信息失败')
      return
    }
    await clipboard.writeText(lines.join('\n'))
    copied.value = true
    if (copyTimer !== null) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copied.value = false
      copyTimer = null
    }, 2000)
  } catch {
    store.pushNotice('error', '复制版本信息失败')
  }
}

onBeforeUnmount(() => {
  if (copyTimer !== null) {
    clearTimeout(copyTimer)
    copyTimer = null
  }
})
</script>
