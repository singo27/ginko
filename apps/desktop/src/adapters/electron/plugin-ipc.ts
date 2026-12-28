/**
 * `IPC_PLUGIN_*` 主进程窄桥处理器：按 `event.sender.id` 反查 `{ windowId, packageId }`，
 * 实施严格五类能力白名单、伴生工具冷启动就绪等待、文件选择器与 `PluginHostState` 构造。
 */
import { basename } from 'node:path'
import { dialog, type BrowserWindow, type IpcMain } from 'electron'
import {
  IPC_PLUGIN_INVOKE_CHANNEL,
  IPC_PLUGIN_PICK_FILE_CHANNEL,
  IPC_PLUGIN_STATE_CHANNEL,
  IPC_PLUGIN_TOGGLE_INBOX_CHANNEL,
  resolvePeerTrustPolicy,
  type ErrorPayloadView,
  type InstalledPackageView,
  type PeerPackageRuntimeView,
  type PluginFilePickOptions,
  type PluginFilePickResult,
  type PluginHostState,
  type PluginInvokeResult,
  type ShellSnapshot,
  type StorePackageDisplay,
} from '@ginko/desktop-contracts'

export const PLUGIN_COLD_START_WAIT_MS = 6_000
const PLUGIN_COLD_START_POLL_MS = 50

export type PluginSenderBinding = {
  readonly windowId: string
  readonly packageId: string
}

export type PluginIpcRuntimePort = {
  resolveSender(webContentsId: number): PluginSenderBinding | null
  snapshotFor(windowId: string): ShellSnapshot
  isCapabilityBound(capabilityId: string): boolean
  isPackageStarted(packageId: string): boolean
  invokeHuman(capabilityId: string, payload: unknown, windowId: string): Promise<PluginInvokeResult<unknown>>
  windowHandleFor(windowId: string): BrowserWindow | null
  showOpenDialog?: (
    window: BrowserWindow | null,
    options: Electron.OpenDialogOptions,
  ) => Promise<Electron.OpenDialogReturnValue>
  coldStartWaitMs?: number
}

function grantDenied(message: string, details?: Record<string, unknown>): { ok: false; error: ErrorPayloadView } {
  return {
    ok: false,
    error: {
      code: 'GRANT_DENIED',
      message,
      retryable: false,
      nextAction: 'use capabilities permitted for this plugin view',
      ...(details === undefined ? {} : { details }),
    },
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })
}

function resolveDisplayOf(snapshot: ShellSnapshot, packageId: string): StorePackageDisplay | null {
  const installed = snapshot.app.installedPackages?.find((item) => item.id === packageId)
  if (installed !== undefined) {
    return {
      name: installed.name,
      shortBadge: installed.shortBadge,
      accent: installed.accent,
      description: installed.description,
      category: installed.category,
      portals: installed.portals,
      scripts: installed.scripts,
    }
  }
  const fromCatalog = snapshot.app.packageStore?.catalog?.packages.find((item) => item.id === packageId)
  return fromCatalog?.display ?? null
}

function resolveActiveRoute(snapshot: ShellSnapshot, packageId: string): string | null {
  const mode = snapshot.window.viewMode
  if (mode.kind === 'workspace' && mode.packageId === packageId) {
    return mode.panel ?? null
  }
  if (mode.kind === 'data') {
    return mode.panel
  }
  if (mode.kind === 'app' && typeof mode.route === 'string' && mode.route.startsWith(`pkg:${packageId}`)) {
    const sub = mode.route.slice(`pkg:${packageId}`.length).replace(/^[:/]+/, '')
    return sub !== '' ? sub : null
  }
  return null
}

/**
 * 计算指向当前主工作台 `packageId` 且通过双向同意与 `trustPolicy` 校验的已启动伴生包列表。
 */
function resolveAuthorizedPeerInstalledPackages(snapshot: ShellSnapshot, packageId: string): InstalledPackageView[] {
  const startedSet = new Set(snapshot.app.startedPackageIds ?? [])
  if (!startedSet.has(packageId)) return []
  const installed = snapshot.app.installedPackages ?? []
  const target = installed.find((item) => item.id === packageId)
  const peerExports = target?.peerExports
  if (peerExports === undefined) return []

  const trustPolicy = resolvePeerTrustPolicy(peerExports)
  const exportedTools = new Set(peerExports.tools)
  const result: InstalledPackageView[] = []

  for (const candidate of installed) {
    if (candidate.id === packageId || !startedSet.has(candidate.id)) continue
    const peerAccess = candidate.peerAccess
    if (peerAccess === undefined || peerAccess.targetPackageId !== packageId) continue
    if (trustPolicy === 'official') {
      const candidateTrustMode = candidate.trustMode ?? (candidate.source === 'official-store' ? 'official' : undefined)
      if (candidateTrustMode !== 'official') continue
    }
    const hasToolOverlap = peerAccess.tools.some((tool) => exportedTools.has(tool))
    const sharesBindings = peerAccess.shareEntityBindings === true && peerExports.allowShareEntityBindings === true
    if (!hasToolOverlap && !sharesBindings) continue
    result.push(candidate)
  }
  return result
}

