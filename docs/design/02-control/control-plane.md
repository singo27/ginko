# 控制面：注册表、Grant、确认卡、写闸门、审计与常量

> **定位**：`02-control` 策略引擎唯一正文——能力对等与七档、Grant 与三表红线、单一 SQLite 审批引擎与确认卡、`session.webRequest` 写闸门、两阶段异步审计、脱敏遮罩与策略常量真源。
> **不管**：MCP 传输、工具表与错误码（`mcp-protocol.md`）；威胁与 S1–S8（`security.md`）；租约与并发常量（`../01-browser/session-model.md` §5）。

状态：现行（v0.6.0 已落地 `ajv` 预编译 JSON Schema、`tldts` 真 PSL、单一 SQLite 审批引擎、`session.webRequest` 写闸门、单一串行异步 `AuditLog` 与 `plugin_ui` 独立调用方隔离）。

## 0. 速览

- **统一入口与七档**：`ControlGate` 唯一承接 `human` / `plugin_ui` / `client` / `scheduler`，零私有写 IPC（§1）；七档由注册表写死，`human-only` 不导出 MCP（§2）。
- **授权与审批**：Grant 语义（`tldts` 真 PSL）、三表红线与模板预设（§3）；越界非 `read` 走单一 SQLite 审批引擎与六要素卡单次条件 `UPDATE` CAS 消费（§5）。
- **防线与常量**：Electron 原生 `session.webRequest` 写端点闸门（§6）、两阶段单一异步队列审计（§7）、脱敏遮罩（§8）与策略默认常量唯一真源（§9）。

## 1. 客户端与能力对等

控制面驻 `main`，由静态目录（`capability-catalog.ts`）、可逆 `CapabilityRegistry`（`bind` 静态 + `register` 伴生 `<pkg>_*`，均返 disposer）、`ajv` 预编译 Schema 校验、策略引擎、单一 SQLite 审批引擎与只追加审计构成，零模型调用。

- **四类调用方**：`'human'`（壳层与原生菜单，唯一可调完整 `human-only`）、`'plugin_ui'`（`ginko-pkg://<id>/` 隔离插件视图，带 `packageId` 强绑定归属与白名单隔离）、`'client'`（外部 MCP 与伴生凭据）、`'scheduler'`。
- **唯一 `ControlGate`**：全部入口同路经 `ajv` 校 `inputSchema`、首检 `isBound(id)`（未绑 `STAGE_UNAVAILABLE`）、按 `pkg.entityBindings` 反查 `entityRef→sessionId`、人侧补窗口目标、白名单脱敏。`capability-parity.test.ts` 断言壳层 ⊆ 注册表，外部可见与伴生专用工具分别通过 `tools/list` 按角色导出；高频 UI 几何/拖拽走轻量 `shell-ipc`，`viewAction: true` 不导出（I13）。

## 2. 七档能力分类

由注册表按「能力×标签」静态定档，禁入参或网页覆盖，各档互不包含：

- **`read`**：只读与申借/申权（自描述白名单恒放行，越界 `GRANT_DENIED`）。
- **`act` / `act.lent`**：自有标签导航输入与三原语 / 借出 ① 导航输入（借出自动授，非借用方 `TAB_BUSY`/`NOT_LENT`）。
- **`platform.write` / `data.write`**：外部平台写与闸门写 / 写插件业务数据（如插件动态导入工具）。
- **`system`**：配置/书签/历史/草稿/计划（`safeDegrade` 如 `grant_revoke`/`tab_release` 免卡）。
- **`human-only`**：授权审批、交夺控制、删身份、决定解析、端口/CLI 与插件商店启停（`ui_resolveDecision`/`grant_admin_*`/`mcp_setHttpPort`/`cli.*`/`pkg.{start,stop,store.*,install,upgrade,rollback,uninstall}`/`tab_lend` 等），MCP 工具面不存在（I16）。

## 3. Grant 契约、三表红线与模板

### 3.1 Grant 语义与控制面三表（代码真源 `policy.ts` / `schema.ts`）

