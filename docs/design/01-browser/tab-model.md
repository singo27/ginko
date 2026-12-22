# 标签模型（拥有者 × 渲染方式、借出收回与保活）

> **定位**：三类标签组合、角色矩阵、借出与透明拦截层、两段收回、保活与 `watch`、OSR 镜像、`needs_human`、断连生命周期与受控原生 UI。
> **不管**：会话与常量（`session-model.md`）；壳层（`browser-shell.md`）；控制面（`../02-control/control-plane.md`）。

状态：现行（M1 验收；`watch` 结构化高敏写随 M2+ 推进）。

## 0. 速览

- **三组合禁互转**：① `human×visible`、② `client×visible`、③ `client×background`（无 `human×background`）；`WebContentsView` 与 OSR 永不互转（I5，§1）。
- **三态分离与两段收回**：借出 ≠ 租约 ≠ 连接；收回分「同步语义 + 有界结清」，**绝不先 detach**（I4，§3）。
- **保活、OSR 与原生 UI**：切页保活 ①②、闲置 ① LRU/TTL 回收（§4）；③ 走 2/24fps OSR 与只读镜像（§5）；受控原生 UI 统一阻断审计（§8）。

## 1. 两维三组合与核心边界

标签属唯一会话，类型真源在 `packages/browser-core/src/tab/types.ts`（`LendState` 六态 `requested/active/suspended/reclaiming/returned/expired`、`TabMountState` 三态 `active_in_window/parked_keepalive/detached_idle`）：
- **① `human×visible`**（人控 `WebContentsView`，借出叠 `shield`+胶囊）；**② `client×visible`**（拥有者控，叠 `shield`+接管条）；**③ `client×background`**（离屏 OSR `BrowserWindow`，不抢焦，人仅看只读镜像）。
- **三边界**：① 渲染永不互转（I5）；② 预览与接管分离——点胶囊只查看，点「接管」或按拦截层/镜像才吊销租约（接管 ② 原地转 `owner='human'`，接管 ③ 停后台同会话新开 ①）；③ 借出（授权，`lendGen` 冻卡）≠ 租约（单调用围栏）≠ 连接（断连不立即收回，§7）。

## 2. 跨角色可见性与权限矩阵

`C`=拥有/借用方，`D`=同会话他客户端，`S`=调度器（均先过 Grant）：

| 标签态 | 人 | `C` | `D` | `S` |
| --- | --- | --- | --- | --- |
| ① 未借出 | 全控 | — | `list`/只读快照截图/`requestLend`；输入/`close`/`activate`→`NOT_LENT` | 不可见 |
| ① 借 `C` | 看/收/关 | `act.lent`：导航/快照/输入/动作 | `list`/只读快照；输入/申借→`TAB_BUSY` | 不可见 |
| ② `C` 可见 | 看/接/关 | `act`：`close`/`activate`+导航/输入 | 不可见 | 不可见 |
| ③ `C` 后台 | 镜像/接/关 | `act` 全部 | 不可见 | 仅自有 ③ |

结构动作（固定/静音/拖拽排序/关其他/右键/恢复关闭）全为 `human-only`。**读未借 ① 三铁律**：① 绝不挂 CDP（隔离探针脱敏 + `capturePage`，I12）；② 必写只读审计；③ 显 3s「已被〈客户端〉读取」角标。空图或未水合截图返 `SCREENSHOT_UNAVAILABLE`。

## 3. 借出与两段式收回

### 3.1 借出入口与跨域收回

① 人主动交出（右键/地址栏 `tab_lend`，`human-only`）；② 客户端申借（`tab_requestLend`，`read` 档进收件箱，人批 `tab_approveLend` 生效，拒返 `GRANT_DENIED`）。借出自动暂闭该页 DevTools 防 CDP 独占冲突，并赋该 `tabId` 临时 `act.lent`（冻结 `lentOrigin`，借出 ≠ `platform.write`）；顶层主框架跨域导航时自动按 §3.3 两段收回并审计提示，关标签即失效。

### 3.2 透明拦截层（`shield`）隔离

① 借出或 ② 显示时，`main` 在 `page` 正上方叠等大透明 `shield`：CDP `Input.*` 直达底层，人键鼠只命中 `shield`；`pointerdown`/`keydown` 每次经 `invoke` 上报（同按幂等），resize/折叠同帧同步 `bounds`；`shield` 绘微环与顶胶囊，不占 overlay hull。

### 3.3 两段式收回（Reclaim）

触发：`shield` `pointerdown`/`keydown`（吞 `pointermove`/`wheel`）、胶囊按钮、`Cmd/Ctrl+Shift+Backspace`（或连按两次 `Esc`）、关标签。**唯一例外**：失焦→获焦后 `ACTIVATION_GRACE_MS`（400ms）内首击 `pointerdown` 仅提示「再点一次收回」（每周期一次），`keydown` 永不豁免。

