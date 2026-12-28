# 事件平面（Event Plane）

> **定位**：四类信息分域、两层平面边界、信封契约、单出站流 `ginko:out` 与游标、背压合并、双层因果链及 E1–E9。
> **不管**：窗口浮层与通知路由（`01-browser/window-and-surface.md` §3–§8）；内部事件词表（`host-composition.md` §5.2）。

状态：现行（单出站流、512 环缓冲、256 背压、`coalesceKey` 与 16ms flush 已落地；OS 通知与 MCP 订阅暂缓）。

## 0. 速览

- **四类两汇**：状态归库/内存、事实归审计 JSONL、信号归环缓冲、投影按窗下发；**不做事件溯源，信号不承载权威状态**（§1–§2）。
- **两层平面**：内部 Cordis `ginko:*` 与出站单流 `ginko:out` 严分；游标缺口必 `RESET`（§2–§4）。
- **索引**：四类与两层 §1–§2 · 信封 §3 · 单出站流 §4 · 背压 §5 · 双层因果 §6 · 不变量 E1–E9 §7。

## 1. 四类信息与非事件边界

| 类别 | 载体 | 持久性 | 失败语义 |
| --- | --- | --- | --- |
| 状态 `state` | 领域 SQLite；窗/浮层/提示/决定在 `main` | 持久化或内存可重建 | 重取恢复 |
| 事实 `fact` | 两阶段哈希链审计 JSONL | 永留只追加 | **败即拒执行**（I19） |
| 信号 `signal` | 每流环缓冲 | 短期可丢 | 永不阻塞 |
| 投影 `projection` | `main` 按窗计算的只读切片 | 可重算 | `revision` 旧丢 |

不做事件溯源（不折叠真相、不承担崩溃恢复）。用户输入（走焦点通道）、心跳、OSR 镜像帧（走 `latest` 单槽）与诊断日志（`LogRecord` 落 `logs/` 无 `seq`）均非事件。

## 2. 两层平面隔离

1. **内部 Cordis `ginko:*`**：插件间瞬态协调信号（[`host-composition.md`](host-composition.md) §5.2），不入 `EventHub` 游标与环缓冲。
2. **出站单流 `ginko:out`**：`main` → 每渲染器唯一有序流（§4）；审计永不走事件平面，只走 `ControlGate`。

## 3. 信封契约

`EventEnvelope`（`packages/desktop-contracts/`）：`{ v:1, id:ULID, seq, stream:'app'|'window:<id>', at, type(闭集), scope, actor, cause:{traceId,callId,auditId?,decisionId?,parentEventId?}, class:'invalidate'|'signal'|'latest', sinceRevision?, coalesceKey?, trust?:'untrusted', payload }`。`seq` 由单 `EventHub` 全局单调递增分配（单流内严格递增、允许跨流自然间隙）；先应用 `revision >= sinceRevision` 投影再处理信号；未知 `type` 忽略；`payload` 禁正文/凭据/账密，页面派生文本标 `untrusted`。

## 4. 单出站流 `ginko:out` 与游标

每渲染器唯一出站流：`Outbound = projection | event | command | latest(mirror)`（入站 `ginko:invoke`/`ginko:hello`）。握手 `hello{viewKind,afterSeq?} → welcome{protocolVersion,projection,cursor}`（重载 `generation+1` 丢旧代次）；从每流独立 512 环缓冲回放，按每流 `lastEvictedSeq` 精确判定真实淘汰缺口（跨流间隙不误判），缺口必返 `RESET` 全量重建（**禁静默跳过**）；回放 `replay:true` 不重弹 OS 通知，副作用按 `event.id` LRU 去重。渲染器仅订阅 `app` + 本窗（如 `window.focused` 合并投递本窗 `chrome`）；**MCP 禁订阅事件平面**。

## 5. 投递语义与背压

- `invalidate`：**不丢**，同 `coalesceKey` 合并，下帧重取；
- `signal`：上限 256 超限丢最旧，同 `coalesceKey` 保最新；
- `latest` / `projection`：仅留最新 1 帧 / 最新 `revision`，`latest` 不入环缓冲。

同宏任务信号 ≤16ms 合并 flush（flush 前分 `seq`），单 hub 串行不重试；背压超限仅丢 `signal`，确保 `projection`/`invalidate` 必达。

## 6. 双层因果与审计边界

- **`runCapabilityFrame`**：`ControlGate` 分 `callId`，携 `confirmationId`/`decisionId` 继承根 `traceId`（否则 `traceId=callId`），写 `audit.intent` 回填 `auditId`。
- **`runSystemEventFrame`**：Electron/CDP 被动回调（`will-download`/权限/`Fetch.requestPaused`/`will-navigate`/`context-menu`）必开新根 `{traceId,callId}` 隔绝残留异步上下文。
- 审计与事件完全解耦：审计败阻断执行，EventHub 故障永不阻塞；状态查询只读持久库不依赖回放。

## 7. 不变量（E1–E9）

- **E1** 信号不承权威状态，状态不承一次性效果，事实只走审计；**E2** `seq` 单写者分配，游标缺口必 `RESET`；**E3** `signal` 可丢合并，`invalidate` 不丢，`latest` 不入环缓冲，`projection` 只留最新；**E4** 必填 `scope/actor/cause`，渲染器仅收授权 `scope`；**E5** 信封禁正文/凭据，页面文本标 `untrusted`；**E6** 用户通知升级仅由通知路由控制（`01-browser/window-and-surface.md` §7）；**E7** 审计败阻执行、事件败永不阻塞；**E8** 类型闭集未知忽略，MCP 禁订阅；**E9** 每渲染器唯一有序流，过期代次丢弃。