function buildPeerPackageRuntimeViews(snapshot: ShellSnapshot, packageId: string): PeerPackageRuntimeView[] {
  const peers = resolveAuthorizedPeerInstalledPackages(snapshot, packageId)
  return peers.map((peer) => ({
    packageId: peer.id,
    display: {
      ...(peer.name !== '' ? { name: peer.name } : {}),
      ...(peer.shortBadge !== '' ? { shortBadge: peer.shortBadge } : {}),
      portals: peer.portals,
    },
    origins: peer.origins,
    platforms: peer.platforms ?? [],
    companion: snapshot.app.companionStates?.find((item) => item.packageId === peer.id) ?? null,
  }))
}

/** 从窗口 `ShellSnapshot` 投影指定插件的 `PluginHostState`。 */
export function buildPluginHostState(snapshot: ShellSnapshot, packageId: string): PluginHostState {
  const activeSession = snapshot.sessions.find((item) => item.id === snapshot.window.activeSessionId)
  const companion = snapshot.app.companionStates?.find((item) => item.packageId === packageId) ?? null
  return {
    packageId,
    theme: snapshot.app.effectiveTheme,
    identityColor: activeSession?.color ?? 'crimson',
    inboxCount: snapshot.window.inboxCount ?? 0,
    inboxOpen: snapshot.window.surfaces.some((surface) => surface.content.key === 'inbox'),
    sessions: snapshot.sessions.map((item) => ({
      id: item.id,
      name: item.name,
      color: item.color,
      platform: item.platform,
      health: item.health,
    })),
    display: resolveDisplayOf(snapshot, packageId),
    companion,
    peerPackages: buildPeerPackageRuntimeViews(snapshot, packageId),
    activeRoute: resolveActiveRoute(snapshot, packageId),
  }
}

function allowedOriginsForPackage(snapshot: ShellSnapshot, packageId: string): Set<string> {
  const origins = new Set<string>()
  const installed = snapshot.app.installedPackages?.find((item) => item.id === packageId)
  if (installed !== undefined) {
    // BR-PLG2：本地已安装包严格以已安装 manifest.origins 为准，绝不并入远端 catalog 最新版 origins。
    for (const origin of installed.origins ?? []) {
      origins.add(origin.toLowerCase())
    }
    // 0033 §3.2：合并指向本主包且已启动的授权关联伴生包 manifest.origins（停包/未授权自动排除）。
    for (const peer of resolveAuthorizedPeerInstalledPackages(snapshot, packageId)) {
      for (const origin of peer.origins ?? []) {
        origins.add(origin.toLowerCase())
      }
    }
    return origins
  }
  const storeEntry = snapshot.app.packageStore?.catalog?.packages.find((item) => item.id === packageId)
  const latestVer = storeEntry?.versions.find((v) => v.version === storeEntry.latest) ?? storeEntry?.versions[0]
  for (const origin of latestVer?.summary.origins ?? []) {
    origins.add(origin.toLowerCase())
  }
  return origins
}

/**
 * 若该包的伴生进程刚启动（尚未完成首次 `reportState` 工具注册），有界等待最多 `6_000ms` 消除冷启竞态。
 */
async function waitDynamicCapabilityReady(
  port: PluginIpcRuntimePort,
  windowId: string,
  packageId: string,
  capabilityId: string,
): Promise<void> {
  if (port.isCapabilityBound(capabilityId)) return
  if (!port.isPackageStarted(packageId)) return
  const budgetMs = port.coldStartWaitMs ?? PLUGIN_COLD_START_WAIT_MS
  const deadline = Date.now() + budgetMs
  while (Date.now() < deadline) {
    if (port.isCapabilityBound(capabilityId)) return
    const snap = port.snapshotFor(windowId)
    const comp = snap.app.companionStates?.find((item) => item.packageId === packageId)
    if (comp !== undefined) {
      if (comp.processState === 'degraded' || comp.processState === 'stopped') return
      // 已完成过首次心跳上报仍未注册该工具 → 非冷启动竞态，立即放行交由 ControlGate 返回 NOT_FOUND
      if (comp.heartbeatAt !== undefined) return
    }
    await sleep(PLUGIN_COLD_START_POLL_MS)
  }
}

const SAFE_BROWSER_CAPABILITIES = new Set([
  'session_list',
  'session_switch',
  'session_create',
  'proxy_profile_list',
  'tab_list',
  'tab_close',
  'page_wait',
  'ui_setViewMode',
])

