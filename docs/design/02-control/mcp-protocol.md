# MCP 协议面（传输、工具表、Tasks 与错误码）

> **定位**：`02-control` MCP 契约——HTTP/薄桥/CLI、铁律、48 工具、动态网关、技能通道、Tasks 与 31 错误码。
> **不管**：Grant/确认卡/闸门/审计（`control-plane.md`）；标签（`../01-browser/tab-model.md`）；伴生协议（`../03-packages/companion-rpa.md`）。

状态：现行（HTTP、薄桥/`ginko` CLI、48 静态工具、动态 `<pkg>_*`、技能通道与 Tasks 已落地）。

## 0. 速览

- **传输与防线**：回环 Streamable HTTP（`127.0.0.1:<port>/mcp`+Bearer）为主入口，兼容 `ginko mcp` stdio→UDS/管道；严校 `Host`、拒 `Origin`、令牌只存 `sha256`（§1）。
- **工具面**：非 `human-only` 按角色隔离（外部 43 + 伴生专用 5）、调用期走策略（§2、§4）；§3.1 交付 48 静态工具（`check:caps` 校验），启用插件伴生动态注册 `<pkg>_*`。
- **长任务与错误**：Tasks 按 `taskSupport: 'optional'` 动态启用否则轮询（§5）；返回值防误读（§6）；全量错误码见 §7。

## 1. 传输、配对握手与 `ginko` CLI

- **回环 Streamable HTTP**：默认 `http://127.0.0.1:47821/mcp`（冷启占口退随机并置 `portFallback`；`mcp_setHttpPort` 热重绑 1024–65535 占口返 `CAPACITY` 保原监听；`GINKO_MCP_HTTP_PORT` 覆写/`off`），`POST` JSON-RPC / `DELETE` 结束 / `GET` `405`；仅绑 `127.0.0.1`，严校 `Host`、拒 `Origin` 无 CORS；`Mcp-Session-Id` 强绑 `clientId`（跨端 `403 GRANT_DENIED`，上限 64/进程、16/端、空闲 30m、在途 8/会话、批 ≤32）；错令牌 `401 PAIRING_INVALID`，吊销即断连清会话与 Tasks。
- **stdio 薄桥与 `ginko` CLI**：走 UDS `0600`（`<userData>/mcp.sock`）或 Win 管道 `\\.\pipe\ginko-mcp-<installId>`，读 `GINKO_PAIRING_TOKEN`/`_FILE` 握手。`ginko` CLI 提供 `ginko`（唤起）、`ginko mcp status`（读 `mcp-runtime.json` 零 Token 运行态）、`ginko mcp`（自动发现按需拉起，≤15s）与 `ginko skill status|sync`（探测 Agent 目录，默认预览不落盘，`--yes` 写托管 Router Skill 并保护冲突文件）。同 OS 用户恶意进程不在边界。

## 2. 通用调用铁律

**显式目标（I2）**：既有对象必传 `sessionId`/`tabId` 或 `entityRef`（wire `scope`），仅自描述白名单无目标，缺参 `INVALID_INPUT`。**单一 Schema（I13）**：`name`/`description`/`inputSchema` 由注册表生成，`human-only` 不导出；非 `read` 附可选 `confirmationId`。

## 3. 工具命名空间与档位总表

已启用平台插件伴生经 `rpa_companion_reportState` 动态注册 `<packageId>_*`（如示例插件 `hello_*`，校验 `${packageId}.` 前缀、禁 `human-only` 与覆写静态能力，变更发 `notifications/tools/list_changed`），经 `ControlGate` 审批与审计后转发伴生，停包卸载。

### 3.1 M1/M2 交付工具集（48 静态工具，`check:caps` 校验一致；带 `[伴生专用]` 仅对 `companion` 凭据可见）

