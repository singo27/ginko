<!-- 分栏：诊断与日志（固定筛选顶栏 + 独立滚动 + 单行截断展开 + traceId 联动 + 导出脱敏诊断包）。 -->
<template>
  <section class="flex min-h-0 flex-1 flex-col bg-card" data-testid="diagnostics-panel">
    <!-- 固定顶栏：精简运行环境摘要 + 筛选控制 -->
    <div class="shrink-0 space-y-2 border-b border-border-subtle bg-card px-5 py-3">
      <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-sm font-semibold text-text-primary">{{ appName }} v{{ appVersion }}</span>
          <span class="rounded bg-well px-2 py-0.5 text-2xs text-text-secondary">
            {{ platformSystemLabel(platform) }}
          </span>
          <span
            :class="
              cn(
                'rounded px-2 py-0.5 text-2xs font-medium',
                lastRunClean ? 'bg-success/15 text-success' : 'bg-warning/15 text-warning-ink',
              )
            "
          >
            {{ lastRunClean ? '上次正常退出' : '上次非正常退出（已恢复标签）' }}
          </span>
        </div>

        <div class="flex shrink-0 flex-wrap items-center gap-2">
          <button
            v-if="updateStatus?.available && updateStatus.releaseUrl !== ''"
            type="button"
            class="shell-btn !h-[30px] text-xs text-accent"
            data-testid="diagnostic-open-release"
            @click="openReleaseUrl"
          >
            查看新版本 →
          </button>
          <button
            type="button"
            class="shell-btn !h-[30px] shrink-0"
            data-testid="diagnostic-check-update"
            title="按需检查客户端版本更新（零后台静默遥测）"
            :disabled="busy || checkingUpdate"
            @click="checkClientUpdate"
          >
            {{ checkingUpdate ? '检查中…' : '检查更新' }}
          </button>
          <button
            type="button"
            class="shell-btn-primary !h-[30px] shrink-0"
            data-testid="diagnostic-export"
            title="导出脱敏诊断包（不含书签、历史与网页正文）"
            :disabled="busy"
            @click="exportPackage"
          >
            导出诊断包
          </button>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <select
          v-model="level"
          aria-label="日志级别"
          data-testid="diagnostic-level"
          class="shell-field !mb-0 !h-[30px] !w-28 !text-xs"
          @change="refresh()"
        >
          <option value="">全部级别</option>
          <option v-for="item in levels" :key="item" :value="item">{{ item }}</option>
        </select>
        <select
          v-model="subsystem"
          aria-label="子系统"
          data-testid="diagnostic-subsystem"
          class="shell-field !mb-0 !h-[30px] !w-40 !text-xs"
          @change="refresh()"
        >
          <option value="">全部子系统</option>
          <option v-for="item in subsystems" :key="item" :value="item">{{ item }}</option>
        </select>
        <input
          v-model="traceId"
          aria-label="追踪号"
          data-testid="diagnostic-trace"
          class="shell-field !mb-0 !h-[30px] min-w-[160px] flex-1 !text-xs"
          placeholder="traceId"
          spellcheck="false"
          @keydown.enter="onImeSafeEnter($event, () => void refresh())"
        />
        <input
          v-model="keyword"
          aria-label="关键词"
          data-testid="diagnostic-keyword"
          class="shell-field !mb-0 !h-[30px] min-w-[140px] flex-1 !text-xs"
          placeholder="关键词（event / msg）"
          spellcheck="false"
          @keydown.enter="onImeSafeEnter($event, () => void refresh())"
        />
        <button
          type="button"
          class="shell-btn !h-[30px]"
          data-testid="diagnostic-refresh"
          :disabled="busy"
          @click="refresh()"
        >
          {{ busy ? '查询中…' : '查询' }}
        </button>
      </div>

      <p v-if="message !== ''" class="text-2xs text-text-secondary" data-testid="diagnostic-message">
        {{ message }}
      </p>
    </div>

    <!-- 下方独立滚动日志区 -->
    <div ref="scrollRef" class="min-h-0 flex-1 overflow-y-auto bg-well/30 font-mono text-2xs leading-5">
      <ul v-if="records.length > 0" class="divide-y divide-border-subtle">
        <li
          v-for="(record, index) in records"
          :key="rowKey(record, index)"
          data-testid="diagnostic-row"
          class="shell-deferred-row hover:bg-well/55"
        >
          <button
            type="button"
            class="flex w-full items-center gap-2 px-4.5 py-2 text-left"
            @click="toggleExpand(rowKey(record, index))"
          >
            <span class="shrink-0 tabular-nums text-text-muted">{{ formatClock(record.ts) }}</span>
            <span :class="cn('shrink-0 rounded px-1.5 py-0.5 font-semibold', levelBadgeClass(record.level))">
              {{ record.level }}
            </span>
            <span class="shrink-0 text-accent">{{ record.subsystem }}</span>
            <span class="shrink-0 text-text-muted">·</span>
            <span class="shrink-0 font-medium text-text-primary">{{ record.event }}</span>
            <span class="shrink-0 text-text-muted">—</span>
            <span class="min-w-0 flex-1 truncate text-text-secondary">{{ record.msg }}</span>
            <span v-if="hasDetail(record)" class="shrink-0 rounded bg-card px-1.5 py-0.5 text-2xs text-text-muted">
              详情
            </span>
          </button>

          <div
            v-if="expandedKeys.has(rowKey(record, index))"
            data-testid="diagnostic-detail"
            class="space-y-2 border-t border-border-subtle bg-card px-4.5 py-3 text-2xs"
          >
            <div class="flex flex-wrap items-center gap-2">
              <button
                v-if="record.traceId"
                type="button"
                class="rounded bg-accent/15 px-1.5 py-0.5 text-accent hover:underline"
                @click.stop="filterByTrace(record.traceId)"
              >
                traceId: {{ record.traceId }}
              </button>
              <span v-if="record.callId" class="rounded bg-well px-1.5 py-0.5 text-text-secondary">
                callId: {{ record.callId }}
              </span>
              <span v-if="record.sessionId" class="rounded bg-well px-1.5 py-0.5 text-text-secondary">
                sessionId: {{ record.sessionId }}
              </span>
              <span v-if="record.windowId" class="rounded bg-well px-1.5 py-0.5 text-text-secondary">
                windowId: {{ record.windowId }}
              </span>
              <span class="flex-1" />
              <button type="button" class="shell-btn !h-6 !text-2xs" @click.stop="copyDetail(record)">
                {{ copiedKey === rowKey(record, index) ? '已复制' : '复制详情' }}
              </button>
            </div>

            <p class="whitespace-pre-wrap break-all text-text-primary">{{ record.msg }}</p>

            <pre
              v-if="record.data !== undefined"
              class="max-h-52 overflow-auto rounded bg-well p-2 text-text-secondary"
              >{{ JSON.stringify(record.data, null, 2) }}</pre>

            <pre v-if="record.err !== undefined" class="max-h-52 overflow-auto rounded bg-danger/10 p-2 text-danger">{{
              formatErr(record.err)
            }}</pre>
          </div>
        </li>
      </ul>

      <p v-else-if="!busy" class="px-4.5 py-10 text-center font-sans text-xs text-text-muted">暂无匹配日志</p>

      <div ref="sentinelRef" class="py-3 text-center font-sans text-2xs">
        <button v-if="loadError" type="button" class="text-danger hover:underline" @click="retryLoad">
          加载失败，点击重试
        </button>
        <button
          v-else-if="hasMore"
          type="button"
          class="text-accent hover:underline disabled:opacity-50"
          :disabled="busy"
          @click="loadMore"
        >
          {{ busy ? '加载中…' : '加载更早日志' }}
        </button>
        <span v-else-if="records.length > 0" class="text-text-muted">已显示全部匹配日志</span>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  APP_DISPLAY_NAME,
  DIAGNOSTIC_SUBSYSTEMS,
  type DiagnosticQueryCursor,
  type DiagnosticSubsystem,
  type InvokeResult,
  type LogErrorSummary,
  type LogLevel,
  type LogRecord,
} from '@ginko/desktop-contracts'
import { getBridge } from '../../../bridge'
import { cn } from '../../../cn'
import { formatClock } from '../../../format'
import { onImeSafeEnter } from '../../../ime'
import { platformSystemLabel } from '../../../labels'
import { useRecords } from '../../../composables/useRecords'
import { useShellStore } from '../../../store'

