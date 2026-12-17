#!/usr/bin/env node
/**
 * `pnpm logs`：跟随当日诊断日志（<userData>/logs/ginko-YYYY-MM-DD.jsonl）。
 *
 * 用法：
 *   pnpm logs            # 最后 50 行 + 持续跟随（生产 userData）
 *   pnpm logs --dev      # 跟随开发态 Ginko-Dev 日志
 *   pnpm logs --lines 200
 *   pnpm logs --no-follow
 *
 * 诊断日志与安全审计物理分离（decisions/0041）；敏感值已在写入口脱敏。
 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveDevUserDataDir } from './dev-paths.mjs'

function defaultUserDataDir(devMode) {
  if (process.env.GINKO_USER_DATA_DIR) return process.env.GINKO_USER_DATA_DIR
  if (devMode) return resolveDevUserDataDir()
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Ginko')
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Ginko')
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'Ginko')
}

const args = process.argv.slice(2)
const devMode = args.includes('--dev') || process.env.GINKO_DEV === '1'
const linesIndex = args.indexOf('--lines')
const tailLines = linesIndex >= 0 ? Number(args[linesIndex + 1] ?? 50) : 50
const follow = !args.includes('--no-follow')
const dir = join(defaultUserDataDir(devMode), 'logs')

if (!existsSync(dir)) {
  console.error(`[logs] 日志目录不存在：${dir}\n[logs] 先启动一次应用，或设置 GINKO_USER_DATA_DIR。`)
  process.exit(1)
}

const today = new Date()
const key = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
const path = join(dir, `ginko-${key}.jsonl`)
if (!existsSync(path)) {
  console.error(`[logs] 当日日志尚未生成：${path}`)
  process.exit(1)
}
console.log(`[logs] ${path}`)

function readTail(file, count) {
  const size = statSync(file).size
  const chunk = Math.min(size, 256 * 1024)
  const fd = openSync(file, 'r')
  const buffer = Buffer.alloc(chunk)
  readSync(fd, buffer, 0, chunk, size - chunk)
  closeSync(fd)
  const text = buffer.toString('utf8').trimEnd()
  const rows = text.split('\n')
  return rows.slice(Math.max(0, rows.length - count)).join('\n')
}

let printed = readTail(path, tailLines)
if (printed !== '') process.stdout.write(`${printed}\n`)
if (!follow) process.exit(0)

let offset = statSync(path).size
setInterval(() => {
  if (!existsSync(path)) return
  const size = statSync(path).size
  if (size <= offset) return
  const fd = openSync(path, 'r')
  const buffer = Buffer.alloc(size - offset)
  readSync(fd, buffer, 0, buffer.length, offset)
  closeSync(fd)
  offset = size
  process.stdout.write(buffer.toString('utf8'))
}, 500)