| 工具名 | 要点 | 档位 |
| --- | --- | --- |
| `session_list` / `session_status` / `proxy_profile_list` | 列表(恒放行) / 状态(锁、`evaluate`、`writeGate`) / 代理(无账密) | `read` |
| `session_create` / `session_update` | 创建与更新身份 | `system` |
| `tab_list` / `tab_requestLend` | 列标签 / 申借人标签（批后获 `act.lent`） | `read` |
| `tab_open` / `tab_close` / `tab_activate` | 开可见或后台标签；`close`/`activate` 限自有 | `act` |
| `tab_release` | 归还借出（`safeDegrade`） | `act.lent` |
| `page_navigate` / `page_back` / `page_forward` / `page_reload` | 页面导航与刷新 | `act` / `act.lent` |
| `page_act` | 按 `ref` 执行 `click/hover/fill/type/press/select/scroll`（禁坐标） | `act` / `act.lent` |
| `page_evaluate` | 默认关；仅 `generic` 人开可调，绑实体永久 `GRANT_DENIED` | `act` |
| `page_snapshot` / `page_read` / `page_console` / `page_network` / `page_screenshot` / `page_findInPage` / `page_wait` | 探针快照(§3.3)/零 CDP 正文/脱敏观测/遮罩截图/查找/零 CDP `networkidle` | `read` |
| `bookmark_list` / `bookmark_tree` | 扁平或双根树（读全局须 `scope.global`） | `read` |
| `bookmark_createFolder` / `bookmark_update` / `bookmark_move` / `bookmark_add` / `bookmark_remove` | 书签与文件夹增改移删（写全局必卡仅这次） | `system` |
| `history_search` / `download_list` | 历史搜索与下载列表 | `read` |
| `history_clear` / `settings_update` | 清理历史 / 更新非敏感配置 | `system` |
| `settings_get` / `grant_list` / `grant_capabilities` / `ginko_overview` / `pkg_skill` / `grant_request` / `grant_revoke` / `confirmation_status` | 恒放行：配置、Grant、目录、总览与技能 L1/L2、申权、撤权、查卡 | `read` |
| `platform_identityProbe` | `[伴生专用]` 声明式登录/风控/身份探针（fail-closed，零明文 Cookie） | `read` |
| `platform_signedFetch` / `platform_downloadFile` / `rpa_companion_reportState` / `rpa_companion_syncBindings` | `[伴生专用]` 只读签名抓取 / 白名单流式下载 / 伴生上报与动态工具 / 会话锁同步 | `act` |

### 3.2 M3 扩展工具集（占位）

不参 `check:caps`（平台数据与实体工具已归伴生动态 `<pkg>_*`）：`script.*`、`pkg.{list,describe,draft,test,trial,submit}`、`data.{plan,connector}.*`、`system.*` 与平台包结构化 `action`（`pkg_start/stop` 恒 `human-only`）。

### 3.3 `page_snapshot` / `page_read` 裁剪与多帧聚合

上限见 `control-plane.md` §9。`mode ∈ {'interactive','full'}`（默认 `interactive`），滤隐藏/零尺寸（留 `<input type="file">`），穿透开放 Shadow DOM，同 `(role,name)` 编 `nth`；超限保视口交互节点与祖先并标 `truncated:true`+`omitted`。多帧聚合主帧与 OOPIF（异常记 `skippedReason`），各帧先脱敏再裁剪；探针内建 `MutationObserver` 增量缓存，`ProbeBridge` 透明还原完整快照。

## 4. 可见性与放行解耦

`tools/list` 按凭据角色切分：外部 Agent 暴露 43 静态 + 动态 `<pkg>_*`（去冗余授权后缀，收敛至 `instructions` 与 `ginko_overview`/`grant_list`）；`companion` 另可见 5 伴生工具，`ControlGate` 拒非伴生直调。越界非 `read` 出卡、`read` 返 `GRANT_DENIED`。WebMCP 挂 `webmcp_<sessionId>_<tool>`；`page_evaluate` 默认关、绑实体永久锁死（I21）。

## 5. Tasks 双模与轮询降级

