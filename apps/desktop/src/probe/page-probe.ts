/**
 * 页面探针：随应用签名的固定 preload，运行在标签的**隔离世界**。
 *
 * 职责（M1b `page_snapshot` / 语义定位的底座，决策 0058 / 规格 0016 §2.1）：
 * - 生成紧凑文档代次 `docGen`（`g<ts36><rand4>`）并维护同文档稳定引用；
 * - 产出可访问性风格的结构化快照（可见性过滤 / `cursor:pointer` / 去重 / 开放 Shadow DOM）；
 * - 敏感元素值一律脱敏为 `[REDACTED]`，绝不把密码 / OTP / 支付明文交给 main。
 *
 * 纪律（security.md S5 / invariants I22）：
 * - **不使用 `exposeInMainWorld`**：页面 `window` 枚举不到任何探针痕迹；
 * - 只接受 main 的结构化请求（无 eval、无页面传入代码）；
 * - 不加载任何网络资源、不修改页面 DOM（除读取与受控聚焦外零副作用）。
 */
import { ipcRenderer } from 'electron'
import {
  PASSWORD_COMMAND_CHANNEL,
  PASSWORD_EVENT_CHANNEL,
  PROBE_REQUEST_CHANNEL,
  PROBE_RESPONSE_CHANNEL,
  type PasswordPageCommand,
  type ProbeRequest,
  type ProbeResponse,
} from '@ginko/desktop-contracts'
import { createProbeEngine } from './probe-engine'
import { installPasswordProbe } from './probe-password'

const engine = createProbeEngine({
  document,
  window,
  location,
})
engine.installDirtyInputListeners(window)

const passwordProbe = installPasswordProbe({
  document,
  window,
  location,
  emit(event) {
    try {
      ipcRenderer.send(PASSWORD_EVENT_CHANNEL, event)
    } catch {
      // 页面销毁时忽略
    }
  },
})

ipcRenderer.on(PASSWORD_COMMAND_CHANNEL, (_event, command: PasswordPageCommand) => {
  passwordProbe.handleCommand(command)
})

function respond(response: ProbeResponse): void {
  try {
    ipcRenderer.send(PROBE_RESPONSE_CHANNEL, response)
  } catch {
    // 不可克隆对象等序列化异常时回发安全错误响应，避免主进程空等超时；页面销毁时再忽略
    try {
      ipcRenderer.send(PROBE_RESPONSE_CHANNEL, {
        requestId: response.requestId,
        ok: false,
        error: '探针响应序列化失败',
      } satisfies ProbeResponse)
    } catch {
      // 页面正在销毁时发送失败可忽略
    }
  }
}

ipcRenderer.on(PROBE_REQUEST_CHANNEL, (_event, rawRequest: ProbeRequest) => {
  if (rawRequest.kind === 'wait-check' && typeof rawRequest.observeMs === 'number' && rawRequest.observeMs > 0) {
    void engine.handleRequestAsync(rawRequest).then(respond)
    return
  }
  respond(engine.handleRequest(rawRequest))
})
