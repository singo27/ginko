/**
 * SOCKS5 本地回环转发 `worker_threads` 独立入口（经 Vite 编译为 `dist/electron/socks5-loopback-worker.cjs`）。
 */
import { parentPort } from 'node:worker_threads'
import {
  closeSocks5LoopbackServer,
  sameSocks5Upstream,
  startSocks5LoopbackServer,
  type LiveSocks5Server,
  type Socks5Upstream,
} from './socks5-protocol.ts'

type EnsureMsg = {
  id: number
  type: 'ensure'
  profileId: string
  upstream: Socks5Upstream
  poolSize: number
  poolTtlMs: number
}
type CloseMsg = { id: number; type: 'close'; profileId: string }
type CloseAllMsg = { id: number; type: 'closeAll' }
type WorkerMsg = EnsureMsg | CloseMsg | CloseAllMsg

const live = new Map<string, LiveSocks5Server>()

async function handleEnsure(msg: EnsureMsg): Promise<{ localPort: number }> {
  const existing = live.get(msg.profileId)
  if (existing !== undefined && existing.server.listening && sameSocks5Upstream(existing.upstream, msg.upstream)) {
    return { localPort: existing.localPort }
  }
  if (existing !== undefined) {
    live.delete(msg.profileId)
    await closeSocks5LoopbackServer(existing)
  }
  const created = await startSocks5LoopbackServer(msg.upstream, msg.poolSize, msg.poolTtlMs)
  live.set(msg.profileId, created)
  return { localPort: created.localPort }
}

const port = parentPort
if (port !== null) {
  port.on('message', (msg: WorkerMsg) => {
    const replyOk = (data?: Record<string, unknown>) => port.postMessage({ id: msg.id, ok: true, ...(data ?? {}) })
    const replyErr = (err: unknown) =>
      port.postMessage({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) })
    if (msg.type === 'ensure') {
      handleEnsure(msg).then(replyOk, replyErr)
    } else if (msg.type === 'close') {
      const entry = live.get(msg.profileId)
      live.delete(msg.profileId)
      ;(entry !== undefined ? closeSocks5LoopbackServer(entry) : Promise.resolve()).then(() => replyOk(), replyErr)
    } else if (msg.type === 'closeAll') {
      const entries = [...live.values()]
      live.clear()
      Promise.all(entries.map((entry) => closeSocks5LoopbackServer(entry))).then(() => replyOk(), replyErr)
    }
  })
}
