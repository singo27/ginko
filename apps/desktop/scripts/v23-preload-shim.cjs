/**
 * V23 spike 垫片（不进生产）：isolated world 打私有标记，再尝试不经 CDP、
 * 不 `exposeInMainWorld` 地把 `navigator.platform` 写进页面 main world。
 * 由 `v23-preload-spike.mjs` 经 `session.registerPreloadScript({ type: 'frame' })` 加载。
 */
'use strict'

const { webFrame } = require('electron')

const MARK = 'V23-SHIM-PLATFORM'
const ISOLATED_FLAG = '__v23IsolatedOnly'

try {
  Object.defineProperty(window, ISOLATED_FLAG, {
    value: 'isolated',
    enumerable: true,
    configurable: true,
  })
} catch {
  window[ISOLATED_FLAG] = 'isolated'
}

const patchSource = `(() => {
  try {
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      enumerable: true,
      get: function () { return ${JSON.stringify(MARK)} },
    })
  } catch {}
})()`

let scriptTagOk = false
try {
  const el = document.createElement('script')
  el.textContent = patchSource
  const root = document.documentElement ?? document.head ?? document
  root.appendChild(el)
  el.remove()
  scriptTagOk = true
} catch {
  scriptTagOk = false
}

let webFrameOk = false
try {
  webFrame
    .executeJavaScript(patchSource)
    .then(() => {
      webFrameOk = true
    })
    .catch(() => {})
} catch {
  webFrameOk = false
}

try {
  window.__v23PreloadMeta = {
    isMainFrame: Boolean(process.isMainFrame),
    scriptTagOk,
    webFrameScheduled: webFrameOk,
    typeHint: 'frame-preload',
  }
} catch {}
