/**
 * Agent 配对与接入工作区的共享状态（0025：一站式内置接入页 + AI 自主接入提示词 + 端口自定义）。
 *
 * 安全红线：明文令牌仅驻留向导瞬态内存 `createdPairing`，关闭/完成/离开分栏即清零，绝不二次回显。
 */
import { computed, reactive, ref } from 'vue'
import type { CliPathStatus, McpHttpRuntimeStatus } from '@ginko/desktop-contracts'
import { useShellStore } from '../store'
import { registerShellComposableReset } from './reset'

export type Pairing = {
  clientId: string
  displayName: string
  harnessKind: string
  createdAt: number
  lastSeenAt: number | null
  revokedAt: number | null
}
type HarnessKind = 'claude-code' | 'codex' | 'cursor' | 'generic'

const pairings = ref<Pairing[]>([])
const pairingForm = reactive<{ displayName: string; harnessKind: HarnessKind }>({
  displayName: '',
  harnessKind: 'generic',
})
const createdPairing = ref<{ clientId: string; displayName: string; token: string } | null>(null)
const cliStatus = ref<CliPathStatus | null>(null)
let loaded = false

registerShellComposableReset(() => {
  pairings.value = []
  pairingForm.displayName = ''
  pairingForm.harnessKind = 'generic'
  createdPairing.value = null
  cliStatus.value = null
  loaded = false
})

/**
 * 生成安全的 AI 接入验证指令（严禁将明文 Bearer 令牌写入聊天上下文！）。
 * 凭据写入改由本地 `ginko mcp setup <agent> --yes` 或独立一次复制令牌按钮完成。
 */
export function buildAiSetupPrompt(url: string, agentKind: string = 'claude-code'): string {
  const agent =
    agentKind === 'claude-code' || agentKind === 'codex' || agentKind === 'cursor' || agentKind === 'antigravity'
      ? agentKind
      : '<claude-code|codex|cursor|antigravity>'
  return [
    '我已在本机使用 `ginko mcp setup` 配置好 Ginko 浏览器的本地 MCP 服务（为保护安全，配对令牌未粘贴在聊天记录中）：',
    '',
    '- 服务名称：ginko',
    '- 传输协议：Streamable HTTP',
    `- 本机 URL：${url}`,
    `- 本地自动写入命令参考：\`GINKO_PAIRING_TOKEN="<刚复制的一次性令牌>" ginko mcp setup ${agent} --yes\``,
    '',
    '请直接完成首轮接入自检：',
    '1. 立即调用一次 `ginko_overview`（恒放行只读），汇报你看到的身份列表、授权状态与已启用插件技能；',
    '2. 若尚未发现 `ginko` 工具，请提示我执行上述本地 `ginko mcp setup` 命令并重启客户端后再试；',
    '3. 结合我的当前环境给出 **3 条马上就能直接发给你的现成指令示例**。',
    '',
    '安全提示：配对令牌仅作用于本机 127.0.0.1 回环地址且绝不进入聊天上下文，可随时在 Ginko「设置 → Agent 配对与授权」中吊销。',
  ].join('\n')
}

