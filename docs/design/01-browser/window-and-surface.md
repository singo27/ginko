# 窗口运行时、浮层、决定内核与双渲染器契约

> **定位**：原生多视图合成、窗口生命周期、视图计划器、浮层五轴与几何、决定内核、通知路由、焦点栈、双渲染器契约（R1–R6）、八类落位与 W/S 不变量。
> **不管**：壳层布局与快捷键（`browser-shell.md`）；Grant/确认卡（`../02-control/control-plane.md` §5）；出站流与轻量 `shell-ipc`（`../event-plane.md` §2–§5）。

状态：现行（v0.6.0 已收口为 `chrome` / `overlay` 双渲染器独立构建入口与 6 原生槽位，并将确认卡与决定收敛至单一 SQLite 审批引擎；暂缓项 `inline`/OS 通知、`theatre` 见 `../../state/status.md` §3）。

## 0. 速览

- **合成与计划器**：Z-Order = `contentView.children` 序，整矩形命中无穿透；6 槽位由纯函数 `planWindowViews` 唯一求解，`WindowHost` 只 diff（§1、§4）。
- **浮层、决定与通知**：`slot/modality` 由 `band` 推导，同槽至多一不相交 hull（§5）；决定与确认卡共享单一 SQLite 审批引擎并 CAS 单次留痕（§6）；通知并入 `overlay` 投影（§7）；焦点栈 `pointer` 不夺焦（§8）。
- **双渲染器与不变量**：`chrome` / `overlay` 独立入口（`chrome.html` / `overlay.html`）共用轻量运行时、按 `viewKind` 切片与双白名单（R1–R6，§9）；八类落位与 W/S 不变量见 §10。

## 1. 原生合成事实与分层

`BaseWindow` 下各 `WebContentsView` 为独立文档，跨视图经 `main` 通信；Z-Order = `contentView.children` 序；整矩形命中无 `setIgnoreMouseEvents` 穿透；禁渲染器定坐标或 `setBounds`。核心对象：`WindowRecord`（§3）· `content: { kind, route }` · `slot`（§4）· `surface`（§5）· `FocusOwner`（§8）。

## 3. 窗口记录、生命周期与寻址

真源 `packages/desktop-contracts/src/window.ts`（`WindowRecord` 含 `windowId`/`kind`/`sessionId`/`lifecycle`/`generation`/`bounds`/`content`/`focus`/`surfaces`/`lastActiveTabId`；重载 `generation+1` 丢旧）。

### 3.2 生命周期与内容模式

`creating → ready → visible ⇄ hidden → closing → closed`（崩 `renderer_lost → reloading → ready`）：`ready` 需 `welcome` + 首帧 `contentRect`（`fail-open` 生产 400ms / 开发 3000ms）；`renderer_lost` 保记录/浮层/决定；`closed` 丢浮层清通知按 `kind` 处置决定；A 末窗 `hide()` 不断流，B/无托盘直关（后台任务先确认）。窗口与会话遵循 **1:1 独占**（目标会话已占窗则聚焦原窗），重启按 `window_sessions`（含 `content_json`）恢复最多 `MAX_RESTORED_WINDOWS` 窗。`content: { kind: 'browse' } | { kind: 'app', route: string | null }`：`main` 按 `kind` 切换浏览态，仅识别 `route` 的 `pkg:<id>` 前缀以互斥挂载 `plugin` 槽位（`ginko-pkg://<id>/`），其余子路由（如 `settings:*`）对 `main` 不透明（S3）。多窗口寻址：`显式 windowId > scope.sessionId 窗 > 焦点窗 > 无窗`；浮层与提示不落库，跨重启经唯一审批表 `approvals`（schema v12，由 `ApprovalEngine` 统一 CAS 驱动）恢复未过期无延续 pending（其余置 `expired`）。

## 4. 视图计划器与原生槽位

`planWindowViews(window, surfaces, notices): ViewPlan` 纯函数求解槽位矩形、页面可见性与 `focusOwner`；`WindowHost` 只 diff，未就绪（`contentRect===null`）隐 `page`。

### 4.2 六槽位、浮层矩形与布局缩放

