# MCP 协议面（传输、工具表、Tasks 与错误码）

> **定位**：`02-control` MCP 契约——Streamable HTTP+SSE/薄桥/CLI、铁律、静态工具面、动态网关、`confirmation_execute`、技能通道、Tasks 与标准错误码。
> **不管**：Grant/确认卡/闸门/审计（`control-plane.md`）；标签（`../01-browser/tab-model.md`）；伴生协议（`../03-packages/companion-rpa.md`）。

状态：现行（v0.6.0 已落地 Streamable HTTP `GET /mcp` SSE 通知流、`confirmation_execute`、`ginko mcp setup <agent>`、外部 21 精简静态工具面 + 伴生专用 4 工具 + 24 项 `mcpHidden` 兼容保留与动态 `<pkg>_*` 网关，并退役 `pkg_draft`/`pkg_trial`）。

## 0. 速览

- **传输与防线**：回环 Streamable HTTP（`POST/GET/DELETE /mcp` + Bearer + SSE 推送）为主入口，兼容 `ginko mcp` stdio→UDS/管道与 `ginko mcp setup <agent>` 本地原子配置写入；严校 `Host`、拒 `Origin`、令牌只存 `sha256`（§1）。
- **工具面**：非 `human-only` 按角色与精简门面隔离——外部默认 `tools/list` 暴露 **21** 静态工具（含统一 `bookmark_manage` 与 `confirmation_execute`），伴生凭据另见 **4** 伴生专用工具，其余 **24** 细粒度兼容工具标 `mcpHidden: true` 不进默认列表（共 49 项 Schema，`check:caps` 校验），启包伴生另动态注册 `<pkg>_*`（§2–§4）。
- **长任务与错误**：Tasks 按 `taskSupport: 'optional'` 动态启用否则轮询/执行（§5）；返回值防误读（§6）；全量错误码见 §7。

## 1. 传输、配对握手与 `ginko` CLI

- **回环 Streamable HTTP + SSE**：默认 `http://127.0.0.1:47821/mcp`（冷启占口退随机置 `portFallback`；`mcp_setHttpPort` 热重绑 1024–65535；`GINKO_MCP_HTTP_PORT` 覆写/`off`）；`POST /mcp` JSON-RPC、`GET /mcp` 持有 `Mcp-Session-Id` 建立标准 SSE 实时流推送 `notifications/{tools,prompts,resources}/list_changed`（含 25s 心跳与连接上限）、`DELETE /mcp` 结束会话；仅绑 `127.0.0.1`，严校 `Host`、拒 `Origin` 无 CORS、先验会话与并发上限再读请求体、60s 节流 `last_seen_at`；吊销配对即断连、清会话、中止 Tasks 并清理客户端自有 ②/③ 标签。
- **stdio 薄桥与 `ginko` CLI**：走 UDS `0600`（`<userData>/mcp.sock`）或 Win 管道 `\\.\pipe\ginko-mcp-<installId>`。`ginko` CLI 提供 `ginko mcp setup <agent>`（本机直接写入标准 MCP 配置与托管标记 Router Skill，UI 不再向提示词输出明文 Bearer 令牌）、`ginko mcp status`、`ginko mcp` 与 `ginko skill status|sync`。同 OS 用户恶意进程不在边界。

## 2. 通用调用铁律

**显式目标（I2）**：既有对象必传 `sessionId`/`tabId` 或 `entityRef`（wire `scope`），仅自描述白名单无目标，缺参 `INVALID_INPUT`。**单一 Schema（I13）**：`name`/`description`/`inputSchema` 由注册表生成，`human-only` 不导出；非 `read` 附可选 `confirmationId`。

## 3. 工具命名空间与档位总表

已启平台插件伴生经 `rpa_companion_reportState` 动态注册 `<packageId>_*`（校 `${packageId}.` 前缀、禁 `human-only` 与覆写静态能力，变更发 `notifications/tools/list_changed`），经 `ControlGate` 审批审计后转发伴生，停包卸载。

### 3.1 静态交付工具集（外部默认暴露 21 + 伴生专用 4；另有 24 项 `mcpHidden: true` 兼容工具，共 49 项 Schema）

| 工具名 | 要点 | 档位 |
| --- | --- | --- |
| `session_list` | 会话身份列表（恒放行） | `read` |
| `tab_list` / `tab_requestLend` | 列标签 / 申借人标签（批后获 `act.lent`） | `read` |
| `tab_open` / `tab_close` | 开可见或后台标签；`close` 限自有 | `act` |
| `tab_release` | 归还借出（`safeDegrade`） | `act.lent` |
| `page_navigate` | 统一导航（支持 `goto`/`back`/`forward`/`reload`） | `act` / `act.lent` |
| `page_act` | 按 `ref` 执行 `click/hover/fill/type/press/select/scroll`（禁坐标） | `act` / `act.lent` |
| `page_snapshot` / `page_read` / `page_console` / `page_network` / `page_screenshot` / `page_wait` | 快照(§3.3)/零 CDP 正文/脱敏观测/遮罩截图/零 CDP `networkidle` | `read` |
| `bookmark_list` | 扁平书签列表（读全局须 `scope.global`） | `read` |
| `bookmark_manage` | 统一书签写管理（`add`/`createFolder`/`update`/`move`/`remove`，写全局必卡仅这次） | `system` |
| `ginko_overview` / `pkg_skill` / `grant_request` / `confirmation_status` / `confirmation_execute` | 恒放行：总览与技能、申权、查卡与免复述参数直接执行已批确认卡 | `read` |
| `platform_identityProbe` | `[伴生专用]` 声明式登录/风控/身份探针（fail-closed，零明文 Cookie） | `read` |
| `platform_signedFetch` / `platform_downloadFile` / `rpa_companion_reportState` | `[伴生专用]` 只读签名抓取 / 白名单流式下载 / 伴生上报与动态工具注册 | `act` |

