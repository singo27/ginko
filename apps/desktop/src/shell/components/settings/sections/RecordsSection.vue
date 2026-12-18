<!-- 分栏：动作记录（只追加安全审计时间线：beforeSeq 分页 + callId 配对折叠 + 手风琴详情 + traceId 跳转）。 -->
<template>
  <section class="flex min-h-0 flex-1 flex-col bg-card" data-testid="timeline-panel">
    <div
      class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-card px-5 py-3"
    >
      <div class="flex items-center gap-2">
        <h2 class="text-sm font-semibold text-text-primary">动作记录</h2>
        <span class="rounded-full bg-well px-2 py-0.5 text-2xs tabular-nums text-text-muted">
          {{ displayCount }}{{ timelineHasMore ? '+' : '' }}
        </span>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="timeline-mode-toggle"
          class="shell-btn !h-[30px]"
          @click="rawMode = !rawMode"
        >
          {{ rawMode ? '合并调用' : '原始双阶段' }}
        </button>
        <select
          v-model="timelineFilterTier"
          aria-label="按能力档位筛选动作记录"
          class="shell-field !mb-0 !h-[30px] !w-36 !text-xs"
          @change="onFilterChange"
        >
          <option v-for="option in tierOptions" :key="option.value" :value="option.value">
            {{ option.label }}
          </option>
        </select>
        <button type="button" class="shell-btn !h-[30px]" :disabled="timelineLoading" @click="loadTimeline()">
          {{ timelineLoading ? '加载中…' : '刷新' }}
        </button>
      </div>
    </div>

    <div ref="scrollRef" class="min-h-0 flex-1 overflow-y-auto">
      <template v-if="!rawMode && pairedTimeline.length > 0">
        <div
          class="sticky top-0 z-10 flex min-w-[640px] items-center gap-3 border-b border-border-subtle bg-well/90 px-4.5 py-2 text-2xs font-semibold text-text-muted"
        >
          <span class="w-[128px] shrink-0">时间</span>
          <span class="w-[74px] shrink-0">档位</span>
          <span class="min-w-0 flex-1">能力名称</span>
          <span class="w-[136px] shrink-0">调用主体</span>
          <span class="w-[64px] shrink-0 text-right">耗时</span>
          <span class="w-[96px] shrink-0 text-right">结果</span>
        </div>

        <div
          v-for="row in pairedTimeline"
          :key="row.key"
          data-testid="timeline-line"
          :class="
            cn(
              'shell-deferred-row border-b border-border-subtle text-xs last:border-b-0',
              row.pendingOrOrphan && 'bg-warning/10',
            )
          "
        >
          <button
            type="button"
            class="flex w-full min-w-[640px] items-center gap-3 px-4.5 py-2.5 text-left hover:bg-well/45"
            @click="toggleExpand(row.key)"
          >
            <span class="w-[128px] shrink-0 font-mono text-2xs tabular-nums text-text-muted">
              {{ formatTime(row.ts).slice(5) }}
            </span>
            <span class="w-[74px] shrink-0">
              <span class="inline-block rounded bg-well px-1.5 py-0.5 text-2xs font-medium text-text-secondary">
                {{ tierLabel(row.tier) }}
              </span>
            </span>
            <span class="min-w-0 flex-1 truncate font-mono text-xs text-text-primary" :title="row.capability">
              {{ row.capability }}
            </span>
            <span class="w-[136px] shrink-0 truncate text-2xs text-text-secondary" :title="row.clientId">
              {{ row.clientId }}
            </span>
            <span class="w-[64px] shrink-0 text-right font-mono text-2xs tabular-nums text-text-muted">
              {{ row.durationMs !== null ? `${row.durationMs}ms` : '—' }}
            </span>
            <span
              :class="
                cn(
                  'w-[96px] shrink-0 truncate text-right font-mono text-2xs font-medium',
                  row.pendingOrOrphan ? 'text-warning-ink' : resultStateClass(row.resultState),
                )
              "
            >
              {{ row.pendingOrOrphan ? '未结清' : (row.resultCode ?? row.resultState) }}
            </span>
          </button>

          <div
            v-if="expandedKeys.has(row.key)"
            data-testid="timeline-detail"
            class="space-y-2 border-t border-border-subtle bg-well/40 px-4.5 py-3 text-2xs"
          >
            <div class="flex flex-wrap items-center gap-2 text-text-muted">
              <span>auditId: <code class="font-mono text-text-primary">{{ row.auditId }}</code></span>
              <span>seq: <code class="font-mono text-text-primary">{{ row.auditSeq }}</code></span>
              <span v-if="row.callId">callId: <code class="font-mono text-text-primary">{{ row.callId }}</code></span>
              <span v-if="row.decisionId">
                decisionId: <code class="font-mono text-text-primary">{{ row.decisionId }}</code>
              </span>
              <button
                v-if="row.traceId"
                type="button"
                data-testid="timeline-jump-trace"
                class="rounded bg-accent/15 px-1.5 py-0.5 font-mono text-accent hover:underline"
                @click.stop="jumpToDiagnosticsTrace(row.traceId)"
              >
                traceId: {{ row.traceId }} →
              </button>
            </div>
            <div v-if="row.intent || row.result" class="flex flex-wrap gap-4 text-text-secondary">
              <span v-if="row.intent">intent: {{ formatTime(row.intent.ts) }}</span>
              <span v-if="row.result">result: {{ formatTime(row.result.ts) }} ({{ row.result.resultState }})</span>
            </div>
            <pre class="max-h-48 overflow-auto rounded bg-card p-2 font-mono text-2xs text-text-secondary">{{
              JSON.stringify(row.paramsRedacted, null, 2)
            }}</pre>
          </div>
        </div>
      </template>

      <template v-else-if="rawMode && filteredTimeline.length > 0">
        <div
          class="sticky top-0 z-10 flex min-w-[600px] items-center gap-3 border-b border-border-subtle bg-well/90 px-4.5 py-2 text-2xs font-semibold text-text-muted"
        >
          <span class="w-[128px] shrink-0">时间</span>
          <span class="w-[74px] shrink-0">档位</span>
          <span class="min-w-0 flex-1">能力名称</span>
          <span class="w-[136px] shrink-0">调用主体</span>
          <span class="w-[96px] shrink-0 text-right">阶段 / 结果</span>
        </div>

        <div
          v-for="line in filteredTimeline"
          :key="line.auditId"
          data-testid="timeline-line"
          class="shell-deferred-row border-b border-border-subtle text-xs last:border-b-0"
        >
          <button
            type="button"
            class="flex w-full min-w-[600px] items-center gap-3 px-4.5 py-2.5 text-left hover:bg-well/45"
            @click="toggleExpand(line.auditId)"
          >
            <span class="w-[128px] shrink-0 font-mono text-2xs tabular-nums text-text-muted">
              {{ formatTime(line.ts).slice(5) }}
            </span>
            <span class="w-[74px] shrink-0">
              <span class="inline-block rounded bg-well px-1.5 py-0.5 text-2xs font-medium text-text-secondary">
                {{ tierLabel(line.tier) }}
              </span>
            </span>
            <span class="min-w-0 flex-1 truncate font-mono text-xs text-text-primary" :title="line.capability">
              {{ line.capability }}
            </span>
            <span class="w-[136px] shrink-0 truncate text-2xs text-text-secondary" :title="line.clientId">
              {{ line.clientId }}
            </span>
            <span
              :class="
                cn(
                  'w-[96px] shrink-0 truncate text-right font-mono text-2xs font-medium',
                  line.phase === 'intent' ? 'text-warning-ink' : resultStateClass(line.resultState),
                )
              "
            >
              {{ line.resultCode ?? line.phase }}
            </span>
          </button>
          <div
            v-if="expandedKeys.has(line.auditId)"
            data-testid="timeline-detail"
            class="space-y-2 border-t border-border-subtle bg-well/40 px-4.5 py-3 text-2xs"
          >
            <div class="flex flex-wrap items-center gap-2 text-text-muted">
              <span>auditId: <code class="font-mono text-text-primary">{{ line.auditId }}</code></span>
              <span>seq: <code class="font-mono text-text-primary">{{ line.auditSeq }}</code></span>
              <span v-if="line.callId">callId: <code class="font-mono text-text-primary">{{ line.callId }}</code></span>
              <button
                v-if="line.traceId"
                type="button"
                class="rounded bg-accent/15 px-1.5 py-0.5 font-mono text-accent hover:underline"
                @click.stop="jumpToDiagnosticsTrace(line.traceId)"
              >
                traceId: {{ line.traceId }} →
              </button>
            </div>
            <pre class="max-h-48 overflow-auto rounded bg-card p-2 font-mono text-2xs text-text-secondary">{{
              JSON.stringify(line.paramsRedacted ?? {}, null, 2)
            }}</pre>
          </div>
        </div>
      </template>

      <p v-else-if="!timelineLoading" class="px-4.5 py-10 text-center text-xs text-text-muted">暂无记录</p>

      <div ref="sentinelRef" class="py-3 text-center text-2xs">
        <button v-if="timelineLoadError" type="button" class="text-danger hover:underline" @click="loadMoreTimeline">
          加载失败，点击重试
        </button>
        <button
          v-else-if="timelineHasMore"
          type="button"
          class="text-accent hover:underline disabled:opacity-50"
          :disabled="timelineLoading"
          @click="loadMoreTimeline"
        >
          {{ timelineLoading ? '加载中…' : '加载更早记录' }}
        </button>
        <span v-else-if="filteredTimeline.length > 0" class="text-text-muted">已显示全部动作记录</span>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { cn } from '../../../cn'