- **六槽位（`ViewSlot`）**：`chrome`（底）→ `page` / `plugin`（互斥占 `contentRect`：浏览页 ≤1；`plugin` 走隔离分区 `ginko-pkg:<id>` 缓存保活已启动包、停包即毁）→ `devtools`（未借出浏览态与 `page` 切分 `contentRect`）→ `shield`（受控拦截层）→ `overlay`（浮层/模态/决定/合并后的通知投影，一不相交 hull，无浮层且无通知时 `0×0`）；内部与插件/DevTools 视图全 `sandbox: true`。空隐藏态自动 `setVisible(false)` + `setBackgroundThrottling(true)`。
- **浮层矩形**：`overlayRect = hull({s.rect} ∪ {catcher} ∪ {noticeRect})`；无浮层且无通知 `0×0`，`modality: 'window'` 铺整窗，仅浮层缩卡片；`catcher` 仅 `outside==='close'` 且覆内容区（`shield` 激活时同 tick 穿透 `handleShieldInput`）；右上并存 `find`/`inbox` 顺延 `8px`；禁按 `content.key` 分支。
### 4.5 度量与界面缩放（三单位域）

`ResizeObserver` + `rAF` 报 `view.metrics`（走轻量 `shell-ipc`），侧栏折叠走 `transition: 'capture'|'hold'|'commit'`（450ms 兜底，单次 resize）。六档 `uiScale`（85%–150%）作用 `chrome`/`overlay` 双壳层与 `plugin` 视图（`page` 独立）：UI 出口乘一次、CSS px 入口乘一次、`ui_moveSurface` 走 `DipDelta` 禁重乘；`overlay` 渲染前按 `OverlayProjection.uiScale` 将 DIP 除回 CSS px，WCO 高度由 `main` 单算。

## 5. 浮层模型

真源 `packages/desktop-contracts/src/surface.ts`（`Surface`、`SurfaceContentMap`）。

### 5.2 五轴推导、仲裁与两段式几何

- `slot/modality` 由 `band` 推导不可覆盖：`inline`→`chrome/none`（暂未实现拒）；`float`→`overlay/none|pointer`（崩 `drop`）；`modal`/`critical`→`overlay/window`（崩 `reload`，`critical` 挂起 `notice` 关后补发）。带 `decisionId` 浮层仅渲 `DecisionView` 回传 `ui_resolveDecision`。
- 仲裁：同槽同时刻一不相交 hull；嵌套必 `parentId`；无决定同键模态不叠，带决定模态可叠但下层 `inert`；冲突返 `INVALID_INPUT`/`CAPACITY` 不静默关（同键 toggle 除外）。
- 几何两段式：渲染器只报 `reportSurfaceMetrics` 与拖拽 `moveSurface(delta)`，翻转夹取由 `main` 求解。

### 5.4 内容契约（`SurfaceContentMap`，19 键）

`main` 校验、壳层注册表与五轴同源（`untrusted` 带框）：`modal`（6：`decision`/`http-auth`/`identity-switcher`/`identity-editor`/`identity-exposure`/`package-install`）、`floating-panel`（5：`inbox`/`find`/`password-save`/`password-autofill`/`omnibox`）、`anchored`（8：`popover:agent-tabs`/`bookmarks`/`bookmark-star`/`bookmark-editor`/`history`/`downloads`/`permissions`/`toolbar-item-menu`）。

## 6. 决定内核与确认卡边界

`DecisionRecord`（`kind: 'ui'|'security'|'grant'|'gate'`）：`pending → resolved | cancelled | expired | superseded`，CAS 消费一次，四终态全审计，安全类进 `cause`；`actionId` 与 `requiresReason` 在 `main` 校验、不回传权威数据。单决定最多绑一窗；关窗 `security` 转无呈现 pending 留收件箱，纯 UI 按 `cancelable` 取消；经 schema v12 唯一审批表 `approvals`（`category='decision'`，由 `ApprovalEngine` 统一 SQLite CAS 驱动）持久化，跨重启恢复未过期无延续 pending（其余置 `expired`）。

### 6.4 与确认卡统一收口

确认卡（`../02-control/control-plane.md` §5）与单次人决在 v0.6.0 统一由单一 SQLite 审批引擎与 `ResolutionCenter` 路由承接（统一表结构、真实 SQLite 条件 `UPDATE` CAS 与生命周期对账），**禁第二人决通道（S4）**。

## 7. 通知投影与路由

