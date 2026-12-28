<!-- 分栏：动作记录（只追加安全审计时间线：beforeSeq 分页 + callId 配对折叠 + 手风琴详情 + traceId 跳转）。 -->
<template>
  <section class="flex min-h-0 flex-1 flex-col bg-card" data-testid="timeline-panel">
    <div class="shell-workspace-toolbar">
      <span class="shell-badge shell-badge-muted"> 共 {{ displayCount }}{{ timelineHasMore ? '+' : '' }} 条 </span>
      <span class="flex-1" />
      <div class="flex flex-wrap items-center gap-2">
        <div class="shell-segmented" role="radiogroup" aria-label="视图模式" data-testid="timeline-mode-toggle">
          <button
            type="button"
            role="radio"
            :aria-checked="!rawMode"
            :class="cn('shell-segmented-item', !rawMode && 'active')"
            @click="rawMode = false"
          >
            合并视图
          </button>
          <button
            type="button"
            role="radio"
            :aria-checked="rawMode"
            :class="cn('shell-segmented-item', rawMode && 'active')"
            @click="rawMode = true"
          >
            原始日志
          </button>
        </div>
        <select
          v-model="timelineFilterTier"
          aria-label="按能力档位筛选动作记录"
          class="shell-field shell-field-xs w-36"
          @change="onFilterChange"
        >
          <option v-for="option in tierOptions" :key="option.value" :value="option.value">
            {{ option.label }}
          </option>
        </select>
        <button type="button" class="shell-btn shell-btn-sm" :disabled="timelineLoading" @click="loadTimeline()">
          {{ timelineLoading ? '加载中…' : '刷新' }}
        </button>
      </div>
    </div>

    <div ref="scrollRef" class="min-h-0 flex-1 overflow-y-auto">
      <template v-if="!rawMode && pairedTimeline.length > 0">
        <div class="shell-table-head">
          <span class="w-[112px] shrink-0">时间</span>
          <span class="w-[68px] shrink-0">档位</span>
          <span class="min-w-0 flex-1">能力名称</span>
          <span class="w-[116px] shrink-0">调用主体</span>
          <span class="w-[56px] shrink-0 text-right">耗时</span>
          <span class="w-[88px] shrink-0 text-right">结果</span>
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
            class="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-well/45"
            @click="toggleExpand(row.key)"
          >
            <span class="shell-settings-mono w-[112px] shrink-0 text-text-muted">
              {{ formatTime(row.ts).slice(5) }}
            </span>
            <span class="w-[68px] shrink-0">
              <span class="shell-badge shell-badge-neutral shell-badge-code">
                {{ tierLabel(row.tier) }}
              </span>
            </span>
            <span class="min-w-0 flex-1 truncate font-mono text-xs text-text-primary" :title="row.capability">
              {{ row.capability }}
            </span>
            <span class="w-[116px] shrink-0 truncate text-2xs text-text-secondary" :title="row.clientId">
              {{ row.clientId }}
            </span>
            <span class="shell-settings-mono w-[56px] shrink-0 text-right text-text-muted">
              {{ row.durationMs !== null ? `${row.durationMs}ms` : '—' }}
            </span>
            <span
              :class="
                cn(
                  'w-[88px] shrink-0 truncate text-right font-mono text-2xs font-medium',
                  row.pendingOrOrphan ? 'text-warning-ink' : resultStateClass(row.resultState),
                )
              "
            >
              {{ row.pendingOrOrphan ? '进行中' : (row.resultCode ?? row.resultState) }}
            </span>
          </button>

          <div v-if="expandedKeys.has(row.key)" data-testid="timeline-detail" class="shell-log-detail space-y-2">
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
                class="shell-badge shell-badge-accent shell-badge-code hover:underline"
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
        <div class="shell-table-head">
          <span class="w-[112px] shrink-0">时间</span>
          <span class="w-[68px] shrink-0">档位</span>
          <span class="min-w-0 flex-1">能力名称</span>
          <span class="w-[116px] shrink-0">调用主体</span>
          <span class="w-[88px] shrink-0 text-right">阶段 / 结果</span>
        </div>

        <div
          v-for="line in filteredTimeline"
          :key="line.auditId"
          data-testid="timeline-line"
          class="shell-deferred-row border-b border-border-subtle text-xs last:border-b-0"
        >
          <button
            type="button"
            class="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-well/45"
            @click="toggleExpand(line.auditId)"
          >
            <span class="shell-settings-mono w-[112px] shrink-0 text-text-muted">
              {{ formatTime(line.ts).slice(5) }}
            </span>
            <span class="w-[68px] shrink-0">
              <span class="shell-badge shell-badge-neutral shell-badge-code">
                {{ tierLabel(line.tier) }}
              </span>
            </span>
            <span class="min-w-0 flex-1 truncate font-mono text-xs text-text-primary" :title="line.capability">
              {{ line.capability }}
            </span>
            <span class="w-[116px] shrink-0 truncate text-2xs text-text-secondary" :title="line.clientId">
              {{ line.clientId }}
            </span>
            <span
              :class="
                cn(
                  'w-[88px] shrink-0 truncate text-right font-mono text-2xs font-medium',
                  line.phase === 'intent' ? 'text-warning-ink' : resultStateClass(line.resultState),
                )
              "
            >
              {{ line.resultCode ?? line.phase }}
            </span>
          </button>
          <div v-if="expandedKeys.has(line.auditId)" data-testid="timeline-detail" class="shell-log-detail space-y-2">
            <div class="flex flex-wrap items-center gap-2 text-text-muted">
              <span>auditId: <code class="font-mono text-text-primary">{{ line.auditId }}</code></span>
              <span>seq: <code class="font-mono text-text-primary">{{ line.auditSeq }}</code></span>
              <span v-if="line.callId">callId: <code class="font-mono text-text-primary">{{ line.callId }}</code></span>
              <button
                v-if="line.traceId"
                type="button"
                data-testid="timeline-jump-trace"
                class="shell-badge shell-badge-accent shell-badge-code hover:underline"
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

      <div v-else-if="!timelineLoading" class="shell-settings-empty">
        <span class="text-xs text-text-muted">暂无记录</span>
      </div>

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
        <span v-else-if="filteredTimeline.length > 0" class="text-text-muted">已全部加载</span>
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
