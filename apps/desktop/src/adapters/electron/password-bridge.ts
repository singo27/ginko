/**
 * 密码隔离世界桥：Electron `ipcMain` ↔ `WebFrameMain` 的结构化事件收发（零页面暴露、零 CDP）。
 *
 * 安全边界（security.md S1 / S2）：
 * - 上行绝不信任渲染器自报的 `origin` / `topLevel`，一律以主进程 `ipcEvent.senderFrame` 真实源覆盖并校验；
 * - 跨源嵌入子帧（祖先链存在不同源帧）禁止触发 `field-focus` 宿主浮层，防止跨源 UI 诱导（Clickjacking）；
 * - 下发 `fill` 明文指令前二次核验目标 `WebFrameMain` 当前真实源仍等于 `command.origin`，阻断跨源导航竞态。
 */
import { ipcMain, webContents, type IpcMainEvent, type WebFrameMain } from 'electron'
import { normalizeImportedCredentialOrigin } from '@ginko/browser-core'
import {
  PASSWORD_COMMAND_CHANNEL,
  PASSWORD_EVENT_CHANNEL,
  type PasswordPageCommand,
  type PasswordPageEvent,
} from '@ginko/desktop-contracts'

const MAX_IPC_USERNAME_CHARS = 2_048
const MAX_IPC_PASSWORD_CHARS = 8_192

export type PasswordBridgeHandler = (
  webContentsId: number,
  frameTreeNodeId: number | null,
  event: PasswordPageEvent,
) => void | Promise<void>

export type FrameOriginLike = {
  frameTreeNodeId?: number
  origin?: string
  url?: string
  parent?: FrameOriginLike | null
}

/** 从主进程 `WebFrameMain` 提取可信 HTTP(S) origin；`null`（沙箱不透明源）、`about:`、`file:` 等一律返回 null。 */
export function resolveTrustedFrameOrigin(frame: FrameOriginLike | null | undefined): string | null {
  if (frame === null || frame === undefined) return null
  const fromOrigin = typeof frame.origin === 'string' ? normalizeImportedCredentialOrigin(frame.origin) : null
  if (fromOrigin !== null) return fromOrigin
  return typeof frame.url === 'string' ? normalizeImportedCredentialOrigin(frame.url) : null
}

/** 判断子帧到顶层帧整条祖先链是否同源（顶层帧恒为 true）。 */
export function isSameOriginFrameAncestry(frame: FrameOriginLike | null | undefined, expectedOrigin: string): boolean {
  let cursor: FrameOriginLike | null | undefined = frame
  let depth = 0
  while (cursor !== null && cursor !== undefined && depth < 32) {
    if (resolveTrustedFrameOrigin(cursor) !== expectedOrigin) return false
    cursor = cursor.parent
    depth += 1
  }
  return depth > 0
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 校验渲染器上报的原始密码事件并以主进程可信帧元数据绑定（纯函数，可单测）。
 * 若渲染器自报 `origin` 与 `senderFrame` 真实源不一致，视为伪造或过期帧消息直接丢弃。
 */
export function normalizePasswordPageEvent(
  raw: unknown,
  frameInfo: {
    origin: string | null
    topLevel: boolean
    sameOriginAncestry: boolean
  },
): PasswordPageEvent | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const kind = obj['kind']
  if (kind === 'field-blur') {
    return { kind: 'field-blur' }
  }

  const trustedOrigin = frameInfo.origin
  if (trustedOrigin === null) return null

  if (typeof obj['origin'] !== 'string') return null
  const claimedOrigin = normalizeImportedCredentialOrigin(obj['origin'])
  if (claimedOrigin === null || claimedOrigin !== trustedOrigin) return null

  switch (kind) {
    case 'page-ready': {
      if (typeof obj['hasPasswordField'] !== 'boolean' || typeof obj['hasEmptyCredentials'] !== 'boolean') {
        return null
      }
      return {
        kind: 'page-ready',
        origin: trustedOrigin,
        topLevel: frameInfo.topLevel,
        hasPasswordField: obj['hasPasswordField'],
        hasEmptyCredentials: obj['hasEmptyCredentials'],
      }
    }
    case 'field-focus': {
      if (!frameInfo.topLevel && !frameInfo.sameOriginAncestry) return null
      const fieldKind = obj['fieldKind']
      if (fieldKind !== 'username' && fieldKind !== 'password') return null
      const rect = obj['anchorRect']
      if (rect === null || typeof rect !== 'object' || Array.isArray(rect)) return null
      const r = rect as Record<string, unknown>
      if (
        !isFiniteNumber(r['x']) ||
        !isFiniteNumber(r['y']) ||
        !isFiniteNonNegative(r['width']) ||
        !isFiniteNonNegative(r['height'])
      ) {
        return null
      }
      return {
        kind: 'field-focus',
        origin: trustedOrigin,
        topLevel: frameInfo.topLevel,
        fieldKind,
        anchorRect: {
          x: r['x'],
          y: r['y'],
          width: r['width'],
          height: r['height'],
        },
      }
    }
    case 'credentials-typed':
    case 'form-submitted': {
      const username = obj['username']
      const password = obj['password']
      if (typeof username !== 'string' || typeof password !== 'string') return null
      if (username.length > MAX_IPC_USERNAME_CHARS || password.length > MAX_IPC_PASSWORD_CHARS) return null
      return {
        kind,
        origin: trustedOrigin,
        username,
        password,
      }
    }
    case 'form-disappeared': {
      return {
        kind: 'form-disappeared',
        origin: trustedOrigin,
      }
    }
    default:
      return null
  }
}