> **24 项 `mcpHidden: true` 兼容工具**（不在外部默认 `tools/list` 暴露，降低 Agent 决策噪声；完整索引见 `docs/code-map.md` §3）：`session_status` / `session_create` / `session_update` / `proxy_profile_list` / `tab_activate` / `page_back` / `page_forward` / `page_reload` / `page_findInPage` / `page_evaluate`（默认关且绑实体永久 `GRANT_DENIED`）/ `bookmark_tree` / `bookmark_createFolder` / `bookmark_update` / `bookmark_move` / `bookmark_add` / `bookmark_remove` / `history_search` / `history_clear` / `download_list` / `settings_get` / `settings_update` / `grant_list` / `grant_capabilities` / `grant_revoke`。

### 3.2 M3 扩展工具集（占位）

不参 `check:caps`（平台数据与实体工具已归伴生动态 `<pkg>_*`）：`script.*`、`pkg.{list,describe,test,submit}`、`data.{plan,connector}.*`、`system.*` 与平台包结构化 `action`（`pkg_start/stop` 恒 `human-only`）。

### 3.3 `page_snapshot` / `page_read` 裁剪、子树与增量 Diff

上限见 `control-plane.md` §9。`mode ∈ {'interactive','full'}`（默认 `interactive`），支持 `rootRef`（限定主/子帧子树，失效返 `NOT_FOUND`/`STALE_REF`）、`maxDepth`（正整数限深并标 `truncatedChildren`）与 `sinceSnapshotId`（按页 4 帧环缓存，同代次命中返紧凑 `diff`，淘汰或导航回退全量并附 `diffFallbackReason`）；穿透开放 Shadow DOM，同 `(role,name)` 编 `nth`，各帧先脱敏再裁剪聚合 OOPIF。

## 4. 可见性与放行解耦

`tools/list` 按凭据角色与精简门面切分：外部 Agent 默认暴露 **21** 项静态工具 + 动态 `<pkg>_*`；`companion` 另可见 **4** 项伴生专用工具（共 25 项），`ControlGate` 拒非伴生直调；其余 **24** 项低频细粒度工具标 `mcpHidden: true` 不在默认 `tools/list` 列出。越界非 `read` 出卡、`read` 返 `GRANT_DENIED`。WebMCP 挂 `webmcp_<sessionId>_<tool>`；`page_evaluate` 默认关、绑实体永久锁死（I21）。

## 5. Tasks 双模、`confirmation_execute` 与轮询降级

MCP `2026-07-28`（`io.modelcontextprotocol/tasks`）：modern `server/discover` 按协商协议版本门控扩展字段（`resultType`、`ttlMs`、`cacheScope`），握手含动态 `instructions` 与 `prompts`/`resources` `listChanged:true`：`prompts/{list,get}` 暴露技能提示词，`resources/{list,read}` 暴露 `ginko://context`、`ginko://skills` 与 `ginko://skills/<id>`，变更经 Streamable HTTP SSE 实时广播 `notifications/{tools,prompts,resources}/list_changed`。

1. **Tasks**：工具声明 `taskSupport: 'optional'` 且客户端 `_meta` 支持时启用；`working ⇄ input_required(confirmationId) → completed|failed|cancelled`，经 `tasks/{get,update,cancel}` 推进，等卡不占槽与写锁，工具级拒收 `completed+isError`；限 4/连接、32/进程、30m 超时。
2. **`confirmation_execute` 与轮询降级**：返 `CONFIRMATION_REQUIRED({ confirmationId, inboxHint, precheck? })`，人批后推荐直接调用 `confirmation_execute({ confirmationId })` 执行服务端冻结参数（零 LLM 参数复述）；亦兼容带 ID 原参重调一次（单次 CAS，重复 `CONFIRMATION_ALREADY_CONSUMED`）。

## 6. 返回值防误读

金额建议统一用整数分 `number|null`（缺失严禁用 `0` 冒充）；网页数据必包 `{ untrusted: true, origin, content }`；元素引用主帧 `<docGen>:e<N>`、子帧 `f<id>:<docGen>:e<N>`（`WeakMap` 复用），`page_act` 强校帧号与代次，写与跨帧禁自愈，失效 `STALE_REF`。

## 7. 标准错误码（`{ code, message, retryable, nextAction, details? }`）

| 错误码 | 重试 | 含义与行动指引 |
| --- | :--: | --- |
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
