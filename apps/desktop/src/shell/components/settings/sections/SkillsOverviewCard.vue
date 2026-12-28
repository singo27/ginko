<!-- 设置页卡片：AI 已掌握的技能只读清单 + 双轨本机 Router Skill 显式同步（0032 P1）。 -->
<template>
  <section class="shell-settings-card" data-testid="skills-overview-card">
    <div class="shell-settings-card-header">
      <div class="flex min-w-0 flex-wrap items-center gap-2">
        <h2 class="text-sm font-semibold text-text-primary">AI 已掌握的技能</h2>
        <span class="rounded-full bg-well px-2 py-0.5 text-2xs tabular-nums text-text-muted">
          {{ skills.length }} 项
        </span>
      </div>
      <button
        type="button"
        class="shell-btn !h-[30px] shrink-0"
        data-testid="toggle-router-skill-sync"
        @click="toggleSyncPanel"
      >
        {{ syncPanelOpen ? '收起目录同步' : '同步到本机 Agent 目录' }}
      </button>
    </div>

    <div class="space-y-4 p-4.5">
      <p class="text-xs text-text-muted">
        已接入的 AI 会通过 MCP 自动发现这些技能；也可以直接复制下方示例发给你的
        AI，或在需要时同步一份极薄的本机引导技能。
      </p>

      <!-- 双轨本机 Router Skill 同步面板（默认收起，点右上角展开并显式确认后才落盘） -->
      <div
        v-if="syncPanelOpen"
        class="space-y-3 rounded-lg border border-border-subtle bg-well/40 p-3.5"
        data-testid="router-skill-sync-panel"
      >
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="text-xs font-semibold text-text-primary">同步极薄本机引导技能（SKILL.md）</div>
            <p class="mt-0.5 text-2xs text-text-muted">
              仅写入一份轻量路由说明，帮助本机 Agent 在需要登录态浏览或插件任务时主动唤醒 Ginko；不会覆写非 Ginko 文件。
            </p>
          </div>
          <button
            type="button"
            class="shell-btn-ghost !h-[26px] shrink-0 !px-2 text-2xs"
            :disabled="loadingTargets || applyingSync"
            data-testid="refresh-router-skill-targets"
            @click="loadSyncTargets(false)"
          >
            {{ loadingTargets ? '探测中…' : '重新探测' }}
          </button>
        </div>

        <div v-if="syncTargets.length > 0" class="space-y-2">
          <label
            v-for="target in syncTargets"
            :key="target.agentId"
            :class="
              cn(
                'flex items-start gap-2.5 rounded-lg border border-border-subtle bg-card px-3 py-2.5',
                target.status === 'conflict' ? 'opacity-75' : 'cursor-pointer',
              )
            "
            :data-testid="`router-skill-target-${target.agentId}`"
          >
            <input
              type="checkbox"
              class="mt-0.5 shrink-0"
              :checked="isTargetSelected(target.agentId)"
              :disabled="target.status === 'conflict' || applyingSync"
              @change="toggleTargetSelection(target.agentId)"
            />
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="text-xs font-medium text-text-primary">{{ target.label }}</span>
                <span
                  :class="
                    cn(
                      'rounded px-1.5 py-0.5 text-2xs font-medium',
                      target.detected ? 'bg-accent/15 text-accent' : 'bg-well text-text-muted',
                    )
                  "
                >
                  {{ target.detected ? '已探测' : '未探测' }}
                </span>
                <span
                  :class="
                    cn(
                      'rounded px-1.5 py-0.5 text-2xs font-medium',
                      target.status === 'synced'
                        ? 'bg-success/15 text-success'
                        : target.status === 'conflict' || target.status === 'outdated'
                          ? 'bg-warning/15 text-warning-ink'
                          : 'bg-well text-text-secondary',
                    )
                  "
                >
                  {{ targetStatusLabel(target.status) }}
                </span>
              </div>
              <div class="mt-1 truncate font-mono text-2xs text-text-muted" :title="target.targetPath">
                {{ target.targetPath }}
              </div>
              <p v-if="target.status === 'conflict'" class="mt-1 text-2xs text-warning-ink">
                路径已存在非 Ginko 文件，已自动保护跳过
              </p>
            </div>
          </label>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span class="text-2xs text-text-muted">
            已选 {{ selectedAgentIds.length }} 个目录（也可在终端运行
            <code class="font-mono">ginko skill sync --yes</code>）
          </span>
          <button
            type="button"
            class="shell-btn-primary !h-[30px] shrink-0"
            :disabled="selectedAgentIds.length === 0 || applyingSync || loadingTargets"
            data-testid="apply-router-skill-sync"
            @click="applySync"
          >
            {{ applyingSync ? '写入中…' : '确认写入所选目录' }}
          </button>
        </div>
      </div>

      <!-- 技能分组清单：底座通用技能 + 已启用插件 -->
      <div v-if="skillGroups.length > 0" class="space-y-4">
        <div
          v-for="group in skillGroups"
          :key="group.key"
          class="space-y-2.5"
          :data-testid="`skill-group-${group.key}`"
        >
          <div class="flex items-center gap-2">
            <span class="text-xs font-semibold text-text-secondary">{{ group.title }}</span>
            <span class="rounded-full bg-well px-1.5 py-0.5 text-2xs tabular-nums text-text-muted">
              {{ group.items.length }}
            </span>
          </div>

          <div class="space-y-2.5">
            <div
              v-for="skill in group.items"
              :key="skill.id"
              class="space-y-2 rounded-lg border border-border-subtle bg-well/40 px-3.5 py-3"
              :data-testid="`skill-item-${skill.id}`"
            >
              <div class="flex flex-wrap items-baseline justify-between gap-2">
                <span class="text-xs font-semibold text-text-primary">{{ skill.name }}</span>
                <span class="font-mono text-2xs text-text-muted">{{ skill.id }}</span>
              </div>
              <p class="text-xs text-text-secondary">{{ skill.whenToUse }}</p>

              <div v-if="skill.samplePrompts.length > 0" class="space-y-1.5 pt-1">
                <div
                  v-for="(prompt, idx) in skill.samplePrompts"
                  :key="`${skill.id}-${idx}`"
                  class="flex items-center justify-between gap-2 rounded-md border border-border-subtle bg-card px-2.5 py-1.5"
                >
                  <span class="min-w-0 flex-1 text-xs text-text-primary">{{ prompt }}</span>
                  <button
                    type="button"
                    class="shell-btn !h-[24px] shrink-0 !px-2 text-2xs"
                    data-testid="copy-skill-prompt"
                    @click="copyPrompt(prompt)"
                  >
                    复制示例
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-else class="rounded-lg bg-well/40 px-3 py-4 text-center text-xs text-text-muted">
        当前暂无可展示的技能条目。
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { RouterSkillAgentId, RouterSkillTargetStatus, SkillSummary } from '@ginko/desktop-contracts'
import { cn } from '../../../cn'
import { useShellStore } from '../../../store'