/** 下发明文 `fill` 前二次核验目标帧当前源仍与凭据源一致，防止异步解密或弹窗期间发生跨源跳转。 */
export function canDeliverPasswordCommandToFrame(
  frame: FrameOriginLike | null | undefined,
  command: PasswordPageCommand,
): boolean {
  if (frame === null || frame === undefined) return false
  if (command.kind === 'set-enabled') return true
  const expectedOrigin = normalizeImportedCredentialOrigin(command.origin)
  if (expectedOrigin === null) return false
  return resolveTrustedFrameOrigin(frame) === expectedOrigin
}

function findFrameInSubtree(
  root: WebFrameMain | null | undefined,
  frameTreeNodeId: number | null,
): WebFrameMain | null {
  if (root === null || root === undefined) return null
  if (frameTreeNodeId === null) return root
  const queue: WebFrameMain[] = [root]
  while (queue.length > 0) {
    const current = queue.shift()!
    if (current.frameTreeNodeId === frameTreeNodeId) return current
    for (const child of current.frames ?? []) {
      queue.push(child)
    }
  }
  return null
}

export class PasswordBridge {
  private readonly listener: (event: IpcMainEvent, raw: unknown) => void
  private attached = false

  constructor(handler: PasswordBridgeHandler) {
    this.listener = (ipcEvent, raw) => {
      const senderId = ipcEvent.sender?.id
      if (typeof senderId !== 'number') return
      const senderFrame = ipcEvent.senderFrame
      if (senderFrame === null || senderFrame === undefined) return
      const mainFrame = ipcEvent.sender?.mainFrame
      const topLevel =
        mainFrame !== null &&
        mainFrame !== undefined &&
        (senderFrame === mainFrame || senderFrame.frameTreeNodeId === mainFrame.frameTreeNodeId)
      const trustedOrigin = resolveTrustedFrameOrigin(senderFrame)
      const sameOriginAncestry =
        trustedOrigin !== null && (topLevel || isSameOriginFrameAncestry(senderFrame, trustedOrigin))
      const normalized = normalizePasswordPageEvent(raw, {
        origin: trustedOrigin,
        topLevel,
        sameOriginAncestry,
      })
      if (normalized === null) return
      const frameId = typeof senderFrame.frameTreeNodeId === 'number' ? senderFrame.frameTreeNodeId : null
      void Promise.resolve(handler(senderId, frameId, normalized)).catch(() => {
        // 单个页面事件异常不得击穿主进程
      })
    }
  }

  start(): void {
    if (this.attached || typeof ipcMain?.on !== 'function') return
    ipcMain.on(PASSWORD_EVENT_CHANNEL, this.listener)
    this.attached = true
  }

  sendCommand(webContentsId: number, frameTreeNodeId: number | null, command: PasswordPageCommand): void {
    if (typeof webContents?.fromId !== 'function') return
    try {
      const target = webContents.fromId(webContentsId)
      if (target === undefined || target === null || target.isDestroyed()) return
      const frame = findFrameInSubtree(target.mainFrame, frameTreeNodeId)
      if (frame === null || !canDeliverPasswordCommandToFrame(frame, command)) return
      frame.send(PASSWORD_COMMAND_CHANNEL, command)
    } catch {
      // 目标帧已脱离或页面正在销毁时静默忽略
    }
  }

  dispose(): void {
    if (!this.attached || typeof ipcMain?.removeListener !== 'function') return
    ipcMain.removeListener(PASSWORD_EVENT_CHANNEL, this.listener)
    this.attached = false
  }
}