const store = useShellStore()
const { pendingDiagnosticsTraceId } = useRecords()
const appName = computed(() => store.snapshot?.app.name ?? APP_DISPLAY_NAME)
const appVersion = computed(() => store.snapshot?.app.version ?? '0.1.0')
const platform = computed(() => store.platform)
const lastRunClean = computed(() => store.snapshot?.app.lastRunClean !== false)

const levels: LogLevel[] = ['debug', 'info', 'warn', 'error', 'fatal']
const subsystems = DIAGNOSTIC_SUBSYSTEMS
const level = ref<LogLevel | ''>('')
const subsystem = ref<DiagnosticSubsystem | ''>('')
const traceId = ref('')
const keyword = ref('')
const records = ref<LogRecord[]>([])
const hasMore = ref(false)
const nextCursor = ref<DiagnosticQueryCursor | undefined>(undefined)
const loadError = ref(false)
const message = ref('')
const busy = ref(false)
const checkingUpdate = ref(false)
const updateStatus = ref<{ available: boolean; text: string; releaseUrl: string } | null>(null)
const expandedKeys = ref<Set<string>>(new Set())
const copiedKey = ref<string | null>(null)
const scrollRef = ref<HTMLElement | null>(null)
const sentinelRef = ref<HTMLElement | null>(null)
let observer: IntersectionObserver | null = null
let querySeq = 0
let activeFilter: {
  level: LogLevel | ''
  subsystem: DiagnosticSubsystem | ''
  traceId: string
  keyword: string
} = { level: '', subsystem: '', traceId: '', keyword: '' }

