/**
 * Chrome 本地 `Login Data` / `Login Data For Account` 读取、PBKDF2 密钥派生与 AES-128-CBC 解密的
 * `worker_threads` 卸载通道（见 `docs/design/architecture.md` §3）：
 * - OS 钥匙串读取（macOS `security` / Linux `secret-tool`）与 `safeStorage` 重加密仍严格留在 `main`；
 * - 独立工作线程负责：临时目录复制（含 `-wal` / `-shm`）、`DatabaseSync` 只读扫描、按需向 `main`
 *   请求一次钥匙串口令、`pbkdf2Sync` 密钥派生与 AES-128-CBC 逐行解密归一化去重；
 * - 自包含 inline worker 脚本（仅依赖 Node 内建模块，兼容单文件 `dist/electron/main.cjs` 与 ASAR 打包态）；
 * - 临时数据库副本与派生密钥 Buffer 均在 worker `finally` 中擦除回收后再 `postMessage`。
 */
import { Worker } from 'node:worker_threads'
import type { ImportedPasswordEntry } from '@ginko/browser-core'

export type ChromeLoginDbWorkerResult = {
  entries: ImportedPasswordEntry[]
  skipped: number
  duplicates: number
  undecryptable: number
  v20Blocked: boolean
  messages: string[]
}

export type ChromePasswordsWorkerOptions = {
  readonly dbPaths: readonly string[]
  readonly platform: NodeJS.Platform
  readonly requestSecret: () => Promise<string | null>
  readonly onWorkerSpawned?: (threadId: number) => void
  readonly createWorker?: (script: string, options: { eval: true; workerData: unknown }) => Worker
}

const INLINE_CHROME_PASSWORDS_WORKER_SOURCE = `
'use strict';
const { createDecipheriv, pbkdf2Sync } = require('node:crypto');
const { copyFileSync, existsSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');

const CHROME_SALT = 'saltysalt';
const CHROME_MAC_ITERATIONS = 1003;
const CHROME_LINUX_ITERATIONS = 1;
const CHROME_KEY_BYTES = 16;
const CHROME_CBC_IV = Buffer.alloc(16, 0x20);

function deriveChromeAes128Key(secret, iterations) {
  return pbkdf2Sync(Buffer.from(secret, 'utf8'), CHROME_SALT, iterations, CHROME_KEY_BYTES, 'sha1');
}

function decryptChromeCbcBlob(blob, key) {
  const buf = Buffer.from(blob);
  if (buf.length <= 3) return null;
  const prefix = buf.subarray(0, 3).toString('ascii');
  if (prefix !== 'v10' && prefix !== 'v11') return null;
  const ciphertext = buf.subarray(3);
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) return null;
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, CHROME_CBC_IV);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const text = plain.toString('utf8');
    if (text.includes('\\0') || text.includes('\\uFFFD')) return null;
    return text;
  } catch {
    return null;
  }
}

function normalizeImportedCredentialOrigin(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (trimmed === '') return null;
  if (!/^https?:\\/\\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.hostname === '') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function readRawLoginRows(dbPath) {
  const tempDir = mkdtempSync(join(tmpdir(), 'ginko-chrome-pwd-'));
  const tempDb = join(tempDir, 'LoginData');
  try {
    copyFileSync(dbPath, tempDb);
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = dbPath + suffix;
      if (existsSync(sidecar)) copyFileSync(sidecar, tempDb + suffix);
    }
    const db = new DatabaseSync(tempDb, { readOnly: true });
    try {
      const stmt = db.prepare(
        'SELECT origin_url, action_url, username_value, password_value FROM logins WHERE blacklisted_by_user = 0'
      );
      return stmt.all();
    } finally {
      db.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function requestSecretFromMain() {
  return new Promise((resolve) => {
    const onMessage = (msg) => {
      if (msg && msg.type === 'secret') {
        parentPort.off('message', onMessage);
        resolve(typeof msg.secret === 'string' ? msg.secret : null);
      }
    };
    parentPort.on('message', onMessage);
    parentPort.postMessage({ type: 'need-secret' });
  });
}

async function run() {
  const { dbPaths, platform } = workerData;
  const messages = [];
  const rawRows = [];
  let macKey = null;
  let linuxV10Key = null;
  let linuxV11Key = null;

  try {
    for (const dbPath of dbPaths) {
      try {
        rawRows.push(...readRawLoginRows(dbPath));
      } catch (error) {
        messages.push('跳过无法读取的密码库（' + (error && error.message ? error.message : String(error)) + '）');
      }
    }

    if (rawRows.length === 0) {
      parentPort.postMessage({
        type: 'result',
        ok: true,
        result: {
          entries: [],
          skipped: 0,
          duplicates: 0,
          undecryptable: 0,
          v20Blocked: false,
          messages: messages.length > 0 ? messages : ['Chrome 本地密码库中没有已保存的网页密码'],
        },
      });
      return;
    }

    const needsEncryptedBlob = rawRows.some((row) => {
      const val = row.password_value;
      return val instanceof Uint8Array && val.length > 3;
    });

    if (needsEncryptedBlob) {
      if (platform === 'darwin') {
        const secret = await requestSecretFromMain();
        if (secret === null) {
          parentPort.postMessage({
            type: 'result',
            ok: true,
            result: {
              entries: [],
              skipped: rawRows.length,
              duplicates: 0,
              undecryptable: rawRows.length,
              v20Blocked: false,
              messages: [
                '未获得 macOS 钥匙串中「Chrome Safe Storage」读取授权（若刚才点击了拒绝，请重试并点允许，或改用「CSV 文件」导入）',
              ],
            },
          });
          return;
        }
        macKey = deriveChromeAes128Key(secret, CHROME_MAC_ITERATIONS);
      } else if (platform === 'linux') {
        linuxV10Key = deriveChromeAes128Key('peanuts', CHROME_LINUX_ITERATIONS);
        const secret = await requestSecretFromMain();
        if (secret !== null) {
          linuxV11Key = deriveChromeAes128Key(secret, CHROME_LINUX_ITERATIONS);
        }
      }
    }

    const dedup = new Map();
    let skipped = 0;
    let duplicates = 0;
    let undecryptable = 0;
    let v20Blocked = false;

    for (const row of rawRows) {
      const origin =
        normalizeImportedCredentialOrigin(row.origin_url || '') ||
        normalizeImportedCredentialOrigin(row.action_url || '');
      if (origin === null) {
        skipped += 1;
        continue;
      }
      const rawVal = row.password_value;
      if (rawVal === null || rawVal === undefined) {
        skipped += 1;
        continue;
      }
      let password = null;
      if (typeof rawVal === 'string') {
        password = rawVal;
      } else {
        const buf = Buffer.from(rawVal);
        if (buf.length === 0) {
          skipped += 1;
          continue;
        }
        const prefix = buf.length >= 3 ? buf.subarray(0, 3).toString('ascii') : '';
        if (prefix === 'v20') {
          v20Blocked = true;
          undecryptable += 1;
          continue;
        }
        if (platform === 'darwin' && prefix === 'v10' && macKey !== null) {
          password = decryptChromeCbcBlob(buf, macKey);
        } else if (platform === 'linux' && prefix === 'v10' && linuxV10Key !== null) {
          password = decryptChromeCbcBlob(buf, linuxV10Key);
        } else if (platform === 'linux' && prefix === 'v11' && linuxV11Key !== null) {
          password = decryptChromeCbcBlob(buf, linuxV11Key);
        } else if (prefix !== 'v10' && prefix !== 'v11') {
          const plain = buf.toString('utf8');
          if (!plain.includes('\\0') && !plain.includes('\\uFFFD')) password = plain;
        }
      }

      if (password === null) {
        undecryptable += 1;
        continue;
      }
      if (password === '') {
        skipped += 1;
        continue;
      }

      const username = String(row.username_value || '').trim();
      const key = origin + '\\0' + username;
      if (dedup.has(key)) duplicates += 1;
      dedup.set(key, { origin, username, password });
    }

    if (v20Blocked) {
      messages.push(
        '检测到 Windows 新版 Chrome 进程绑定加密（v20），外部进程无法直读；请在 Chrome 密码管理器导出 CSV 后点击「CSV 文件」导入'
      );
    } else if (undecryptable > 0) {
      messages.push('有 ' + undecryptable + ' 条记录无法解密已跳过（可尝试从 Chrome 导出 CSV 补导）');
    }

    parentPort.postMessage({
      type: 'result',
      ok: true,
      result: {
        entries: [...dedup.values()],
        skipped: skipped + undecryptable,
        duplicates,
        undecryptable,
        v20Blocked,
        messages,
      },
    });
  } catch (error) {
    parentPort.postMessage({
      type: 'result',
      ok: false,
      error: error && error.message ? error.message : String(error),
    });
  } finally {
    if (macKey) macKey.fill(0);
    if (linuxV10Key) linuxV10Key.fill(0);
    if (linuxV11Key) linuxV11Key.fill(0);
  }
}

run();
`

