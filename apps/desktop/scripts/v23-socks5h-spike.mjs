#!/usr/bin/env node
/**
 * V23② SOCKS5h spike（不进主线、不挂 check / m1:check、不打公共 IP）。
 *
 * 本地假 SOCKS5：看 Chromium 原生 `socks5://` 是域名 ATYP（远端 DNS / SOCKS5h）
 * 还是先本机解析再送 IP；上游 listen 关掉后下一次导航是 `ERR_PROXY_*` 还是直连
 * （`.invalid` 本机解析会变成 `ERR_NAME_NOT_RESOLVED`）；进程退出后 listen 端口是否残留。
 *
 * 用法：node apps/desktop/scripts/v23-socks5h-spike.mjs
 */
import { createServer } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { buildElectronSpawnSpec } from './electron-launch.mjs'

const execFileAsync = promisify(execFile)
const here = dirname(fileURLToPath(import.meta.url))
const selfPath = fileURLToPath(import.meta.url)
const CANARY = 'v23-socks5h-canary.invalid'
const DIRECT_CANARY = 'v23-direct-canary.invalid'

if (!process.versions.electron) {
  const require = createRequire(import.meta.url)
  const electronBinary = require('electron')
  const launch = buildElectronSpawnSpec({
    appPath: selfPath,
    headless: true,
    extraElectronFlags: ['--disable-gpu'],
    extraEnv: { GINKO_HEADLESS: '1' },
  })
  const child = spawn(electronBinary, launch.args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: launch.env,
    cwd: here,
  })
  let output = ''
  child.stdout?.on('data', (chunk) => {
    const text = String(chunk)
    output += text
    process.stdout.write(text)
  })
  child.stderr?.on('data', (chunk) => {
    const text = String(chunk)
    output += text
    process.stderr.write(text)
  })
  child.on('exit', async (code) => {
    const match = output.match(/"exitProbePort":\s*(\d+)/)
    const port = match ? Number(match[1]) : null
    let leftover = false
    if (port) leftover = await portStillListening(port)
    console.log(JSON.stringify({ leftoverListenAfterExit: leftover, port, electronExit: code ?? 1 }))
    process.exit(code === 0 && leftover === false ? 0 : (code ?? 1))
  })
} else {
  void runSocksSpike()
}

async function portStillListening(port) {
  try {
    const { stdout } = await execFileAsync('ss', ['-ltn'])
    return stdout.split('\n').some((line) => line.includes(`:${port}`) && line.includes('LISTEN'))
  } catch {
    try {
      const { stdout } = await execFileAsync('lsof', ['-iTCP:' + String(port), '-sTCP:LISTEN', '-nP'])
      return stdout.includes(String(port))
    } catch {
      return false
    }
  }
}

function parseSocksConnect(buffer) {
  if (buffer.length < 8 || buffer[0] !== 0x05) return null
  const atyp = buffer[3]
  if (atyp === 0x01) {
    if (buffer.length < 10) return null
    const ip = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`
    const port = buffer.readUInt16BE(8)
    return { atyp: 'ipv4', host: ip, port, consumed: 10 }
  }
  if (atyp === 0x03) {
    const len = buffer[4]
    if (buffer.length < 7 + len) return null
    const host = buffer.subarray(5, 5 + len).toString('utf8')
    const port = buffer.readUInt16BE(5 + len)
    return { atyp: 'domain', host, port, consumed: 7 + len }
  }
  if (atyp === 0x04) {
    if (buffer.length < 22) return null
    return { atyp: 'ipv6', host: 'ipv6', port: buffer.readUInt16BE(20), consumed: 22 }
  }
  return { atyp: 'other', host: null, port: null, consumed: buffer.length }
}

function startFakeSocks() {
  /** @type {Array<{ atyp: string, host: string | null, port: number | null }>} */
  const connects = []
  const server = createServer((socket) => {
    let buf = Buffer.alloc(0)
    let stage = 'handshake'
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (stage === 'handshake') {
        if (buf.length < 2 || buf.length < 2 + buf[1]) return
        socket.write(Buffer.from([0x05, 0x00]))
        buf = buf.subarray(2 + buf[1])
        stage = 'request'
      }
      if (stage === 'request') {
        const parsed = parseSocksConnect(buf)
        if (!parsed) return
        connects.push({ atyp: parsed.atyp, host: parsed.host, port: parsed.port })
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        const body = 'via-socks'
        const http = Buffer.from(
          `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
        )
        socket.write(http)
        socket.end()
        stage = 'done'
      }
    })
    socket.on('error', () => {})
  })
  return { server, connects }
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve())
  })
}

