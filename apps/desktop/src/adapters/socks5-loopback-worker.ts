/**
 * SOCKS5 回环代理独立 `worker_threads` 卸载实现（见 `docs/design/01-browser/session-model.md` §3.1）：
 * - 全部 TCP 监听、RFC 1929 上游认证、PreAuthPool 与双向 socket 流量转发运行在独立 Node 工作线程，
 *   彻底脱离 Electron 主线程事件循环与主堆 GC；
 * - 自包含 inline worker 脚本（仅依赖 `node:net` / `node:worker_threads`，兼容单文件 `main.cjs`）；
 * - 懒启动、线程异常退出自动清理失效句柄并在下次 `ensure` 时重建、`closeAll()` 回收全部监听端口与线程。
 */
import { Worker } from 'node:worker_threads'
import { GinkoError } from '@ginko/browser-core'

const LOOPBACK_HOST = '127.0.0.1' as const
const DEFAULT_PREAUTH_IDLE_TTL_MS = 15_000
const DEFAULT_RPC_TIMEOUT_MS = 10_000

type WorkerSocks5Upstream = {
  host: string
  port: number
  username: string
  password: string
}

type WorkerSocks5Handle = {
  readonly profileId: string
  readonly localHost: typeof LOOPBACK_HOST
  readonly localPort: number
  readonly proxyRules: string
  readonly listening: boolean
  close(): Promise<void>
}

type WorkerSocks5Registry = {
  ensure(profileId: string, upstream: WorkerSocks5Upstream): Promise<WorkerSocks5Handle>
  get(profileId: string): WorkerSocks5Handle | undefined
  close(profileId: string): Promise<void>
  closeAll(): Promise<void>
}

type WorkerSocks5Options = {
  preauthPoolSize?: number
  preauthIdleTtlMs?: number
  rpcTimeoutMs?: number
}