const PLATFORM_PRIMITIVES = new Set(['platform_identityProbe', 'platform_signedFetch', 'platform_downloadFile'])

/** 执行插件视图发起的窄白名单能力调用。 */
export async function handlePluginInvoke(
  port: PluginIpcRuntimePort,
  binding: PluginSenderBinding,
  capability: unknown,
  rawPayload: unknown,
): Promise<PluginInvokeResult<unknown>> {
  if (typeof capability !== 'string' || capability.trim() === '') {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: '缺少能力名', retryable: false, nextAction: 'pass capability name' },
    }
  }
  const input = isPlainRecord(rawPayload) ? { ...rawPayload } : {}
  const { windowId, packageId } = binding

  // BR-PLG2：已停用插件视图不得继续通过窄桥调用任何宿主能力或平台原语。
  if (typeof port.isPackageStarted === 'function' && !port.isPackageStarted(packageId)) {
    return grantDenied(`插件 ${packageId} 未启动，拒绝调用能力：${capability}`, { packageId, capability })
  }

  // 1) `${packageId}_*` 动态能力（含冷启动就绪等待）
  const dynamicPrefix = `${packageId}_`
  if (capability.startsWith(dynamicPrefix) && capability.length > dynamicPrefix.length) {
    await waitDynamicCapabilityReady(port, windowId, packageId, capability)
    return port.invokeHuman(capability, input, windowId)
  }

  // 2) 声明式平台三原语：强制锁定 input.packageId === packageId
  if (PLATFORM_PRIMITIVES.has(capability)) {
    if (input['packageId'] !== packageId) {
      return grantDenied(`插件 ${packageId} 仅允许以自身 packageId 调用 ${capability}`, {
        expectedPackageId: packageId,
      })
    }
    return port.invokeHuman(capability, input, windowId)
  }

  // 3) 伴生进程控制与状态查询：允许本包及其已启动且经双向授权的关联伴生包（仍严格 human-only）
  if (capability === 'rpa_companion_control') {
    const companionId = typeof input['companionId'] === 'string' ? input['companionId'] : ''
    const snap = port.snapshotFor(windowId)
    const allowedPkgIds = new Set<string>([
      packageId,
      ...resolveAuthorizedPeerInstalledPackages(snap, packageId).map((p) => p.id),
    ])
    const comp = snap.app.companionStates?.find((item) => item.companionId === companionId)
    if (
      comp === undefined ||
      !allowedPkgIds.has(comp.packageId) ||
      (comp.packageId !== packageId &&
        typeof port.isPackageStarted === 'function' &&
        !port.isPackageStarted(comp.packageId))
    ) {
      return grantDenied(`插件 ${packageId} 无权控制伴生进程：${companionId}`)
    }
    return port.invokeHuman(capability, input, windowId)
  }
  if (capability === 'rpa_companion_status') {
    const companionId = typeof input['companionId'] === 'string' ? input['companionId'] : undefined
    const snap = port.snapshotFor(windowId)
    const allowedPkgIds = new Set<string>([
      packageId,
      ...resolveAuthorizedPeerInstalledPackages(snap, packageId).map((p) => p.id),
    ])
    if (companionId !== undefined) {
      const comp = snap.app.companionStates?.find((item) => item.companionId === companionId)
      if (
        comp === undefined ||
        !allowedPkgIds.has(comp.packageId) ||
        (comp.packageId !== packageId &&
          typeof port.isPackageStarted === 'function' &&
          !port.isPackageStarted(comp.packageId))
      ) {
        return grantDenied(`插件 ${packageId} 无权查询伴生进程：${companionId}`)
      }
      return port.invokeHuman(capability, input, windowId)
    }
    const res = await port.invokeHuman(capability, {}, windowId)
    if (!res.ok || !isPlainRecord(res.data) || !Array.isArray(res.data['companions'])) return res
    return {
      ok: true,
      data: {
        companions: (res.data['companions'] as Array<{ packageId?: string }>).filter(
          (item) => typeof item.packageId === 'string' && allowedPkgIds.has(item.packageId),
        ),
      },
    }
  }

  // 4) `tab_open`：校验 url origin 属于该包已安装 manifest 的 origins 白名单；activate === true 时自动切回 browse
  if (capability === 'tab_open') {
    const rawUrl = typeof input['url'] === 'string' ? input['url'].trim() : ''
    let origin = ''
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origin = parsed.origin.toLowerCase()
      }
    } catch {
      origin = ''
    }
    const allowedOrigins = allowedOriginsForPackage(port.snapshotFor(windowId), packageId)
    if (origin === '' || !allowedOrigins.has(origin)) {
      return grantDenied(`插件 ${packageId} 打开标签的 URL 不在包声明的 origins 白名单中`, {
        url: rawUrl,
      })
    }
    const opened = await port.invokeHuman('tab_open', input, windowId)
    if (opened.ok && input['activate'] === true) {
      await port.invokeHuman('ui_setViewMode', { mode: { kind: 'browse' } }, windowId)
    }
    return opened
  }

  // 5) 其余安全浏览器联动能力
  if (SAFE_BROWSER_CAPABILITIES.has(capability)) {
    return port.invokeHuman(capability, input, windowId)
  }

  return grantDenied(`插件 ${packageId} 无权调用能力：${capability}`, { capability })
}