- **范围**：`scope.sessions` 显式 ID（禁 `'*'`；跨身份/多会话联合目标须同时覆盖全部关联 `sessionId`）；`origins` 区分 `[]`（无站）与 `'all'`（仅人建，红标，限 `https` 或 `http://localhost`；`https://*.<domain>` 子域通配基于 `tldts` 真 Mozilla Public Suffix List〔含 Private Domains〕拦截公共托管域/二级公共后缀/IP/`localhost`）；`allSessions`、`excludeSessions`、`allSessionEntities` 与动态只读通配 `plugin:*:read` 均仅限 `human-only` `grant_admin_create` 写入。
- **全局书签与端点**：`scope.global` 缺省 `false`，读全局须显式 `true`，写全局必出标注「全局书签」卡且仅「仅这次」。写闸门唯一授权单位为 `endpoint:<pkg>.<endpointId>`（禁裸 `platform.write`）。多 Grant 独立求值，撤销即时生效，M1 不建写 Grant。
- **三表红线**：`pairings`（`token_sha256 UNIQUE` 零明文）；`grants`（`presence CHECK`）；`approvals`（schema v12 唯一审批表，统一承载 `category='confirmation'` 与 `category='decision'` 并由 `ApprovalEngine` 执行严格 SQLite CAS：冻结 `target_json`、`params_hash` HMAC、`frozen_params_json` `[REDACTED]`+HMAC、`params_redacted_json`/`six_elements_json` 纯 `[REDACTED]`；明文参数仅驻 `main` 内存，**重启时 `pending`/`approved_once` 确认卡全置 `expired`，崩溃残留 `consuming` 卡逐条 CAS 恢复并写 `result_unknown` 审计且联动 `ControlGate.recordResultUnknown`**）。

### 3.2 默认模板与四层权限预设

TTL 为 `GRANT_TEMPLATE_TTL_DAYS`（§9），范围默认全空：① **只读模板（`readonly`）**（15 项浏览只读，不含 `plugin:*:read`）；② **操作模板（`autobrowse`）**（① + 自有标签与 `page_act`/导航，**不含 `platform.write`/`page_evaluate`/`history_clear`/`settings_update`/全局书签写**）；③ **伴生 RPA 模板（M2）**（空作用域心跳 `COMPANION_HEARTBEAT_CAPABILITIES` + 强制显式 `sessions`/`origins` 禁 `'all'`/`entities` 的后台三原语 `COMPANION_COLLECT_CAPABILITIES`）；④ **投放（M2+ 预留）**（显式端点 + 资金 `watch` + 幅度频次上限）。人工管理面板（`grant_admin_create`）映射为 **四范围**（单页 `lentOrigin` / 单站点 `site` / 单身份 `session` / 折叠全浏览器 `all_sessions`+`excludeSessions`）× **二深度**（`readonly`/`operate`，`session`/`all_sessions` 自动附 `plugin:*:read`），永久锁死不抢未借 ①、文件上传转人工、写闸门与 `human-only` 不放开。

## 4. 平台写双轨

1. **结构化动作（M2+，`../03-packages/packages.md` §3）**：`Grant+watch → 会话/实体在途互斥写锁（EntityWriteLockRegistry，竞态返 SESSION_BUSY） → 身份重检 → 读现值校边界 → 签名请求 → 回读 → 审计补偿 → 释锁`；`requiresWatch` 未满足触发 `WATCH_REQUIRED` 确认或 `PRESENCE_REQUIRED` 暂停（S12）。
2. **`session.webRequest` 写端点闸门**：在 Electron 会话网络层同步拦截触达的平台写请求（含 Service Worker / Worker 无 `webContentsId` 保护），与 `ControlGate` 共享同一会话/绑定实体互斥在途写锁及 `requiresWatch` 在场核验（§6）。

## 5. 六要素确认卡、单一执行者与渐进授权

### 5.1 触发、六要素与预检冻结