export function readChromeLoginDatabasesOffThread(
  options: ChromePasswordsWorkerOptions,
): Promise<ChromeLoginDbWorkerResult> {
  return new Promise<ChromeLoginDbWorkerResult>((resolve, reject) => {
    const spawnWorker = options.createWorker ?? ((src, opts) => new Worker(src, opts))
    let worker: Worker
    try {
      worker = spawnWorker(INLINE_CHROME_PASSWORDS_WORKER_SOURCE, {
        eval: true,
        workerData: {
          dbPaths: [...options.dbPaths],
          platform: options.platform,
        },
      })
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    options.onWorkerSpawned?.(worker.threadId)
    worker.unref?.()
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      void worker.terminate().catch(() => undefined)
      fn()
    }
    worker.on('message', (msg: { type?: string; ok?: boolean; result?: ChromeLoginDbWorkerResult; error?: string }) => {
      if (msg?.type === 'need-secret') {
        void options
          .requestSecret()
          .then((secret) => {
            if (!settled) worker.postMessage({ type: 'secret', secret })
          })
          .catch(() => {
            if (!settled) worker.postMessage({ type: 'secret', secret: null })
          })
        return
      }
      if (msg?.type === 'result') {
        if (msg.ok === true && msg.result !== undefined) {
          done(() => resolve(msg.result!))
        } else {
          done(() => reject(new Error(msg.error ?? 'chrome_passwords_worker_failed')))
        }
      }
    })
    worker.on('error', (error: unknown) => {
      done(() => reject(error instanceof Error ? error : new Error(String(error))))
    })
    worker.on('exit', (code) => {
      if (!settled) done(() => reject(new Error(`chrome_passwords_worker_exited_${code}`)))
    })
  })
}