/** 处理插件视图文件选择请求（默认过滤 `['csv', 'xlsx']`）。 */
export async function handlePluginPickFile(
  port: PluginIpcRuntimePort,
  binding: PluginSenderBinding,
  rawOptions: unknown,
): Promise<PluginFilePickResult> {
  const opts = isPlainRecord(rawOptions) ? (rawOptions as PluginFilePickOptions) : {}
  const rawExts = Array.isArray(opts.extensions) ? opts.extensions : ['csv', 'xlsx']
  const extensions = rawExts
    .filter((ext): ext is string => typeof ext === 'string')
    .map((ext) => ext.trim().replace(/^\.+/, '').toLowerCase())
    .filter((ext) => /^[a-z0-9]{1,16}$/.test(ext))
  const finalExts = extensions.length > 0 ? extensions : ['csv', 'xlsx']
  const dialogOptions: Electron.OpenDialogOptions = {
    title: typeof opts.title === 'string' && opts.title.trim() !== '' ? opts.title.trim().slice(0, 120) : '选择文件',
    properties: ['openFile'],
    filters: [{ name: `支持的文件 (${finalExts.join(', ')})`, extensions: finalExts }],
  }
  const win = port.windowHandleFor(binding.windowId)
  const openFn =
    port.showOpenDialog ??
    ((targetWin, options) =>
      targetWin === null ? dialog.showOpenDialog(options) : dialog.showOpenDialog(targetWin, options))
  const result = await openFn(win, dialogOptions)
  const picked = result.filePaths[0]
  if (result.canceled || picked === undefined || picked === '') {
    return { canceled: true }
  }
  return { canceled: false, path: picked, name: basename(picked) }
}

/** 切换当前窗口的全局收件箱 `inbox` 浮层。 */
export async function handlePluginToggleInbox(port: PluginIpcRuntimePort, binding: PluginSenderBinding): Promise<void> {
  const snap = port.snapshotFor(binding.windowId)
  const existing = snap.window.surfaces.find((surface) => surface.content.key === 'inbox')
  if (existing !== undefined) {
    await port.invokeHuman('ui_closeSurface', { surfaceId: existing.surfaceId }, binding.windowId)
    return
  }
  await port.invokeHuman(
    'ui_openSurface',
    {
      surface: {
        band: 'float',
        geometry: { kind: 'floating', dock: 'top-right' },
        content: { key: 'inbox' },
      },
    },
    binding.windowId,
  )
}

/** 在 `ipcMain` 上注册 4 条插件窄桥通道，未知 sender 一律拒绝。 */
export function registerPluginIpcHandlers(ipc: IpcMain, getPort: () => PluginIpcRuntimePort | null): void {
  const requireBinding = (senderId: number): { port: PluginIpcRuntimePort; binding: PluginSenderBinding } => {
    const port = getPort()
    const binding = port?.resolveSender(senderId) ?? null
    if (port === null || binding === null) {
      throw new Error('调用来源不是已知插件视图')
    }
    return { port, binding }
  }

  ipc.handle(IPC_PLUGIN_STATE_CHANNEL, (event) => {
    const { port, binding } = requireBinding(event.sender.id)
    return buildPluginHostState(port.snapshotFor(binding.windowId), binding.packageId)
  })

  ipc.handle(IPC_PLUGIN_INVOKE_CHANNEL, async (event, capability: unknown, rawPayload: unknown) => {
    const port = getPort()
    const binding = port?.resolveSender(event.sender.id) ?? null
    if (port === null || binding === null) {
      return grantDenied('调用来源不是已知插件视图')
    }
    return handlePluginInvoke(port, binding, capability, rawPayload)
  })

  ipc.handle(IPC_PLUGIN_PICK_FILE_CHANNEL, async (event, rawOptions: unknown) => {
    const { port, binding } = requireBinding(event.sender.id)
    return handlePluginPickFile(port, binding, rawOptions)
  })

  ipc.handle(IPC_PLUGIN_TOGGLE_INBOX_CHANNEL, async (event) => {
    const { port, binding } = requireBinding(event.sender.id)
    await handlePluginToggleInbox(port, binding)
  })
}
