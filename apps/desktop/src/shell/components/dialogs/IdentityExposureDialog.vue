<!-- 身份暴露面只读浮层（0014 F / 0063 第四项：真 Layer 4 overlayView 模态，零 Teleport；探测默认关，二次确认才外发）。 -->
<template>
  <div class="shell-overlay" data-testid="identity-exposure-panel" @mousedown.self="close">
    <div class="shell-modal flex w-[520px] flex-col">
      <div class="shell-modal-title">
        <span class="truncate">{{ sessionName !== '' ? `暴露面 · ${sessionName}` : '暴露面' }}</span>
        <button type="button" class="shell-nav-btn" @click="close">×</button>
      </div>
      <div class="max-h-[70vh] overflow-y-auto pr-1">
        <p v-if="report === null && loading" class="mb-3 text-xs text-text-muted">正在读取该身份的暴露面…</p>
        <p v-else-if="report === null" class="mb-3 text-xs text-danger">无法读取该身份的暴露面。</p>
        <template v-else>
          <p v-if="report.proxyBlocked" class="mb-3 text-xs font-medium text-danger">
            代理阻断：当前出口不可用，配置未改回直连。
          </p>
          <p v-if="report.unavailable.length > 0" class="mb-3 text-xs text-text-muted">
            未能读取：{{ report.unavailable.join('、') }}
          </p>
          <dl class="mb-3 grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
            <dt class="text-text-muted">代理来源</dt>
            <dd class="min-w-0 text-text-primary">
              {{ proxySourceLabel(report.proxySource) }}
              <template v-if="report.proxyLabel"> · {{ report.proxyLabel }}</template>
              <template v-if="report.proxyMode"> · {{ proxyModeLabel(report.proxyMode) }}</template>
              <div v-if="report.proxyRules" class="mt-0.5 truncate font-mono text-2xs text-text-muted">
                {{ report.proxyRules }}
              </div>
            </dd>
            <dt class="text-text-muted">UA</dt>
            <dd class="min-w-0 break-all text-text-primary">
              {{ report.userAgent.value ?? '（未能读取）' }}
              <span class="ml-1 text-2xs text-text-muted">{{ exposureFromLabel(report.userAgent.from) }}</span>
            </dd>
            <dt class="text-text-muted">UA-CH</dt>
            <dd class="min-w-0 text-text-primary">
              <template v-if="report.userAgentData">
                {{ report.userAgentData.platform }} · {{ report.userAgentData.mobile ? 'mobile' : 'desktop' }}
                <div class="mt-0.5 text-2xs text-text-muted">
                  {{ report.userAgentData.brands.map((item) => `${item.brand} ${item.version}`).join(' / ') }}
                </div>
              </template>
              <span v-else class="text-text-muted">{{ report.userAgentDataNote ?? '页面未暴露' }}</span>
            </dd>
            <dt class="text-text-muted">时区</dt>
            <dd class="text-text-primary">
              {{ report.timeZone.value }}
              <span class="ml-1 text-2xs text-text-muted">{{ exposureFromLabel(report.timeZone.from) }}</span>
            </dd>
            <dt class="text-text-muted">语言</dt>
            <dd class="text-text-primary">
              {{ report.language.value }}
              <span class="text-text-muted">（{{ report.languages.value.join(', ') }}）</span>
              <span class="ml-1 text-2xs text-text-muted">{{ exposureFromLabel(report.language.from) }}</span>
            </dd>
            <dt class="text-text-muted">WebRTC</dt>
            <dd class="text-text-primary">{{ webRtcPolicyLabel(report.webRtcPolicy) }}</dd>
          </dl>
          <div class="mb-3">
            <div class="shell-field-label">跨身份共享项</div>
            <ul class="space-y-1 text-2xs text-text-secondary">
              <li v-for="surfaceItem in report.sharedSurfaces" :key="surfaceItem.id">
                <span class="font-medium text-text-primary">{{ sharedSurfaceLabel(surfaceItem.id) }}</span>
                · {{ surfaceItem.note }}
              </li>
            </ul>
          </div>
          <div class="border-t border-border-subtle pt-3">
            <div class="shell-field-label">出口探测</div>
            <p v-if="probeArmed" class="mb-2 text-2xs text-warning">将经该身份网络外发一次请求，再点一次确认。</p>
            <button
              type="button"
              class="shell-btn !h-[26px] !px-2.5 text-2xs"
              data-testid="identity-exposure-probe"
              title="经该身份网络外发一次请求以检测出口 IP"
              :disabled="probing || report.proxyBlocked"
              @click="probeExit"
            >
              {{ probing ? '正在探测…' : probeArmed ? '确认探测出口 IP' : '探测出口 IP' }}
            </button>
            <p v-if="report.exit?.probed === true" class="mt-2 font-mono text-2xs text-text-primary">
              <template v-if="report.exit.ip">ip={{ report.exit.ip }}</template>
              <template v-if="report.exit.colo"> · colo={{ report.exit.colo }}</template>
              <template v-if="report.exit.loc"> · loc={{ report.exit.loc }}</template>
              <template v-if="!report.exit.ip && !report.exit.colo && !report.exit.loc">已探测（无摘要字段）</template>
            </p>
            <p v-else-if="report.exit?.probed === false" class="mt-2 text-2xs text-danger">
              探测失败：{{ report.exit.error }}
            </p>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { SessionExposureReport, SurfaceSpec } from '@ginko/desktop-contracts'
import {
  exposureFromLabel,
  proxyModeLabel,
  proxySourceLabel,
  sharedSurfaceLabel,
  webRtcPolicyLabel,
} from '../../labels'
import { useShellStore } from '../../store'
import { identityExposureSessionIdOf } from '../../surfaces'

const props = defineProps<{ surface: SurfaceSpec }>()
const store = useShellStore()
const sessionId = computed(() => identityExposureSessionIdOf([props.surface]))
const sessionName = computed(() => {
  const id = sessionId.value
  if (id === null) return ''
  return store.sessions.find((session) => session.id === id)?.name ?? ''
})
const report = ref<SessionExposureReport | null>(null)
const loading = ref(false)
const probing = ref(false)
const probeArmed = ref(false)
let probeArmTimer: ReturnType<typeof setTimeout> | null = null
let requestGen = 0

function close(): void {
  void store.closeSurface(props.surface.surfaceId)
}

async function load(probe = false): Promise<void> {
  const id = sessionId.value
  if (id === null) {
    report.value = null
    loading.value = false
    probing.value = false
    return
  }
  const gen = ++requestGen
  if (probe) probing.value = true
  else loading.value = true
  try {
    const result = await store.invoke('session_inspectExposure', {
      sessionId: id,
      ...(probe ? { probeExit: true } : {}),
    })
    if (gen === requestGen && result !== null) {
      report.value = result
    }
  } finally {
    if (gen === requestGen) {
      loading.value = false
      probing.value = false
    }
  }
}

function clearProbeArm(): void {
  probeArmed.value = false
  if (probeArmTimer !== null) {
    clearTimeout(probeArmTimer)
    probeArmTimer = null
  }
}

async function probeExit(): Promise<void> {
  if (!probeArmed.value) {
    probeArmed.value = true
    if (probeArmTimer !== null) clearTimeout(probeArmTimer)
    probeArmTimer = setTimeout(() => {
      probeArmed.value = false
      probeArmTimer = null
    }, 4000)
    return
  }
  clearProbeArm()
  await load(true)
}

watch(
  sessionId,
  () => {
    clearProbeArm()
    report.value = null
    void load(false)
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  requestGen += 1
  clearProbeArm()
})
</script>