type SkillGroup = {
  key: string
  title: string
  items: SkillSummary[]
}

const store = useShellStore()

const syncPanelOpen = ref(false)
const syncTargets = ref<RouterSkillTargetStatus[]>([])
const selectedAgentIds = ref<RouterSkillAgentId[]>([])
const loadingTargets = ref(false)
const applyingSync = ref(false)

const skills = computed<readonly SkillSummary[]>(() => store.snapshot?.app.skills ?? [])

const packageNameById = computed(() => {
  const map = new Map<string, string>()
  for (const pkg of store.snapshot?.app.installedPackages ?? []) {
    map.set(pkg.id, pkg.name)
  }
  return map
})

const skillGroups = computed<SkillGroup[]>(() => {
  const builtin: SkillSummary[] = []
  const byPackage = new Map<string, SkillSummary[]>()

  for (const item of skills.value) {
    if (item.source === 'builtin') {
      builtin.push(item)
      continue
    }
    const pkgId = item.packageId ?? item.id.split('/', 1)[0] ?? 'package'
    const list = byPackage.get(pkgId)
    if (list === undefined) {
      byPackage.set(pkgId, [item])
    } else {
      list.push(item)
    }
  }

  const groups: SkillGroup[] = []
  if (builtin.length > 0) {
    groups.push({ key: 'builtin', title: '底座通用技能', items: builtin })
  }
  const sortedPkgIds = [...byPackage.keys()].sort((a, b) => a.localeCompare(b))
  for (const pkgId of sortedPkgIds) {
    const items = byPackage.get(pkgId) ?? []
    const label = packageNameById.value.get(pkgId) ?? pkgId
    groups.push({ key: `pkg-${pkgId}`, title: `${label}插件技能`, items })
  }
  return groups
})