export function usePairing() {
  const store = useShellStore()

  const mcpHttpUrl = computed(
    () => store.snapshot?.app.mcpHttp?.url || store.snapshot?.app.mcpHttpUrl || store.overlayMcpHttpUrl || '',
  )
  const mcpHttp = computed<McpHttpRuntimeStatus>(() => {
    const raw = store.snapshot?.app.mcpHttp
    if (raw !== undefined) return raw
    const url = mcpHttpUrl.value
    const match = /:(\d+)\/mcp$/.exec(url)
    const parsedPort = match !== null ? Number.parseInt(match[1] ?? '', 10) : null
    return {
      enabled: url !== '',
      url,
      configuredPort: parsedPort ?? 47_821,
      actualPort: parsedPort,
      portFallback: false,
      disabledByEnv: url === '',
      overriddenByEnv: false,
    }
  })
  const mcpHttpEnabled = computed(() => mcpHttp.value.enabled && mcpHttpUrl.value !== '')
  const activeMcpClientIds = computed<readonly string[]>(() => store.snapshot?.app.activeMcpClientIds ?? [])
  const mcpSocketPath = computed(() => store.snapshot?.app.mcpSocketPath ?? '')
  const mcpBridgePath = computed(() => store.snapshot?.app.mcpBridgePath ?? '')

  const aiSetupPrompt = computed(() => {
    const pairing = createdPairing.value
    if (pairing === null || !mcpHttpEnabled.value) return ''
    return buildAiSetupPrompt(mcpHttpUrl.value, pairingForm.harnessKind)
  })

  const pairingConfigJson = computed(() => {
    const pairing = createdPairing.value
    if (pairing === null || !mcpHttpEnabled.value) return ''
    return JSON.stringify(
      {
        mcpServers: {
          ginko: {
            url: mcpHttpUrl.value,
            headers: {
              Authorization: `Bearer ${pairing.token}`,
            },
          },
        },
      },
      null,
      2,
    )
  })

  const stdioConfigJson = computed(() => {
    const pairing = createdPairing.value
    if (pairing === null) return ''
    if (cliStatus.value?.installed === true && cliStatus.value.inPath) {
      return JSON.stringify(
        {
          mcpServers: {
            ginko: {
              command: 'ginko',
              args: ['mcp'],
              env: {
                GINKO_PAIRING_TOKEN: pairing.token,
              },
            },
          },
        },
        null,
        2,
      )
    }
    return JSON.stringify(
      {
        mcpServers: {
          ginko: {
            command: 'node',
            args: [mcpBridgePath.value || '<Ginko>/dist/mcp/ginko-mcp.cjs'],
            env: {
              GINKO_PAIRING_TOKEN: pairing.token,
              ...(mcpSocketPath.value !== '' ? { GINKO_MCP_SOCKET: mcpSocketPath.value } : {}),
            },
          },
        },
      },
      null,
      2,
    )
  })

  function isClientConnected(clientId: string): boolean {
    return activeMcpClientIds.value.includes(clientId)
  }

  const isCreatedClientConnected = computed(() => {
    const pairing = createdPairing.value
    if (pairing === null) return false
    if (activeMcpClientIds.value.includes(pairing.clientId)) return true
    const record = pairings.value.find((item) => item.clientId === pairing.clientId)
    return record?.lastSeenAt !== null && record?.lastSeenAt !== undefined
  })

  async function loadPairings(): Promise<void> {
    const result = await store.invoke('pairing_list', {})
    pairings.value = result?.pairings ?? []
    loaded = true
  }

  async function ensureLoaded(): Promise<void> {
    if (loaded) return
    await loadPairings()
  }

  function clearCreatedPairing(): void {
    createdPairing.value = null
    pairingForm.displayName = ''
    pairingForm.harnessKind = 'generic'
  }

  async function createPairing(): Promise<{ clientId: string; displayName: string; token: string } | null> {
    const displayName = pairingForm.displayName.trim() === '' ? '通用 MCP 接入' : pairingForm.displayName.trim()
    const result = await store.invoke('pairing_create', {
      displayName,
      harnessKind: pairingForm.harnessKind,
    })
    if (result === null) return null
    const created = {
      clientId: result.clientId,
      displayName,
      token: result.token,
    }
    createdPairing.value = created
    await loadPairings()
    return created
  }

  async function revokePairing(clientId: string): Promise<void> {
    await store.invoke('pairing_revoke', { clientId })
    if (createdPairing.value?.clientId === clientId) clearCreatedPairing()
    await loadPairings()
  }

  async function deletePairing(clientId: string): Promise<void> {
    await store.invoke('pairing_delete', { clientId })
    await loadPairings()
  }

  async function deleteRevokedPairings(clientIds: readonly string[]): Promise<number> {
    let deleted = 0
    for (const clientId of clientIds) {
      const result = await store.invoke('pairing_delete', { clientId })
      if (result !== null) deleted += 1
    }
    await loadPairings()
    if (deleted > 0) store.pushNotice('info', `已清空 ${deleted} 条已吊销凭据`)
    return deleted
  }

  async function updateMcpHttpPort(port: number): Promise<boolean> {
    const result = await store.invoke('mcp_setHttpPort', { port })
    if (result === null) return false
    store.pushNotice('info', `本机 MCP 监听端口已切换至 ${result.mcpHttp.actualPort ?? port}`)
    return true
  }

  async function loadCliStatus(): Promise<void> {
    const result = await store.invoke('cli_status', {})
    if (result !== null) cliStatus.value = result.cli
  }

  async function installCliToPath(): Promise<boolean> {
    const result = await store.invoke('cli_installPath', {})
    if (result === null) return false
    cliStatus.value = result.cli
    store.pushNotice('info', `已安装 ginko 命令至 ${result.cli.targetPath}`)
    return true
  }

  async function uninstallCliFromPath(): Promise<boolean> {
    const result = await store.invoke('cli_uninstallPath', {})
    if (result === null) return false
    cliStatus.value = result.cli
    store.pushNotice('info', '已卸载 ginko 命令行工具')
    return true
  }

  async function copyText(text: string, okMsg: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
      store.pushNotice('info', okMsg)
    } catch {
      store.pushNotice('error', '复制失败：请手动选择上方文本')
    }
  }

  async function copyAiSetupPrompt(): Promise<void> {
    if (aiSetupPrompt.value === '') return
    await copyText(aiSetupPrompt.value, 'AI 接入指令已复制到剪贴板，直接粘贴发给你的 AI 即可')
  }

  async function copyPairingConfig(): Promise<void> {
    if (pairingConfigJson.value === '') return
    await copyText(pairingConfigJson.value, 'MCP JSON 配置已复制到剪贴板')
  }

  async function copyStdioConfig(): Promise<void> {
    if (stdioConfigJson.value === '') return
    await copyText(stdioConfigJson.value, 'stdio 兼容配置已复制到剪贴板')
  }

  async function copyMcpUrl(): Promise<void> {
    if (mcpHttpUrl.value === '') return
    await copyText(mcpHttpUrl.value, 'MCP 接入地址已复制到剪贴板')
  }

  async function copyPairingToken(): Promise<void> {
    if (createdPairing.value === null) return
    await copyText(createdPairing.value.token, 'Bearer 令牌已复制到剪贴板')
  }

  async function copyCliPathHint(): Promise<void> {
    if (!cliStatus.value?.pathHint) return
    await copyText(cliStatus.value.pathHint, 'PATH 配置命令已复制到剪贴板')
  }

  return {
    pairings,
    pairingForm,
    createdPairing,
    cliStatus,
    mcpHttp,
    mcpHttpEnabled,
    mcpHttpUrl,
    activeMcpClientIds,
    aiSetupPrompt,
    pairingConfigJson,
    stdioConfigJson,
    isClientConnected,
    isCreatedClientConnected,
    loadPairings,
    ensureLoaded,
    loadCliStatus,
    installCliToPath,
    uninstallCliFromPath,
    clearCreatedPairing,
    createPairing,
    revokePairing,
    deletePairing,
    deleteRevokedPairings,
    updateMcpHttpPort,
    copyAiSetupPrompt,
    copyPairingConfig,
    copyStdioConfig,
    copyMcpUrl,
    copyPairingToken,
    copyCliPathHint,
  }
}
