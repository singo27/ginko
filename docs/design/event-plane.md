# 出站推送、轻量 `shell-ipc` 与因果链（Event Plane）

> **定位**：v0.6.0 收敛后的出站推送契约——单出站流 `ginko:out`（`projection | command | mirror`）、高频壳层 `shell-ipc` 分流、内部 `ginko:*` 协调信号与双层因果链。
> **不管**：窗口浮层与双渲染器路由（`01-browser/window-and-surface.md` §3–§9）；内部事件词表（`host-composition.md` §5.2）。

状态：现行（v0.6.0 已彻底拆除空转的 `EventHub` 512 环缓冲与 `afterSeq`/`RESET` 游标复杂度，收敛为简洁类型化投影推送）。

## 0. 速览

- **四类归位**：权威状态归库/内存、事实归只追加审计 JSONL、投影按窗/按 `viewKind` 切片推送、高频 UI 几何与拖拽走轻量 `shell-ipc`（§1–§2）。
- **单出站流 `ginko:out`**：仅传 `projection | command | mirror` 三类类型化消息；`revision` 丢旧，`generation+1` 隔离重载，无环缓冲与游标重置复杂度（§3）。
- **双层因果**：`runCapabilityFrame` 与 `runSystemEventFrame` 保持审计与诊断严格因果可追溯（§4）；核心不变量见 §5。

## 1. 信息分域与非事件边界

| 类别 | 载体 | 持久性 | 失败语义 |
| --- | --- | --- | --- |
| 状态 `state` | SQLite（`browser.db`）与 `main` 权威内存 | 持久化或可重建 | 重取恢复 |
| 事实 `fact` | 两阶段哈希链审计 JSONL | 永留只追加 | **败即拒执行**（I19） |
| 投影 `projection` | `main` 按窗 × `viewKind` 切片计算的只读快照 | 可重算 | `revision` 旧丢 |
| 轻量交互 `shell-ipc` | `ginko:shell-ui` 专用窄通道（窗口几何/拖拽/Omnibox/右键菜单） | 瞬态 | 不入审计与 `ControlGate` |

不做事件溯源（不折叠真相、不靠重放恢复崩溃）；OSR 镜像帧走单槽最新帧 `mirror`（丢旧保新），诊断日志落 `logs/`，审计永不走推送流。

## 2. 两层平面与 `shell-ipc` 分流

1. **内部协调 `ginko:*`**：`main` 内各插件通过平坦 `bedrock/container.ts` 收发瞬态协调信号（[`host-composition.md`](host-composition.md) §5.2）。
2. **出站单流 `ginko:out`**：`main` → 每渲染器（`chrome` / `overlay`）唯一有序出站通道（§3）；**MCP 严禁订阅壳层出站流**（外部 MCP 变更通过 Streamable HTTP `GET /mcp` SSE 推送标准 `notifications/*/list_changed`）。
3. **高频 `shell-ipc`**：60fps 窗口几何上报、指针按下、浮层拖拽、Omnibox 预览与原生右键菜单直走 `ginko:shell-ui`，彻底移出 `ControlGate`，杜绝高频交互阻塞控制面。

## 3. 单出站流 `ginko:out` 契约

每渲染器唯一出站流：`Outbound = projection | command | mirror`，入站仅 `ginko:invoke`（业务能力）、`ginko:shell-ui`（轻量 UI 交互）与 `ginko:hello`（`viewKind` 握手与就绪汇报）。

- 渲染器重载递增 `generation`，自动丢弃过期代次消息；
- `ProjectionComposer` 按 `chrome` / `overlay` 切片下发只读投影（含合并至 `overlay` 的通知队列），带单调 `revision`（旧版本直接丢弃、空态未变跳过 IPC）；
- `mirror` 仅保留最新 1 帧，不积压不排队；
- `omnibox` 输入与浮层拖拽走局部更新，不再触发全量 `ShellSnapshot` 广播。

## 4. 双层因果与审计边界

- **`runCapabilityFrame`**：`ControlGate` 分配 `callId`，携 `confirmationId`/`decisionId` 继承根 `traceId`（否则 `traceId=callId`），写 `audit.intent` 回填 `auditId`。
- **`runSystemEventFrame`**：Electron/CDP/`webRequest` 被动回调（`will-download`/权限/写闸门/`will-navigate`/`context-menu`）必开新根 `{traceId,callId}` 隔绝残留异步上下文。
- 审计与推送完全解耦：审计失败阻断执行，投影广播失败永不阻塞控制面。

## 5. 核心不变量（E1–E5）

- **E1** 投影不承权威状态，事实只走审计 JSONL；
- **E2** 每渲染器按 `viewKind` 仅收授权切片与最新 `revision`/`mirror`，过期 `generation` 丢弃；
- **E3** 推送载荷禁正文/凭据/账密，页面派生文本显式标 `untrusted`；
- **E4** 审计失败阻断执行，UI 推送异常永不阻塞业务与收回；
- **E5** 壳层出站流仅服务内部渲染器，外部 MCP 通知严走标准 Streamable HTTP SSE。