function targetStatusLabel(status: RouterSkillTargetStatus['status']): string {
  if (status === 'synced') return '已同步'
  if (status === 'outdated') return '待更新'
  if (status === 'conflict') return '已保护跳过'
  return '未安装'
}

function isTargetSelected(agentId: RouterSkillAgentId): boolean {
  return selectedAgentIds.value.includes(agentId)
}

function toggleTargetSelection(agentId: RouterSkillAgentId): void {
  const idx = selectedAgentIds.value.indexOf(agentId)
  if (idx >= 0) {
    selectedAgentIds.value = selectedAgentIds.value.filter((item) => item !== agentId)
  } else {
    selectedAgentIds.value = [...selectedAgentIds.value, agentId]
  }
}

async function loadSyncTargets(resetSelection: boolean): Promise<void> {
  if (loadingTargets.value) return
  loadingTargets.value = true
  try {
    const res = await store.invoke('skill_sync_status', {})
    if (res === null) return
    syncTargets.value = res.targets
    if (resetSelection) {
      selectedAgentIds.value = res.targets
        .filter((item) => item.detected && item.status !== 'conflict')
        .map((item) => item.agentId)
    } else {
      const conflictSet = new Set(res.targets.filter((item) => item.status === 'conflict').map((item) => item.agentId))
      selectedAgentIds.value = selectedAgentIds.value.filter((id) => !conflictSet.has(id))
    }
  } finally {
    loadingTargets.value = false
  }
}

function toggleSyncPanel(): void {
  syncPanelOpen.value = !syncPanelOpen.value
  if (syncPanelOpen.value) {
    void loadSyncTargets(syncTargets.value.length === 0)
  }
}

async function applySync(): Promise<void> {
  if (applyingSync.value || selectedAgentIds.value.length === 0) return
  applyingSync.value = true
  try {
    const res = await store.invoke('skill_sync_apply', { agentIds: [...selectedAgentIds.value] })
    if (res === null) return
    syncTargets.value = res.targets
    const written = res.results.filter((item) => item.outcome === 'written').length
    const unchanged = res.results.filter((item) => item.outcome === 'unchanged').length
    const conflicts = res.results.filter((item) => item.outcome === 'skipped_conflict').length
    const failed = res.results.filter((item) => item.outcome === 'error').length
    if (failed > 0) {
      store.pushNotice('error', `同步完成：写入 ${written} 项，失败 ${failed} 项`)
    } else if (written > 0) {
      const extra = conflicts > 0 ? `，保护跳过 ${conflicts} 项` : ''
      store.pushNotice('info', `已将 Ginko 引导技能写入 ${written} 个目录${extra}`)
    } else if (unchanged > 0) {
      store.pushNotice('info', `所选 ${unchanged} 个目录均已是最新版本`)
    } else if (conflicts > 0) {
      store.pushNotice('info', `所选目录存在非 Ginko 文件，已自动保护跳过 ${conflicts} 项`)
    }
  } finally {
    applyingSync.value = false
  }
}

async function copyPrompt(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    store.pushNotice('info', '示例指令已复制到剪贴板，直接发给你的 AI 即可')
  } catch {
    store.pushNotice('error', '复制失败：请手动选择文本复制')
  }
}
</script>