async function loadOrFail(webContents, url) {
  try {
    await webContents.loadURL(url)
    const body = await webContents.executeJavaScript('document.body && document.body.innerText')
    return { ok: true, errorCode: 0, errorDesc: '', body: String(body ?? '') }
  } catch (error) {
    const code = typeof error === 'object' && error && 'code' in error ? error.code : 0
    const desc = error instanceof Error ? error.message : String(error)
    return { ok: false, errorCode: code, errorDesc: desc, body: '' }
  }
}

async function runSocksSpike() {
  const { app, BrowserWindow, session } = await import('electron')
  const userData = mkdtempSync(join(tmpdir(), 'ginko-v23-socks-'))
  app.setPath('userData', userData)
  app.disableHardwareAcceleration()
  const failTimer = setTimeout(() => {
    console.error('[v23-socks5h] 超时')
    app.exit(2)
  }, 45_000)
  app.on('window-all-closed', () => {})
  await app.whenReady()
  const fake = startFakeSocks()
  const listenPort = await listen(fake.server)
  const ses = session.fromPartition('v23-socks5h')
  await ses.setProxy({
    mode: 'fixed_servers',
    proxyRules: `socks5://127.0.0.1:${listenPort}`,
  })
  const win = new BrowserWindow({
    show: false,
    width: 640,
    height: 480,
    webPreferences: {
      session: ses,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  const navFails = []
  win.webContents.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL) => {
    navFails.push({ errorCode, errorDescription, validatedURL })
  })
  const proxied = await loadOrFail(win.webContents, `http://${CANARY}/`)
  const firstConnects = fake.connects.map((row) => ({ ...row }))
  await closeServer(fake.server)
  navFails.length = 0
  const afterDrop = await loadOrFail(win.webContents, `http://${DIRECT_CANARY}/`)
  const dropFails = navFails.map((row) => ({ ...row }))
  win.destroy()
  const exitProbe = startFakeSocks()
  const exitProbePort = await listen(exitProbe.server)
  const dnsRemote = firstConnects.some((row) => row.atyp === 'domain' && row.host === CANARY)
  const dnsLocal = firstConnects.some((row) => row.atyp === 'ipv4' || row.atyp === 'ipv6') && !dnsRemote
  const noConnect = firstConnects.length === 0
  const dropText = `${afterDrop.errorDesc} ${dropFails.map((row) => row.errorDescription).join(' ')} ${dropFails.map((row) => row.errorCode).join(' ')}`
  const wentDirect = /ERR_NAME_NOT_RESOLVED|NAME_NOT_RESOLVED|-105/i.test(dropText) && afterDrop.ok === false
  const stayedBlocked =
    /ERR_PROXY|PROXY_CONNECTION|SOCKS|ERR_TUNNEL|-130|-102|-111/i.test(dropText) && afterDrop.ok === false
  const result = {
    api: 'session.setProxy socks5://',
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    listenPort,
    exitProbePort,
    firstNav: proxied,
    firstConnects,
    dns: noConnect ? 'no-connect' : dnsRemote ? 'remote-socks5h' : dnsLocal ? 'local-resolve' : 'unknown',
    afterUpstreamDrop: {
      nav: afterDrop,
      fails: dropFails,
      wentDirect,
      stayedBlocked,
    },
    passwordlessMustLoopback: dnsLocal || noConnect,
  }
  console.log(JSON.stringify(result, null, 2))
  clearTimeout(failTimer)
  rmSync(userData, { recursive: true, force: true })
  const dnsKnown = result.dns === 'remote-socks5h' || result.dns === 'local-resolve'
  app.exit(dnsKnown ? 0 : 1)
}
