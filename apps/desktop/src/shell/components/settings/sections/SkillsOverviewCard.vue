<!-- 设置页卡片：AI 已掌握的技能只读清单 + 双轨本机 Router Skill 显式同步（0032 P1）。 -->
<template>
  <div class="shell-settings-group" data-testid="skills-overview-card">
    <div class="shell-settings-section-title">
      <div class="flex min-w-0 flex-wrap items-center gap-2">
        <h2 class="shell-settings-group-title">可用技能</h2>
        <span class="shell-badge shell-badge-muted shell-badge-code">{{ skills.length }}</span>
      </div>
      <button
        type="button"
        class="shell-btn shell-btn-sm shrink-0"
        data-testid="toggle-router-skill-sync"
        @click="toggleSyncPanel"
      >
        {{ syncPanelOpen ? '收起' : '同步到本机目录' }}
      </button>
    </div>

    <section class="shell-settings-card">
      <!-- 本机 Router Skill 同步面板（默认收起，点右上角展开并确认后落盘） -->
      <div
        v-if="syncPanelOpen"
        class="shell-settings-subpanel shell-settings-subpanel-top space-y-3"
        data-testid="router-skill-sync-panel"
      >
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="text-xs font-semibold text-text-primary">同步引导技能（SKILL.md）</div>
            <p class="shell-settings-hint">便于本机 Agent 发现并调用 Ginko，不覆盖已有非 Ginko 文件。</p>
          </div>
          <button
            type="button"
            class="shell-btn-ghost shell-btn-xs shrink-0"
            :disabled="loadingTargets || applyingSync"
            data-testid="refresh-router-skill-targets"
            @click="loadSyncTargets(false)"
          >
            {{ loadingTargets ? '探测中…' : '重新探测' }}
          </button>
        </div>

        <div v-if="syncTargets.length > 0" class="divide-y divide-border-subtle/75">
          <label
            v-for="target in syncTargets"
            :key="target.agentId"
            :class="
              cn(
                'flex items-start gap-2.5 py-2.5 first:pt-1 last:pb-1',
                target.status === 'conflict' ? 'opacity-70' : 'cursor-pointer',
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
                <span :class="cn('shell-badge', target.detected ? 'shell-badge-accent' : 'shell-badge-muted')">
                  {{ target.detected ? '已探测' : '未探测' }}
                </span>
                <span
                  :class="
                    cn(
                      'shell-badge',
                      target.status === 'synced'
                        ? 'shell-badge-success'
                        : target.status === 'conflict' || target.status === 'outdated'
                          ? 'shell-badge-warning'
                          : 'shell-badge-neutral',
                    )
                  "
                >
                  {{ targetStatusLabel(target.status) }}
                </span>
              </div>
              <div class="shell-settings-mono mt-0.5 truncate" :title="target.targetPath">
                {{ target.targetPath }}
              </div>
              <p v-if="target.status === 'conflict'" class="mt-0.5 text-2xs text-warning-ink">存在同名文件，已跳过</p>
            </div>
          </label>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span class="text-2xs text-text-muted">
            已选 {{ selectedAgentIds.length }} 项 · CLI：<code class="shell-settings-mono">ginko skill sync --yes</code>
          </span>
          <button
            type="button"
            class="shell-btn-primary shell-btn-sm shrink-0"
            :disabled="selectedAgentIds.length === 0 || applyingSync || loadingTargets"
            data-testid="apply-router-skill-sync"
            @click="applySync"
          >
            {{ applyingSync ? '写入中…' : '写入所选目录' }}
          </button>
        </div>
      </div>

      <!-- 技能分组清单：内置技能 + 已启用插件 -->
      <template v-if="skillGroups.length > 0">
        <div
          v-for="(group, groupIdx) in skillGroups"
          :key="group.key"
          :data-testid="`skill-group-${group.key}`"
          :class="cn(groupIdx > 0 && 'border-t border-border-subtle/75')"
        >
          <div class="flex items-center gap-2 border-b border-border-subtle/75 bg-well/40 px-4 py-2">
            <span class="text-2xs font-semibold text-text-secondary">{{ group.title }}</span>
            <span class="shell-badge shell-badge-muted shell-badge-code">{{ group.items.length }}</span>
          </div>

          <div>
            <div
              v-for="skill in group.items"
              :key="skill.id"
              class="shell-settings-row shell-settings-row-stack"
              :data-testid="`skill-item-${skill.id}`"
            >
              <div class="min-w-0">
                <div class="flex flex-wrap items-baseline justify-between gap-2">
                  <span class="shell-settings-label">{{ skill.name }}</span>
                  <span class="shell-settings-mono text-text-muted">{{ skill.id }}</span>
                </div>
                <p class="shell-settings-hint">{{ skill.whenToUse }}</p>
              </div>

              <div v-if="skill.samplePrompts.length > 0" class="flex flex-col gap-1.5">
                <div v-for="(prompt, idx) in skill.samplePrompts" :key="`${skill.id}-${idx}`" class="shell-code-well">
                  <span class="min-w-0 flex-1 text-xs text-text-primary">{{ prompt }}</span>
                  <button
                    type="button"
                    class="shell-btn shell-btn-xs shrink-0"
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
      </template>

      <div v-else class="shell-settings-empty-compact text-xs text-text-muted">暂无技能</div>
    </section>
  </div>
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
    groups.push({ key: 'builtin', title: '内置技能', items: builtin })
  }
  const sortedPkgIds = [...byPackage.keys()].sort((a, b) => a.localeCompare(b))
  for (const pkgId of sortedPkgIds) {
    const items = byPackage.get(pkgId) ?? []
    const label = packageNameById.value.get(pkgId) ?? pkgId
    groups.push({ key: `pkg-${pkgId}`, title: label, items })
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
      const extra = conflicts > 0 ? `，跳过 ${conflicts} 项` : ''
      store.pushNotice('info', `已写入 ${written} 个目录${extra}`)
    } else if (unchanged > 0) {
      store.pushNotice('info', `所选 ${unchanged} 个目录已是最新`)
    } else if (conflicts > 0) {
      store.pushNotice('info', `存在同名文件，已跳过 ${conflicts} 项`)
    }
  } finally {
    applyingSync.value = false
  }
}

async function copyPrompt(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    store.pushNotice('info', '已复制')
  } catch {
    store.pushNotice('error', '复制失败')
  }
}
</script>
