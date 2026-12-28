# 架构决策总索引与演进脉络（`docs/decisions/`）

> **定位**：全仓架构决策（`0001`–`0067`）的总导航与演进路线，沉淀「为什么这样定、否决了哪些替代方案、经历过哪些演进」。
> **不管**：系统现行契约与常量（见 `docs/design/`）、活进度（`docs/state/status.md`）。

## 1. 五篇主题决策合集

| 合集 | 覆盖编号 | 核心主题 |
| --- | --- | --- |
| [`01-foundation-and-architecture`](01-foundation-and-architecture.md) | `0001`、`0004`、`0013`、`0022`、`0027`–`0029`、`0033`、`0045`、`0066` | 四极定位、选 Electron、零内置 Agent 与能力对等、单向 monorepo、Cordis 微核、彻底插件化纯净底座 |
| [`02-browser-session-and-tabs`](02-browser-session-and-tabs.md) | `0002`、`0007`–`0009`、`0011`、`0017`、`0023`、`0035`、`0040`、`0042`、`0053`、`0058`–`0061` | 会话粒度、多身份代理与轻量反关联、OSR/借出/收回宽限、双作用域书签、隔离探针与 OOPIF/零 CDP 等待 |
| [`03-shell-window-and-events`](03-shell-window-and-events.md) | `0030`–`0031`、`0034`、`0036`–`0037`、`0039`、`0046`–`0047`、`0049`–`0050`、`0055`–`0056`、`0062` | 现代零抖动壳层、Layer 4 浮层与窗口/事件三平面、`uiScale` 标尺、托盘关闭 A/B、个人数据与记录分层查看 |
| [`04-control-mcp-and-security`](04-control-mcp-and-security.md) | `0016`、`0024`、`0038`、`0041`、`0043`–`0044`、`0057`、`0063`、`0067` | 回环 Streamable HTTP 主入口、Grant 与写闸门、唯一 `ControlGate`、审计与诊断分离、设备权限、MCP 冷启动与协议化 Skill |
| [`05-packages-rpa-and-data`](05-packages-rpa-and-data.md) | `0003`、`0014`、`0018`、`0025`、`0032`、`0048`、`0052`、`0054`、`0064`–`0065` | 钉版脚本与页外驱动、协议化插件与组件图、Ed25519 签名商店、伴生托管与声明式只读三原语 |

## 2. 六阶段演进主线与淘汰对照

1. **四极与不内置 Agent（`0001`–`0022`）**：确立「会话 = 身份容器 + Electron 内核 + MCP 唯一控制面」，淘汰内置 Agent 与 CRX/扩展路线。
2. **地基先行与人机共处（`0023`–`0029`）**：标签分「拥有者 × 渲染方式」支持借出与两段收回；工具可见与放行解耦；写操作经 Grant + 写闸门 + 确认卡开放；宿主与领域插件解耦。
3. **三平面、微核与现代零抖动壳层（`0030`–`0056`）**：收口唯一 `ControlGate`、`SessionRuntime`、窗口/浮层/事件三平面与 16 常驻 Cordis 插件；落地标准代理池、托盘关闭 A/B 与零抖动中性壳层。
4. **回环 HTTP 与页面读控闭环（`0057`–`0063`）**：扶正本机回环 Streamable HTTP；闭合隔离探针单帧/OOPIF 多帧与零 CDP `page_wait`；落地双作用域书签与显式 `scope.global`。
5. **签名商店与伴生三原语（`0064`–`0065`）**：移除内置包回归纯净零内置底座，改为静态 Ed25519 签名源；以独立伴生子进程 + 声明式只读三原语承载高频采集。
6. **彻底插件化纯净底座与 MCP 激活体系（`0066`–`0067`）**：`apps/desktop` 剥离全部外部业务引擎与行业 UI，以 `ginko-pkg://<id>/` 隔离视图与动态 `<pkg>_*` 网关支撑外部全栈插件；`0067` 补齐协议化 Skill 体系与伴生凭据角色隔离。
7. **v0.6.0 自底向上架构收口（L0–L7）**：拆除过渡期过度抽象与复杂度——移除 `@ginko/cordis` 独立包（收敛为平坦 `bedrock/container.ts`）、拆除 `EventHub` 游标环缓冲与第三 `notice` 渲染器（收敛为 `chrome` / `overlay` 双渲染器与轻量 `shell-ipc`）、写闸门由 CDP 升级为 Electron 原生 `session.webRequest` 同步拦截、补齐 Streamable HTTP `GET /mcp` SSE 通知流与 `confirmation_execute`、确立诚实原生插件模型 + 通用 `nativeRuntimes` + `extendsPackage` 进程内扩展（退役 `custom-key`、`0033` `peerAccess` 双伴生协议、组件图与 `pkg_draft`/`pkg_trial`）、分离商店与发版 Ed25519 密钥并补齐三平台 CI 矩阵。

## 3. 编号空缺与查阅说明

- 历史编号不连续：部分早期编号已整条被取代或属于外部领域插件仓；编号**不复用**。
- **继承核心**：可逆 `effect` 与单向依赖门禁；确认卡六要素单次 CAS 与 `confirmation_execute`；两段式收回与一次失败即停的人机协作护栏；Ed25519 官方签名链。
- **已淘汰路线**：内置 Agent 与对话侧栏、独立 `@ginko/cordis` 微核包、`EventHub`/`afterSeq`/`RESET` 游标环缓冲、第三 `notice` 渲染器、第三方 `custom-key` 源、`0033` 跨进程 `peerAccess` 协议、静态组件图/`tools.yaml`、`pkg_draft`/`pkg_trial`、特定行业业务硬编码进底座、内置 CRX、指纹伪装。
