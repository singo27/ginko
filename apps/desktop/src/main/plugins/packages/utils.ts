/** 包 loader 内部小工具：避免 `loader.ts` / `content.ts` / `registry.ts` 复制同一段文件系统与形状判定。 */
import { closeSync, constants, openSync, readFileSync } from 'node:fs'
import { open } from 'node:fs/promises'

export function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `O_NOFOLLOW` 在非 POSIX 平台可能不存在；缺省退化为普通只读打开（移动端 / Windows 不属发布面）。 */
const NO_FOLLOW: number = constants.O_NOFOLLOW ?? 0

/**
 * 不跟随符号链接的只读打开标志。
 *
 * 包目录已先做 `lstat` 安全树校验（禁止任何符号链接），这里的 `O_NOFOLLOW` 是读取层的第二道
 * 防线：即使校验与读取之间被并发替换成符号链接，`open` 也会以 `ELOOP` 失败而不是读到包外文件
 * （安全树 + `O_NOFOLLOW` 双防线）。
 */
const READ_ONLY_NO_FOLLOW: number = constants.O_RDONLY | NO_FOLLOW

/** 异步读取一个文件，且不跟随符号链接。调用方负责把错误映射为包错误码。 */
export async function readFileNoFollow(filePath: string): Promise<Buffer> {
  const handle = await open(filePath, READ_ONLY_NO_FOLLOW)
  try {
    return await handle.readFile()
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** 同步版本（哈希遍历使用）；同样不跟随符号链接。调用方负责错误映射。 */
export function readFileNoFollowSync(filePath: string): Buffer {
  const descriptor = openSync(filePath, READ_ONLY_NO_FOLLOW)
  try {
    return readFileSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}