const INLINE_SOCKS5_WORKER_SOURCE = `
'use strict';
const { createConnection, createServer } = require('node:net');
const { parentPort } = require('node:worker_threads');

const LOOPBACK_HOST = '127.0.0.1';
const HANDSHAKE_TIMEOUT_MS = 8000;
const METHOD_NO_AUTH = 0x00;
const METHOD_USERPASS = 0x02;
const ATYP_IPV4 = 0x01;
const ATYP_DOMAIN = 0x03;
const ATYP_IPV6 = 0x04;

function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address === '') return false;
  if (address.startsWith('::ffff:')) return isLoopbackAddress(address.slice(7));
  if (address === '::1' || address === 'localhost') return true;
  const parts = address.split('.');
  if (parts.length !== 4 || parts[0] !== '127') return false;
  return parts.every((part) => {
    if (!/^\\d{1,3}$/.test(part)) return false;
    const v = Number(part);
    return v >= 0 && v <= 255;
  });
}

function sameUpstream(a, b) {
  return a.host === b.host && a.port === b.port && a.username === b.username && a.password === b.password;
}

class ByteReader {
  constructor(socket, timeoutMs) {
    this.chunks = [];
    this.headOffset = 0;
    this.totalBytes = 0;
    this.wait = null;
    const onData = (chunk) => {
      if (chunk.length === 0) return;
      this.chunks.push(chunk);
      this.totalBytes += chunk.length;
      this.flush();
    };
    const onFail = (error) => {
      if (this.wait !== null) {
        const w = this.wait;
        this.wait = null;
        w.err(error || new Error('socket_closed'));
      }
    };
    const timer = setTimeout(() => {
      onFail(new Error('socks_handshake_timeout'));
      socket.destroy();
    }, timeoutMs);
    if (timer.unref) timer.unref();
    const onClose = () => onFail();
    socket.on('data', onData);
    socket.on('error', onFail);
    socket.on('close', onClose);
    this.detach = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onFail);
      socket.off('close', onClose);
    };
  }
  leftover() {
    if (this.totalBytes === 0) return Buffer.alloc(0);
    return this.consume(this.totalBytes);
  }
  read(n) {
    return new Promise((ok, err) => {
      this.wait = { n, ok, err };
      this.flush();
    });
  }
  consume(n) {
    const first = this.chunks[0];
    const avail = first.length - this.headOffset;
    if (avail >= n) {
      const slice = first.subarray(this.headOffset, this.headOffset + n);
      this.headOffset += n;
      this.totalBytes -= n;
      if (this.headOffset === first.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      return slice;
    }
    const merged = Buffer.allocUnsafe(n);
    let copied = 0;
    while (copied < n) {
      const head = this.chunks[0];
      const take = Math.min(head.length - this.headOffset, n - copied);
      head.copy(merged, copied, this.headOffset, this.headOffset + take);
      copied += take;
      this.headOffset += take;
      this.totalBytes -= take;
      if (this.headOffset === head.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return merged;
  }
  flush() {
    if (this.wait === null || this.totalBytes < this.wait.n) return;
    const w = this.wait;
    this.wait = null;
    w.ok(this.consume(w.n));
  }
}

function socksReply(rep) {
  return Buffer.from([0x05, rep, 0x00, ATYP_IPV4, 0, 0, 0, 0, 0, 0]);
}
async function readSocksAddr(reader, atyp) {
  if (atyp === ATYP_IPV4) return reader.read(6);
  if (atyp === ATYP_IPV6) return reader.read(18);
  if (atyp === ATYP_DOMAIN) {
    const len = await reader.read(1);
    return Buffer.concat([len, await reader.read(len[0] + 2)]);
  }
  throw new Error('bad_atyp');
}
function encodeUserPass(username, password) {
  const user = Buffer.from(username, 'utf8');
  const pass = Buffer.from(password, 'utf8');
  if (user.length > 255 || pass.length > 255) throw new Error('credential_too_long');
  return Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]);
}
function pipeSockets(left, right, leftRest, rightRest) {
  const tear = () => {
    if (!left.destroyed) left.destroy();
    if (!right.destroyed) right.destroy();
  };
  left.on('error', tear);
  right.on('error', tear);
  left.on('close', tear);
  right.on('close', tear);
  if (leftRest.length > 0) left.unshift(leftRest);
  if (rightRest.length > 0) right.unshift(rightRest);
  left.pipe(right);
  right.pipe(left);
}
function connectUpstream(upstream) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: upstream.host, port: upstream.port });
    socket.setNoDelay(true);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('upstream_timeout')); }, HANDSHAKE_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
}
async function authenticateUpstream(upstream) {
  const socket = await connectUpstream(upstream);
  const reader = new ByteReader(socket, HANDSHAKE_TIMEOUT_MS);
  try {
    socket.write(Buffer.from([0x05, 1, METHOD_USERPASS]));
    const method = await reader.read(2);
    if (method[0] !== 0x05 || method[1] !== METHOD_USERPASS) throw new Error('upstream_auth_required');
    socket.write(encodeUserPass(upstream.username, upstream.password));
    const auth = await reader.read(2);
    if (auth[0] !== 0x01 || auth[1] !== 0x00) throw new Error('upstream_auth_failed');
    return { socket, reader };
  } catch (error) {
    reader.detach();
    socket.destroy();
    throw error;
  }
}
async function sendConnectOnAuthed(authed, request) {
  try {
    authed.socket.write(request);
    const head = await authed.reader.read(4);
    if (head[0] !== 0x05) throw new Error('upstream_bad_reply');
    const addr = await readSocksAddr(authed.reader, head[3]);
    return { socket: authed.socket, reader: authed.reader, reply: Buffer.concat([head, addr]) };
  } catch (error) {
    authed.reader.detach();
    authed.socket.destroy();
    throw error;
  }
}
async function handshakeUpstream(upstream, request) {
  const authed = await authenticateUpstream(upstream);
  return sendConnectOnAuthed(authed, request);
}

class PreAuthPool {
  constructor(upstream, capacity, ttlMs) {
    this.upstream = upstream;
    this.capacity = Math.max(0, Math.floor(capacity));
    this.ttlMs = Math.max(500, Math.floor(ttlMs));
    this.idle = [];
    this.inflight = 0;
    this.closed = false;
  }
  take() {
    while (this.idle.length > 0) {
      const item = this.idle.shift();
      item.disposeIdle();
      if (!item.socket.destroyed && item.socket.readable && item.socket.writable) {
        return { socket: item.socket, reader: new ByteReader(item.socket, HANDSHAKE_TIMEOUT_MS) };
      }
      item.socket.destroy();
    }
    return null;
  }
  replenish() {
    if (this.closed || this.capacity <= 0) return;
    while (this.idle.length + this.inflight < this.capacity) {
      this.inflight += 1;
      authenticateUpstream(this.upstream).then(({ socket, reader }) => {
        this.inflight -= 1;
        const extra = reader.leftover();
        reader.detach();
        if (this.closed || extra.length > 0 || this.idle.length >= this.capacity || socket.destroyed) {
          socket.destroy();
          return;
        }
        const entry = { socket, disposeIdle: () => {} };
        const evict = () => {
          const idx = this.idle.indexOf(entry);
          if (idx >= 0) this.idle.splice(idx, 1);
          entry.disposeIdle();
          socket.destroy();
        };
        const timer = setTimeout(evict, this.ttlMs);
        if (timer.unref) timer.unref();
        entry.disposeIdle = () => {
          clearTimeout(timer);
          socket.off('close', evict);
          socket.off('error', evict);
          socket.off('end', evict);
        };
        socket.on('close', evict);
        socket.on('error', evict);
        socket.on('end', evict);
        this.idle.push(entry);
      }).catch(() => {
        this.inflight -= 1;
      });
    }
  }
  close() {
    this.closed = true;
    while (this.idle.length > 0) {
      const item = this.idle.shift();
      item.disposeIdle();
      item.socket.destroy();
    }
  }
}

async function serveClient(client, upstream, pool) {
  if (!isLoopbackAddress(client.remoteAddress)) { client.destroy(); return; }
  client.setNoDelay(true);
  const reader = new ByteReader(client, HANDSHAKE_TIMEOUT_MS);
  let remote;
  let replied = false;
  try {
    const hello = await reader.read(2);
    if (hello[0] !== 0x05) throw new Error('bad_ver');
    const methods = await reader.read(hello[1]);
    if (!methods.includes(METHOD_NO_AUTH)) throw new Error('no_anonymous_method');
    client.write(Buffer.from([0x05, METHOD_NO_AUTH]));
    const reqHead = await reader.read(4);
    if (reqHead[0] !== 0x05) throw new Error('bad_ver');
    const reqAddr = await readSocksAddr(reader, reqHead[3]);
    if (reqHead[1] !== 0x01) {
      client.write(socksReply(0x07));
      replied = true;
      throw new Error('cmd_unsupported');
    }
    const request = Buffer.concat([reqHead, reqAddr]);
    let authed;
    const warm = pool.take();
    if (warm !== null) {
      try { authed = await sendConnectOnAuthed(warm, request); }
      catch { authed = await handshakeUpstream(upstream, request); }
    } else {
      authed = await handshakeUpstream(upstream, request);
    }
    pool.replenish();
    remote = authed;
    client.write(authed.reply[1] === 0x00 ? authed.reply : socksReply(authed.reply[1]));
    replied = true;
    if (authed.reply[1] !== 0x00) throw new Error('upstream_connect_failed');
    reader.detach();
    authed.reader.detach();
    pipeSockets(client, authed.socket, reader.leftover(), authed.reader.leftover());
  } catch {
    reader.detach();
    if (remote) { remote.reader.detach(); remote.socket.destroy(); }
    if (!replied && !client.destroyed) { try { client.write(socksReply(0x01)); } catch {} }
    if (!client.destroyed) client.destroy();
  }
}

const live = new Map();

function closeEntry(entry) {
  entry.pool.close();
  for (const s of entry.sockets) s.destroy();
  entry.sockets.clear();
  if (!entry.server.listening) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 500);
    if (timer.unref) timer.unref();
    entry.server.close(() => { clearTimeout(timer); resolve(); });
  });
}

async function handleEnsure(msg) {
  const existing = live.get(msg.profileId);
  if (existing && existing.server.listening && sameUpstream(existing.upstream, msg.upstream)) {
    return { localPort: existing.localPort };
  }
  if (existing) {
    live.delete(msg.profileId);
    await closeEntry(existing);
  }
  const sockets = new Set();
  const pool = new PreAuthPool(msg.upstream, msg.poolSize, msg.poolTtlMs);
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    void serveClient(socket, msg.upstream, pool);
  });
  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => { server.off('listening', onListen); reject(err); };
      const onListen = () => { server.off('error', onError); resolve(); };
      server.once('error', onError);
      server.listen(0, LOOPBACK_HOST, onListen);
    });
  } catch (error) {
    server.close();
    throw error;
  }
  server.on('error', () => { /* 监听后瞬时 EMFILE/accept 错误不崩溃共享工作线程 */ });
  const addr = server.address();
  if (!addr || typeof addr === 'string' || !isLoopbackAddress(addr.address) || addr.port <= 0) {
    server.close();
    throw new Error('listen_failed');
  }
  live.set(msg.profileId, { upstream: msg.upstream, server, sockets, pool, localPort: addr.port });
  return { localPort: addr.port };
}

parentPort.on('message', (msg) => {
  const replyOk = (data) => parentPort.postMessage({ id: msg.id, ok: true, ...(data || {}) });
  const replyErr = (err) => parentPort.postMessage({ id: msg.id, ok: false, error: err && err.message ? err.message : String(err) });
  if (msg.type === 'ensure') {
    handleEnsure(msg).then(replyOk, replyErr);
  } else if (msg.type === 'close') {
    const entry = live.get(msg.profileId);
    live.delete(msg.profileId);
    (entry ? closeEntry(entry) : Promise.resolve()).then(() => replyOk(), replyErr);
  } else if (msg.type === 'closeAll') {
    const entries = [...live.values()];
    live.clear();
    Promise.all(entries.map((entry) => closeEntry(entry))).then(() => replyOk(), replyErr);
  }
});
`