越界非 `read`（`safeDegrade` 除外）与 §6 闸门写生卡进收件箱。六要素机械拼装，`reason` 放末栏不可信框：① 要做什么；② 对象范围（身份/URL/实体/预检）；③ 档位与副作用（`platform.write` 红标；绑店无端点由 `writeGateStatus:'entity_bound_no_endpoints'` 驱动警示条中文明示）；④ 撤销/补偿；⑤ 冻结脱敏参数；⑥ 来源与不可信 `reason`。生卡前先落盘 `audit.intent`（失败不生卡）。`data.write` 零副作用预检（超时 §9），摘要透传入卡与 `CONFIRMATION_REQUIRED.details.precheck`。

### 5.2 单一执行者与卡状态机

`pending ─仅这次─▶ approved_once ─CAS─▶ consuming ─▶ consumed`；`pending ─今天/以后─▶ approved_grant`；`pending|approved_once ─▶ rejected|expired|superseded`。仅 `consuming` 具执行权，`consumed` 永不重开。

- **双模消费（`mcp-protocol.md` §5）**：Tasks 工具挂 `input_required(confirmationId)` 批后 `tasks/get` CAS 续跑；轮询工具返 `CONFIRMATION_REQUIRED`，带 ID 原参重调校 `params_hash+target_json+lendGen`（失配 `PARAMS_MISMATCH`，重复 `CONFIRMATION_ALREADY_CONSUMED`）。
- **失效与限流**：超 `CONFIRMATION_TTL_MS` 返 `CONFIRMATION_EXPIRED`；关标签/借出租约身份变更/断连置 `superseded`。按 `(client_id,mode,capability,target_json,params_hash)` 复用未过期 `pending`，受 §9 并发与建卡速率限制（超限 `CAPACITY`），卡仅生卡端可见消费（他端 `NOT_FOUND`）。

### 5.4 渐进授权与四按钮

全 `human-only`：**本次允许**（所有非 `read` 与闸门写）、**今日允许**（当日 `23:59:59`，非写）、**始终允许**（§9 TTL 或永久，非写）、**拒绝**（`GRANT_DENIED`）。UI 平铺展示 `[本次允许]` `[今日允许]` `[始终允许]` `[拒绝]`（按卡约束显隐），所建 Grant 必绑本次 `sessions`/`origins`。

## 6. 写端点闸门（`session.webRequest`）

在 Electron 原生 `session.webRequest.onBeforeRequest` 同步拦截受控标签（②/③/借出 ①）及已绑规则会话的写请求（彻底替代早期 CDP `Fetch.enable` 挂起方案，不触发页面反调试且彻底覆盖无 `webContentsId` 的 Service Worker/Worker 逃逸路径；未借 ① 无写规则不干预 I12）。

- **一次性通行票据与规范化**：请求 URL 在匹配规则前执行 `%XX` 严格规范解码（拒双重编码与畸形编码 fail-closed）、折叠 `//` 与点段；`WriteGatePass` 放行强制绑定规范化 `origin`、`normalizedPath`、`method`、`tabId`、`clientId` 与防碰撞 `bodyHash = sha256("<byteLen>:" + rawBody + "\n" + canonicalQuery)`，获批后单次 CAS 消费，未持票写请求立即 `cancel: true` 并签发去重确认卡。
- **三态写保护**：`active`（`strictGate` 阻未声明非 GET/HEAD/OPTIONS）；`entity_bound_no_endpoints`（绑店无规则，锁 `page_evaluate`、放行网页并在 `session_status`/`page_act`/卡三处披露）；`unprotected`（`generic` 写观察审计）。收回同步吊销租约并衔接 `webRequest` 在途写锁；`page_act` 命中闸门返 `held`+`interceptedWrites`。

## 7. 两阶段审计与哈希链

`main` 只追加写 `<userData>/audit/audit-YYYY-MM.jsonl` 与 `audit/media/`，无删改 API，与诊断日志分离：