function rowKey(record: LogRecord, index: number): string {
  return `${record.ts}-${record.event}-${record.callId ?? ''}-${index}`
}

function hasDetail(record: LogRecord): boolean {
  return record.data !== undefined || record.err !== undefined || record.msg.length > 80
}

function formatErr(err: LogErrorSummary): string {
  const header = `${err.name}: ${err.message}${err.code !== undefined ? ` (${err.code})` : ''}`
  if (err.stack === undefined || err.stack.length === 0) return header
  return `${header}\n${err.stack.join('\n')}`
}

function levelBadgeClass(itemLevel: LogLevel): string {
  if (itemLevel === 'fatal' || itemLevel === 'error') return 'bg-danger/15 text-danger'
  if (itemLevel === 'warn') return 'bg-warning/15 text-warning-ink'
  if (itemLevel === 'info') return 'bg-accent/15 text-accent'
  return 'bg-well text-text-muted'
}

function toggleExpand(key: string): void {
  const next = new Set(expandedKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expandedKeys.value = next
}

async function copyDetail(record: LogRecord): Promise<void> {
  const text = JSON.stringify(record, null, 2)
  try {
    await navigator.clipboard.writeText(text)
    const idx = records.value.indexOf(record)
    copiedKey.value = rowKey(record, idx >= 0 ? idx : 0)
    setTimeout(() => {
      copiedKey.value = null
    }, 1500)
  } catch {
    message.value = '复制失败，请手动选中文本复制'
  }
}

function filterByTrace(nextTraceId: string): void {
  traceId.value = nextTraceId
  void refresh()
}

async function refresh(options: { append?: boolean } = {}): Promise<void> {
  const seq = (querySeq += 1)
  const append = options.append === true && nextCursor.value !== undefined
  busy.value = true
  loadError.value = false
  if (!append) {
    expandedKeys.value = new Set()
    nextCursor.value = undefined
    activeFilter = {
      level: level.value,
      subsystem: subsystem.value,
      traceId: traceId.value.trim(),
      keyword: keyword.value.trim(),
    }
  }
  const filter = activeFilter
  try {
    const result = await store.invoke('diagnostic_query', {
      ...(filter.level === '' ? {} : { level: filter.level }),
      ...(filter.subsystem === '' ? {} : { subsystem: filter.subsystem }),
      ...(filter.traceId === '' ? {} : { traceId: filter.traceId }),
      ...(filter.keyword === '' ? {} : { keyword: filter.keyword }),
      ...(append && nextCursor.value !== undefined
        ? { beforeTs: nextCursor.value.beforeTs, beforeOffset: nextCursor.value.beforeOffset }
        : {}),
      limit: 100,
    })
    if (seq !== querySeq) return
    if (result === null) {
      loadError.value = true
      message.value = '查询失败（详见提示）'
      return
    }
    records.value = append ? [...records.value, ...result.records] : result.records
    hasMore.value = result.hasMore === true
    nextCursor.value = result.nextCursor
    message.value = `已加载 ${records.value.length}${hasMore.value ? '+' : ''} 条`
  } catch (error) {
    if (seq === querySeq) {
      loadError.value = true
      message.value = error instanceof Error ? error.message : String(error)
    }
  } finally {
    if (seq === querySeq) busy.value = false
  }
}

function loadMore(): void {
  if (!hasMore.value || busy.value) return
  void refresh({ append: true })
}

function retryLoad(): void {
  if (busy.value) return
  void refresh({ append: nextCursor.value !== undefined })
}

async function exportPackage(): Promise<void> {
  busy.value = true
  try {
    const result = await store.invoke('diagnostic_export', {})
    if (result === null) {
      message.value = '导出失败（详见提示）'
      return
    }
    message.value = result.ok ? `已导出：${result.path ?? ''}` : '已取消导出'
  } catch (error) {
    message.value = error instanceof Error ? error.message : String(error)
  } finally {
    busy.value = false
  }
}

type UpdateCheckPayload = {
  currentVersion?: string
  latestVersion?: string
  updateAvailable?: boolean
  releaseUrl?: string
  notes?: string
}

async function checkClientUpdate(): Promise<void> {
  if (checkingUpdate.value) return
  checkingUpdate.value = true
  try {
    const result = (await getBridge().invoke(
      'app_checkUpdate' as never,
      {} as never,
    )) as unknown as InvokeResult<UpdateCheckPayload>
    if (!result.ok) {
      updateStatus.value = null
      message.value = `检查更新失败：${result.error.message}`
      return
    }
    const current = result.data.currentVersion ?? appVersion.value
    const latest = result.data.latestVersion ?? current
    const available = result.data.updateAvailable === true
    const releaseUrl = typeof result.data.releaseUrl === 'string' ? result.data.releaseUrl : ''
    const text = available ? `发现新版本 v${latest}（当前 v${current}）` : `当前已是最新版本（v${current}）`
    updateStatus.value = { available, text, releaseUrl }
    message.value = text
  } catch (error) {
    updateStatus.value = null
    message.value = `检查更新不可用：${error instanceof Error ? error.message : String(error)}`
  } finally {
    checkingUpdate.value = false
  }
}

function openReleaseUrl(): void {
  const url = updateStatus.value?.releaseUrl ?? ''
  if (!/^https?:\/\//i.test(url)) return
  void store.invoke('tab_open', { url, activate: true })
}

function consumePendingTrace(): void {
  const pending = pendingDiagnosticsTraceId.value
  if (pending !== null && pending !== '') {
    pendingDiagnosticsTraceId.value = null
    traceId.value = pending
  }
}

watch(pendingDiagnosticsTraceId, (next) => {
  if (next !== null && next !== '') {
    consumePendingTrace()
    void refresh()
  }
})

onMounted(() => {
  consumePendingTrace()
  void refresh()
  if (typeof IntersectionObserver !== 'undefined' && sentinelRef.value !== null && scrollRef.value !== null) {
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && hasMore.value && !busy.value && !loadError.value) {
            loadMore()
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