MCP `2026-07-28`（`io.modelcontextprotocol/tasks`）：modern `server/discover` 带 `resultType`，`tools/list` 带 `ttlMs`/`cacheScope`，握手含动态 `instructions` 与 `prompts`/`resources` `listChanged:true`：`prompts/{list,get}` 暴露技能提示词，`resources/{list,read}` 暴露 `ginko://context`、`ginko://skills` 与 `ginko://skills/<id>`，技能变更广播 `notifications/{prompts,resources}/list_changed`。
1. **Tasks**：工具声明 `taskSupport: 'optional'` 且客户端 `_meta` 支持时启用；`working ⇄ input_required(confirmationId) → completed|failed|cancelled`，经 `tasks/{get,update,cancel}` 推进，等卡不占槽与写锁，工具级拒收 `completed+isError`；限 4/连接、32/进程、30m 超时。
2. **轮询降级**：返 `CONFIRMATION_REQUIRED({ confirmationId, inboxHint, precheck? })`，轮询 `confirmation_status` 后带 ID 原参重调一次（单次 CAS，重复 `CONFIRMATION_ALREADY_CONSUMED`）。

## 6. 返回值防误读

金额建议统一用整数分 `number|null`（缺失严禁用 `0` 冒充）；网页数据必包 `{ untrusted: true, origin, content }`；元素引用主帧 `<docGen>:e<N>`、子帧 `f<id>:<docGen>:e<N>`（`WeakMap` 复用），`page_act` 强校帧号与代次，写与跨帧禁自愈，失效 `STALE_REF`。

## 7. 标准错误码（`{ code, message, retryable, nextAction, details? }`）

| 错误码 | 重试 | 含义与行动指引 |
| --- | :---: | --- |
| `INVALID_INPUT` / `NOT_FOUND` | ✗ | 缺目标或违 Schema 修正 / 对象不存在刷新 ID |
| `PAIRING_INVALID` / `GRANT_DENIED` | ✗ | 令牌无效重配对 / 越界、拒卡或 `evaluate` 锁停调或申权 |
| `CONFIRMATION_REQUIRED` / `_ALREADY_CONSUMED` / `_EXPIRED` | ✗ | 待批轮询带 ID 重调 / 已消费重审批 / 过期重启重发起 |
| `PARAMS_MISMATCH` / `PRECHECK_FAILED` | ✗ | 参数目标代次失配一致重调 / 预检失败重读状态 |
| `NOT_LENT` / `LEASE_LOST` | ✗ | 未借 ① 改 `requestLend` 或 `tab_open` / 收回或过期立即终止 |
| `TAB_BUSY` / `SESSION_BUSY` / `PRESENCE_REQUIRED` | ✓ | 租约或锁占用退避重试 / `watch` 离开切回观看重试 |
| `STALE_REF` / `ELEMENT_NOT_ACTIONABLE` / `WAIT_TIMEOUT` | ✓ | DOM 变或遮挡（脱敏 `occludedBy`）重 `snapshot` / 超时调条件 |
| `WRONG_IDENTITY` / `AUTH_REQUIRED` / `CHALLENGE` / `NEEDS_HUMAN` | ✗ | 错号核对 / 未登录、风控或上传转「在此处理」禁重试 |
| `STAGE_UNAVAILABLE` / `SCREENSHOT_UNAVAILABLE` | ✗/✓ | OSR 无帧或审计败(`resultUnknown`)停重试 / 空帧遮罩败重试 |
| `CAPACITY` / `DATA_UNAVAILABLE` | ✓ | 达并发速率上限或伴生未就绪，等待重试 |
| `EVIDENCE_REJECTED` / `ENTITY_CONFLICT` / `HEALTH_BLOCKED` | ✗ | 残包漂移 / 自然键冲突 / 缺基线，先查 `<pkg>.health` |
| `PACKAGE_INVALID` / `PACKAGE_HASH_MISMATCH` / `PACKAGE_DEPENDENCY_MISSING` | ✗ | 清单非法或目录篡改(I24)重装 / `required` 依赖未就绪 |