- **两阶段与单一异步持久化队列**：非 `read` 先写 `audit.intent` 确认落盘（全路径收敛至单一串行异步持久化队列 + `fdatasync`，主线程零 `fsyncSync` 阻塞，败拒 `STAGE_UNAVAILABLE`），执行后写 `audit.result`（复用待决卡记 `deduplicated` 闭合；落盘败置 `result_unknown` 同步写入 `ControlGate.resultUnknownBlocked` 熔断非人重试并弹持久人类告警；媒体先 `fsync` 临时文件原子 rename）。读未借 ① 写轻量行。
- **跨月续链、轮转与白名单**：安装级单调 `auditSeq` + `prevHash`/`hash`（跨月新文件首行 EOF 截断恢复时回溯上月有效日志末尾 `seq`/`hash` 续链，`worker_threads` 流式 `verifyChainAsync`）；启动与定时周期触发 `AuditLog.rotate()` 清理超期/超额 `media/` 并标 `mediaPurged:true`，`.jsonl` 永留；`audit_list` 支持 `beforeSeq` 分页、`callId` 折叠与 `traceId` 跳诊断。`auditFields` 必在 `inputSchema` 内，URL 仅留 origin，`value` 恒 `[REDACTED]`，通用/写/闸门字段零明文。

## 8. 敏感参数与截图脱敏

五类敏感输入（`password`/`otp`/`payment`/`id`/`address`）及 `secret`/`csrf`/`token`/`api-key` 全链路脱敏：探针 `snapshot`/`read`/`occludedBy.name` 同源置 `[REDACTED]`（可编辑含 `card` fail-closed）；截图聚主/可见子帧敏感矩形（禁跨次缓存、无响应子帧整框遮罩）→ `worker_threads` 不可逆遮罩编码，失败不落盘返 `SCREENSHOT_UNAVAILABLE` 禁降级；`frozen_params_json` 存 `[REDACTED]`+HMAC（密钥存 `safeStorage`，Linux 无钥匙串仅驻内存并擦残留）。

## 9. 策略默认常量表（单一真源，`packages/browser-core/src/limits.ts`）

浮层/提示常量在 `packages/desktop-contracts/src/surface.ts`，并发/收回常量见 `../01-browser/session-model.md` §5.2：

| 分组 | 常量与默认值 |
| --- | --- |
| 确认卡与闸门 | `CONFIRMATION_TTL_MS=900_000` · `GATE_SUSPEND_TIMEOUT_MS=60_000` · `MCP_SHORT_WINDOW_MS=3_000` · `PRECHECK_TIMEOUT_MS=5_000` · `MAX_PENDING_CONFIRMATIONS_PER_CLIENT=8` · `CONFIRMATION_CREATE_RATE_PER_CLIENT=20/60_000` · `GATE_AUDIT_RING_SIZE=256` |
| 浮层提示交互 | `SURFACE_DECISION_TTL_MS=120_000` · `NOTICE_DEFAULT_TTL_MS=6_000` · `NOTICE_MAX_PER_WINDOW=3` · `READ_TAB_HINT_MS=3_000` · `CLIPBOARD_SOURCE_TTL_MS=1_800_000` |
| 审计与诊断 | `AUDIT_MEDIA_RETENTION_DAYS=90` · `AUDIT_MEDIA_MAX_BYTES=5GB` · `DIAG_LOG_MAX_FILE_BYTES=10MB` · `DIAG_LOG_RETENTION_DAYS=14` · `DIAG_LOG_TOTAL_MAX_BYTES=200MB` · `DIAG_LOG_FLUSH_INTERVAL_MS=200` · `DIAG_LOG_FLUSH_BYTES=64KB` |
| 授权写与计划 | `GRANT_TEMPLATE_TTL_DAYS=30` · `WRITE_MAX_RELATIVE_DELTA=0.20` · `WRITE_MAX_PER_ACCOUNT_PER_HOUR=5` · `SCRIPT_RUN_MAX_PER_IDENTITY_PER_HOUR=12` · `PLAN_CATCHUP_MAX_DAYS=7` |
| 探针与等待 | `PAGE_SNAPSHOT_MAX_NODES=2_000` · `PAGE_SNAPSHOT_MAX_CHARS=262_144` · `PAGE_READ_MAX_CHARS=131_072` · `MAX_PROBE_FRAMES=16` · `MAX_PROBE_FRAME_DEPTH=4` · `SUBFRAME_PROBE_TIMEOUT_MS=1_500` · `NETWORK_IDLE_QUIET_MS=500` · `NETWORK_IDLE_STALE_REQUEST_MS=30_000` |
