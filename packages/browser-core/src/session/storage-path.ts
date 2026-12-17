/**
 * 会话分区物理路径校验（唯一真源）。
 *
 * 背景（`decisions/0028`、session-model §3.2）：Electron 的 `persist:` 分区名会被小写化与
 * `EscapePath`，磁盘路径不能靠字符串推导；必须用 `session.fromPath()` 并以
 * `ses.getStoragePath()` 实值写库。删除流程绝不允许对「未通过校验的路径」执行 `fs.rmSync`
 * ——`{ force: true }` 对拼错的路径会静默成功，造成验收假绿。
 *
 * 校验规则（启动清理与在线删除共用）：
 *  1. 绝对路径（兼容 Windows 盘符）；
 *  2. 位于 `<sessionData>/Partitions/session/` 之下；
 *  3. 末段严格等于小写 `session_id`；
 *  4. 不含 `..`、空段等路径穿越成分。
 */
import { GinkoError } from '../errors'

export type StoragePathCheck = {
  valid: boolean
  /** 不合法原因（用于告警与审计，不对外暴露给客户端）。 */
  reason?: string
  /** 规范化后的绝对路径。 */
  normalized?: string
}

/** 跨平台绝对路径判定（POSIX / Windows 盘符 / UNC）。 */
export function isAbsoluteStoragePath(input: string): boolean {
  if (typeof input !== 'string' || input.trim() === '') return false
  if (input.startsWith('/')) return true
  if (/^[a-zA-Z]:[\\/]/.test(input)) return true
  if (/^\\\\[^\\]+\\/.test(input)) return true
  return false
}

function segmentsOf(input: string): string[] {
  return input.split(/[\\/]+/).filter((segment) => segment !== '')
}

/**
 * 校验会话分区路径。
 *
 * @param storagePath `ses.getStoragePath()` 实值
 * @param sessionId 会话 id（必须为小写合法 id）
 * @param sessionDataDir 可选的 `<sessionData>` 根目录；传入时强制路径位于
 *   `<sessionData>/Partitions/session/` 之下
 */
export function checkSessionStoragePath(
  storagePath: string,
  sessionId: string,
  sessionDataDir?: string,
): StoragePathCheck {
  if (!isAbsoluteStoragePath(storagePath)) {
    return { valid: false, reason: 'storage_path 必须是绝对路径' }
  }
  const segments = segmentsOf(storagePath)
  if (segments.length < 4) {
    return { valid: false, reason: 'storage_path 层级过浅，不像 Chromium 分区目录' }
  }
  const last = segments[segments.length - 1]
  if (last !== sessionId) {
    return { valid: false, reason: `storage_path 末段 ${String(last)} 不等于 sessionId` }
  }
  if (segments.includes('..') || segments.includes('.')) {
    return { valid: false, reason: 'storage_path 含路径穿越成分' }
  }
  const partitionsIndex = segments.lastIndexOf('Partitions')
  const sessionIndex = segments.lastIndexOf('session')
  if (partitionsIndex < 0 || sessionIndex !== partitionsIndex + 1 || sessionIndex !== segments.length - 2) {
    return { valid: false, reason: 'storage_path 必须直接位于 Partitions/session/<id> 之下' }
  }
  if (sessionDataDir !== undefined) {
    const baseSegments = segmentsOf(sessionDataDir)
    if (baseSegments.length === 0) {
      return { valid: false, reason: 'sessionDataDir 不是合法目录' }
    }
    const prefix = [...baseSegments, 'Partitions', 'session']
    if (segments.length !== prefix.length + 1) {
      return { valid: false, reason: 'storage_path 与 <sessionData>/Partitions/session/<id> 不匹配' }
    }
    for (let i = 0; i < prefix.length; i += 1) {
      if (segments[i] !== prefix[i]) {
        return { valid: false, reason: 'storage_path 不在当前 sessionData 目录下' }
      }
    }
  }
  return { valid: true, normalized: storagePath }
}

/** 断言校验通过，否则抛 `INVALID_INPUT`（创建会话时使用）。 */
export function assertSessionStoragePath(storagePath: string, sessionId: string, sessionDataDir?: string): string {
  const result = checkSessionStoragePath(storagePath, sessionId, sessionDataDir)
  if (!result.valid) {
    throw new GinkoError('INVALID_INPUT', `非法会话分区路径：${result.reason ?? storagePath}`, {
      reason: result.reason,
    })
  }
  return storagePath
}