import { formatTime } from '../../../format'
import { tierLabel } from '../../../labels'
import { useRecords } from '../../../composables/useRecords'

const tierOptions = [
  { value: 'all', label: '全部档位' },
  { value: 'read', label: tierLabel('read') },
  { value: 'act', label: tierLabel('act') },
  { value: 'act.lent', label: tierLabel('act.lent') },
  { value: 'system', label: tierLabel('system') },
  { value: 'data.write', label: tierLabel('data.write') },
  { value: 'platform.write', label: tierLabel('platform.write') },
  { value: 'human-only', label: tierLabel('human-only') },
]

function resultStateClass(resultState: string): string {
  if (resultState === 'succeeded' || resultState === 'recorded' || resultState === 'ok') return 'text-success'
  if (resultState === 'deferred') return 'text-warning-ink'
  return 'text-danger'
}

const {
  filteredTimeline,
  pairedTimeline,
  timelineFilterTier,
  timelineHasMore,
  timelineLoading,
  timelineLoadError,
  loadTimeline,
  loadMoreTimeline,
  ensureTimelineLoaded,
  jumpToDiagnosticsTrace,
} = useRecords()

const rawMode = ref(false)
const expandedKeys = ref<Set<string>>(new Set())
const scrollRef = ref<HTMLElement | null>(null)
const sentinelRef = ref<HTMLElement | null>(null)
let observer: IntersectionObserver | null = null

const displayCount = computed(() => (rawMode.value ? filteredTimeline.value.length : pairedTimeline.value.length))

function toggleExpand(key: string): void {
  const next = new Set(expandedKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expandedKeys.value = next
}

function onFilterChange(): void {
  expandedKeys.value = new Set()
  void loadTimeline()
}

onMounted(() => {
  void ensureTimelineLoaded()
  if (typeof IntersectionObserver !== 'undefined' && sentinelRef.value !== null && scrollRef.value !== null) {
    observer = new IntersectionObserver(
      (records) => {
        for (const rec of records) {
          if (rec.isIntersecting && timelineHasMore.value && !timelineLoading.value && !timelineLoadError.value) {
            void loadMoreTimeline()
          }
        }
      },
      { root: scrollRef.value, rootMargin: '0px 0px 240px 0px' },
    )
    observer.observe(sentinelRef.value)
  }
})

onBeforeUnmount(() => {
  observer?.disconnect()
})
</script>