function sameUpstream(a: WorkerSocks5Upstream, b: WorkerSocks5Upstream): boolean {
  return a.host === b.host && a.port === b.port && a.username === b.username && a.password === b.password
}

function failListen(profileId: string, cause?: unknown): never {
  const reason = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : 'listen_failed'
  throw new GinkoError('STAGE_UNAVAILABLE', 'SOCKS5 loopback 监听失败', {
    reason: 'socks5_loopback_listen_failed',
    profileId,
    cause: reason.slice(0, 80),
  })
}

type WorkerRpcPending = {
  resolve: (msg: { localPort?: number }) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

type CachedWorkerHandle = {
  upstream: WorkerSocks5Upstream
  listening: boolean
  handle: WorkerSocks5Handle
}

type WorkerSession = {
  readonly worker: Worker
  readonly pending: Map<number, WorkerRpcPending>
  readonly cached: Map<string, CachedWorkerHandle>
  closed: boolean
}

export function createWorkerSocks5LoopbackRegistry(options?: WorkerSocks5Options): WorkerSocks5Registry {
  const poolSize = Math.max(0, Math.floor(options?.preauthPoolSize ?? 0))
  const poolTtlMs = Math.max(500, Math.floor(options?.preauthIdleTtlMs ?? DEFAULT_PREAUTH_IDLE_TTL_MS))
  const rpcTimeoutMs = Math.max(200, Math.floor(options?.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS))
  const tails = new Map<string, Promise<unknown>>()
  let session: WorkerSession | null = null
  let nextRpcId = 1

  const invalidateSession = (target: WorkerSession, reason: string): void => {
    target.closed = true
    if (session === target) session = null
    for (const item of target.cached.values()) item.listening = false
    target.cached.clear()
    const error = new Error(reason)
    for (const req of target.pending.values()) {
      clearTimeout(req.timer)
      req.reject(error)
    }
    target.pending.clear()
  }

  const ensureSession = (): WorkerSession => {
    if (session !== null && !session.closed) return session
    const created = new Worker(INLINE_SOCKS5_WORKER_SOURCE, { eval: true })
    created.unref()
    const nextSession: WorkerSession = {
      worker: created,
      pending: new Map(),
      cached: new Map(),
      closed: false,
    }
    created.on('message', (msg: { id?: number; ok?: boolean; localPort?: number; error?: string }) => {
      const id = msg?.id
      if (typeof id !== 'number') return
      const req = nextSession.pending.get(id)
      if (req === undefined) return
      clearTimeout(req.timer)
      nextSession.pending.delete(id)
      if (msg.ok === true) {
        req.resolve(msg)
      } else {
        req.reject(new Error(msg.error ?? 'socks5_worker_rpc_failed'))
      }
    })
    created.on('error', (error: unknown) => {
      invalidateSession(nextSession, error instanceof Error ? error.message : String(error))
    })
    created.on('exit', (code) => {
      if (nextSession.closed && nextSession.pending.size === 0 && nextSession.cached.size === 0) return
      invalidateSession(nextSession, `socks5_worker_exited_${code}`)
    })
    session = nextSession
    return nextSession
  }

  const rpcOn = (target: WorkerSession, payload: Record<string, unknown>): Promise<{ localPort?: number }> => {
    if (target.closed) return Promise.reject(new Error('socks5_worker_closed'))
    const id = nextRpcId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!target.pending.delete(id)) return
        reject(new Error('socks5_worker_rpc_timeout'))
      }, rpcTimeoutMs)
      timer.unref?.()
      target.pending.set(id, { resolve, reject, timer })
      try {
        target.worker.postMessage({ id, ...payload })
      } catch (error) {
        clearTimeout(timer)
        target.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  const exclusive = async <T>(profileId: string, work: () => Promise<T>): Promise<T> => {
    const prev = tails.get(profileId) ?? Promise.resolve()
    const next = prev.then(work, work)
    const tracked = next
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (tails.get(profileId) === tracked) tails.delete(profileId)
      })
    tails.set(profileId, tracked)
    return next
  }

  const closeOnSession = async (target: WorkerSession | null, profileId: string): Promise<void> => {
    if (target === null) return
    const entry = target.cached.get(profileId)
    if (entry !== undefined) {
      entry.listening = false
      target.cached.delete(profileId)
    }
    if (target.closed) return
    await rpcOn(target, { type: 'close', profileId }).catch(() => undefined)
  }

  return {
    get(profileId) {
      const entry = session?.cached.get(profileId)
      return entry?.listening === true ? entry.handle : undefined
    },
    async close(profileId) {
      await exclusive(profileId, () => closeOnSession(session, profileId))
    },
    async closeAll() {
      const active = session
      if (active === null) return
      // 先行摘除旧会话引用，确保关停窗口内并发 ensure() 拉起的新 worker 拥有独立状态、不被旧关停误清。
      session = null
      active.closed = true
      for (const item of active.cached.values()) item.listening = false
      active.cached.clear()
      try {
        const id = nextRpcId++
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            active.pending.delete(id)
            resolve()
          }, 600)
          timer.unref?.()
          active.pending.set(id, {
            resolve: () => {
              clearTimeout(timer)
              resolve()
            },
            reject: () => {
              clearTimeout(timer)
              resolve()
            },
            timer,
          })
          try {
            active.worker.postMessage({ id, type: 'closeAll' })
          } catch {
            clearTimeout(timer)
            active.pending.delete(id)
            resolve()
          }
        })
      } catch {
        // 忽略退出期关闭错误
      }
      invalidateSession(active, 'socks5_worker_closed')
      await active.worker.terminate().catch(() => undefined)
    },
    async ensure(profileId, upstream) {
      return exclusive(profileId, async () => {
        const target = ensureSession()
        const existing = target.cached.get(profileId)
        if (existing !== undefined && existing.listening && sameUpstream(existing.upstream, upstream)) {
          return existing.handle
        }
        if (existing !== undefined) {
          existing.listening = false
          target.cached.delete(profileId)
        }
        let localPort: number
        try {
          const res = await rpcOn(target, { type: 'ensure', profileId, upstream, poolSize, poolTtlMs })
          if (target.closed || session !== target) {
            throw new Error('socks5_worker_closed')
          }
          if (typeof res.localPort !== 'number' || res.localPort <= 0) {
            throw new Error('listen_failed')
          }
          localPort = res.localPort
        } catch (error) {
          failListen(profileId, error)
        }
        const entry: CachedWorkerHandle = {
          upstream: { ...upstream },
          listening: true,
          handle: {
            profileId,
            localHost: LOOPBACK_HOST,
            localPort,
            proxyRules: `socks5://${LOOPBACK_HOST}:${localPort}`,
            get listening() {
              return entry.listening
            },
            close: () => exclusive(profileId, () => closeOnSession(target, profileId)),
          },
        }
        target.cached.set(profileId, entry)
        return entry.handle
      })
    },
  }
}