`OverlayProjection.notices`（上限 `3`）为并入 `overlay` 渲染器的只读投影态（S5，v0.6.0 已移除独立第三 `notice` 渲染器），队列/TTL/`dedupeKey` 在 `main`，`notice.show/hide` 可丢，`notice.reset` 禁复活。

### 7.2 NoticeRouter 与几何

`inline`（暂缓）；`overlay` 内右下角通知浮层（3–6s，同 `dedupeKey` ≥5s，≤3 条/分合并，不夺焦）；`os`（暂缓，零页面文本）；收件箱（不在场仅计数，永不升模态）。`critical` 挂起普通通知。几何：右下 `8px`、宽 `300px`、折 `68`/展 `160px`、总高 ≤ `340px`，手风琴展 1 条停 TTL，空态 `0×0`，不夺焦。

## 8. 焦点与输入路由

`FocusOwner = 'page'|'plugin'|'shield'|{surface}|'chrome'`：`main` 持 `focus[]` 栈，模态入栈关弹回，`pointer` 不夺键焦，通知不入栈，失/获焦不改栈，崩按 `可交互浮层 > shield > page > plugin > chrome` 恢复。`Esc`/`Tab`/`Enter` 仅 owner 消费，IME（`isComposing`）`Esc` 不关浮层；遮罩期下层 `inert`；托盘/Dock/第二实例经 `showWindow()` 复显隐藏窗。

## 9. 壳层双渲染器契约与 R1–R6

`chrome`（`index.html`）与 `overlay`（`overlay.html`）独立代码分割入口共用轻量 Pinia 运行时（仅 `overlay` 读 `OverlayProjection.uiScale` 做 DIP→CSS px 换算，承载全部浮层、模态与通知投影）：
- **握手与切片**：`main` 以 `webContentsId → viewKind` 为权威（`protocolVersion` 失配 fail-fast）；`ProjectionComposer` 借 `Store.domainVersion` 按域缓存并按 `viewKind` 切片下发（每片独立 `revision` 旧丢，空态未变跳 IPC）。
- **白名单与状态**：preload 仅曝 `window.ginko.{invoke,shellUi,onOutbound,hello,viewKind}`，preload+`main` 按 `viewKind` 双白名单校验（越权 `GRANT_DENIED`+审计）；高频 UI 几何/拖拽/Omnibox 走轻量 `ginko:shell-ui`；渲染器仅持 `projection`/`ephemeral`/`draft`；崩溃重载只增代次，不重放副作用。
- **R1–R6**：R1 一 `viewKind` 一运行时禁第二 store/键盘；R2 只读投影按 `revision`；R3 `SurfaceContentMap` 唯一真源；R4 `viewKind` 双白名单；R5 键盘仅 owner 消费不跨视图抢焦；R6 重载只改代次不改权威状态。

## 10. 八类落位与不变量（W1–W11 / S1–S6）

**八类落位**（网页弹窗见 `tab-model.md` §8）：Alert（`modal` 单动不可轻消）、Modal（`modal` 焦点陷阱）、Dialog（`modal`/`float`，禁子 `BrowserWindow`）、Popup（`float`+`anchored` 不夺焦）、Flash Notice（`notice`）、Growl（`os` 暂缓）、Lightbox（`modal` 仅栅格 `data:` 禁 SVG/脚本）、Theatre（`content.mode` 暂缓）。
- **W1–W11**：权威在 main（W1）；渲染器禁改几何与最终坐标（W2）；`slot/modality` 由 `band` 推导、求解禁按类型分支（W3）；模态单调阻断、`critical` 挂通知（W4）；同槽一 hull、嵌套必 `parentId`、提示不夺焦（W5）；owner 唯一、IME 不关浮层（W6）；决定 CAS 一次留痕不回传权威数据（W7）；崩溃按 `reload`/`drop` 处置（W8）；不可信带框、OS 通知零页面文本（W9）；禁子 `BrowserWindow`（W10）；A 模式 `hidden≠closed`、无托盘按 B（W11）。
- **S1–S6**：记录非视图树、`generation` 丢旧（S1）；`planWindowViews` 唯一求解、`WindowHost` 只 diff（S2）；除 `pkg:<id>` 槽位路由外 `route` 对 `main` 不透明（S3）；决定最多绑一窗、禁第二通道（S4）；提示投影态（S5）；视图计划/焦点/提示几何纯函数求解（S6）。