因 `debugger.detach()` 会放行挂起 `Fetch`，收回**严禁先 detach**：
1. **同步语义收回（不 `await`）**：`appendIntent('reclaim_intent')` `fsyncSync`（败拒）→ `LeaseManager.revoke`（`generation+1` → `LEASE_LOST`）→ 作废闸门卡并 `Fetch.failRequest('BlockedByClient')` → `detachShield()`（接管 ② 转 `human`）→ 焦还网页 → 置 `reclaiming`、未决卡 `superseded`。
2. **有界结清（异步，上限 `RECLAIM_NETSETTLE_MS`）**：等全 `failRequest` settle 后再 `debugger.detach()` → 非激活 `parked_keepalive` ① 退回 `detached_idle` → 写 `reclaim_done` 落 `returned`。①② 超时保 CDP 进 `reclaim_stuck`；接管 ③ 必毁 OSR 释配额并记 `takeover_background_unsettled`。

## 4. 承载保活与观看模式

### 4.1 `SessionRuntime` 与常规保活（`presence: 'none'`）

标签、分区、OSR 与闸门驻留按 `sessionId` 管理的 `SessionRuntime`（无窗可驱 ③，关他窗不连坐）。冷启仅水合激活 ①，余建元数据壳（激活/借出/`snapshot`/`read` 时水合）；未借 ① 切走卸为 `detached_idle`，超 `MAX_LIVE_IDLE_HUMAN_VIEWS`（LRU）或 `IDLE_TAB_DISCARD_MS` 回收（激活/借出/租约/发声/加载/固定/脏输入豁免）。借出 ① 与 ② 切走入 `parked_keepalive`（`backgroundThrottling: false`，保视口），**绝不销毁**；在场判定不信网页 Visibility API。

### 4.2 观看模式（`presence: 'watch'`）

限 ② 或借出 ①（③ 自动开 ②）。需同满足：窗可见非最小化、浏览态、`active_in_window`、未锁屏休眠。不满足即步边界暂停并入收件箱（`input_required(presence)`）；`PRESENCE_WAIT_MS` 内回看续行，超时 `PRESENCE_REQUIRED`。

## 5. 后台标签（OSR）与镜像

视口 `1280×800`（DPR `1.0`），上限 `MAX_BACKGROUND_TABS_GLOBAL`。闲置 `2fps`、镜像 `24fps`（升帧必 `invalidate()` 防空白）；崩溃自动重建；脏帧经 `ginko:out` `latest` 单槽覆盖以二进制 `Uint8Array` JPEG 传递，壳层 `<canvas>` `createImageBitmap` 绘制。

## 6. 需要人处理（`needs_human`）

③ 遇登录/风控/接管入收件箱并轻提示（禁弹窗抢焦），点「在此处理」在同会话新开 ① 完成后登录态入共享分区（真探测指纹变才增 `identityEpoch`），③ 重载续行。②/借出 ① 由顶胶囊提示，点页即收回处理。

## 7. 断连与崩溃生命周期

人关未借 ① 记 `recently_closed`（≤20）；关借出 ①/②/③ 先两段收回；客户端 `tab_close` 仅自有 ②/③。借出 ① 断连转 `suspended`（`LEND_GRACE_MS`），吊销租约与未决卡，宽限内同 `clientId` 原令牌重连回 `active`，到期收回。② 断连标「已断开」可重连或人关；空闲 ③ 释放，运行中跑完销毁；单标签崩显重试页，③ 记 `script_error`。

## 8. 受控标签原生 UI 策略

全 `web-contents-created` 挂 `setWindowOpenHandler` deny；受控标签（②/③/借出 ①）保守拦截审计，未借 ① 原生：

| 能力 | 受控标签（② / ③ / 借出 ①） | 未借 ① |
| --- | --- | --- |
| JS 对话框（`alert`/`confirm`/`prompt`） | 自动 dismiss + 审计；需人工转 `needs_human` | 原生 |
| `window.open` / `_blank` | deny，转「在此处理」；OSR 禁弹窗 | 同会话新标签 |
| 全屏 / 指针锁 / 拖放 / `<input type="file">` | 全部拒并审计；上传返 `NEEDS_HUMAN` 转 ① | 原生 |
| `beforeunload` / 失焦重激活 | `will-prevent-unload` 放行不阻收回；焦点看门狗回焦 `shield` | 原生 |
| HTTP 认证（401/407） | 拒并审计（转受控/切身份即作废在途质询），②③ 标 `needs_human(login)` | Layer 4 `http-auth` |
| 下载（`will-download`） | 非 `http(s)` 阻断；绑包会话校验完整重定向链仅放 `origins`+`allowedHosts`，`generic` 保危险扩展名确认 | 原生（危险扩展名确认） |
