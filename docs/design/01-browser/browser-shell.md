# 浏览器壳层设计、视觉图谱与前端纪律

> **定位**：壳层骨架与锁定尺寸、Z-Order、日常浏览与快捷键、防错号与粘贴拦截、收件箱与一站式 MCP 配对/CLI、前端纪律与改动路由。
> **不管**：会话（`session-model.md`）；标签（`tab-model.md`）；窗口计划器与三渲染器（`window-and-surface.md`）；控制面（`../02-control/control-plane.md`）。

状态：现行（M1 验收，`0056`/`0057`/`0064`/`0066` 与 `ginko` CLI 已同步）。

## 0. 速览

- **骨架与视觉**：中性底 + 唯一圆角主卡（`rx=12`，`OUTER/GUTTER=10`），锁定 `48px` 顶栏、`208/52px` 左轨、`52px` 顶带（`y=100`）；样式真源 `apps/desktop/src/shell/styles.css`（§1）。
- **日常浏览与防错号**：仅 `http(s):`、原生右键与完整快捷键（紧急收回 `Cmd/Ctrl+Shift+Backspace`，§2）；10 色三锚点与跨会话粘贴拦截（I8，§3）。
- **审批、配对与纪律**：收件箱唯一审批 + 回环 HTTP/`ginko` CLI 接入（§4）；零本地权威态、改动路由与视觉护栏见 §5。

## 1. 骨架、锁定尺寸、Z-Order 与视觉语言

### 1.1 分区布局与锁定尺寸（`uiScale = 1` CSS px）

- **窗口与顶栏（`TopBar.vue` / `TabStrip.vue` / `WindowControls.vue`）**：默认 `1280×860`（最小 `960×620`）；Linux 纯无边框 `frame: false` + Layer 0 壳层自绘右上三键（杜绝原生 WCO 覆盖 Layer 4 模态层）；Windows 无边框 + `titleBarOverlay`（`round(48*uiScale)-1`，WCO `138`）；Win/Linux 左 `52px` 四杏标；macOS `hiddenInset` + 红绿灯 `{16,18}`。顶栏 `48px` 无品牌字，标签起点对齐右卡左沿 `228→72px`（macOS `86px`，`220ms`）；标签 `144→96×32`（固定 `36×32`），满 50 禁 `+` 硬留 `≥44px` 拖拽，非激活 hover 且 `≥112px` 显 `×`。
- **左轨与右主卡（`Sidebar.vue` / `App.vue`）**：左轨透明无右线 `208/52px`，单白卡焦点——已启动平台卡（`36px`，零启动隐藏）、会话列表（`40px`，置顶与跨组拖拽；收齐 `28×28` chip + `3×14` 竖条）、底栏设置胶囊与折叠圆。右主卡 `rx=12` 三态 `rightView`：`session`（`52px` `AddressBar` + `0/30px` `BookmarkBar` + `PageViewport` `rx=11` + `MirrorOverlay`）、`package`（`PackageWorkspace` 占位，Layer 1 `PluginWebContentsView` 加载 `ginko-pkg://<id>/` 渲染自带 `52px` 页头）、`settings`（`52px` 页头 + `192px` 二级侧导 + 5 组 13 项设置含密码）。**三态顶带恒 `52px`（`y=100`），顶栏标签常驻。**
- **视觉语言（真源 `apps/desktop/src/shell/styles.css`）**：默认浅色；深浅色板、10 身份色（`.identity-*`）与五种浮层皮均定义在 `styles.css`；`html 16px`/`body 14px`，`@theme` 整数 `12/13/14/16/18/20px`；动效 `220ms`/`120ms`/慢呼吸 `2.6s`；内联 SVG（11–15px）禁图标库与 Emoji。

### 1.2 Z-Order 与零抖动

Z-Order 唯一权威在 `main` `planWindowViews`（`window-and-surface.md` §4.2–§4.3）。`find`、`popover:agent-tabs` 与 `inbox` 均走 Layer 4 `overlay`，主卡布局流仅留静态书签栏，保证网页视口 **零抖动**。

## 2. 日常浏览规格

### 2.1 地址栏、查找与原生右键菜单

- **地址栏**：`http(s)://` 直达，合法域名/`localhost`/IPv4 补协议，危险协议（`javascript:`/`file:`/`data:`/`blob:`/`chrome:`/`view-source:`）拦截红框，余走默认搜索引擎。左为导航键、可选常驻主页钮与协议/站点权限钮，右为 `☆/★` 与 7 项可常驻工具图标（全栏共 8 项 `AddressBarPinKey`；活跃态 Agent/待确认/下载强显）；网络/证书（禁绕 HSTS）/崩溃显内置重试页。
- **页内查找（`Cmd/Ctrl+F`）**：Layer 4 右上 `find`（`310×40`，无 catcher），实时 `findInPage` 显 `当前/总匹配`，与收件箱同开下移 `8px`，`Esc`/`×` 调 `find_stop`。
- **原生右键菜单**：网页内选中文本/可编辑区/`http(s)` 链接（新标签/**在其他身份打开**/复制记来源 §3.2）/图片/空白处（前后重载/收藏/**交给 Agent**/未借 ① **检查元素**）；壳层全覆盖标签（含空白处收藏全部标签）、侧栏身份、地址栏（**粘贴并前往**/复制完整网址）及书签/历史/下载/密码右键菜单。

### 2.4 键盘快捷键

| 动作 | macOS | Win / Linux | 备注 |
| --- | --- | --- | --- |
| 新建 / 关 / 恢复标签 | `Cmd+T`/`W`/`Shift+T` | `Ctrl+T`/`W`/`Shift+T` | 无标签不关窗，限当前会话 |
| 地址栏 / 查找(下·上) / 前后刷新 | `Cmd+L`/`F`/`G`(`Shift+G`)/`[/]`/`R` | `Ctrl+L`(`Alt+D`)/`F`/`G`(`Shift+G`)/`Alt+←→`/`R` | 借出地址栏提示收回 |
| 切标签 / `1..9` / 切·建身份 | `Ctrl(+Shift)+Tab` / `Cmd+1..9` / `K` / `Shift+N` | `Ctrl(+Shift)+Tab` / `Ctrl+1..9` / `K` / `Shift+N` | `9` 末标签；关窗 `Cmd/Ctrl+Shift+W`；侧栏 `Cmd/Ctrl+B` |
| 收藏 / 历史 / 下载 / 书签 / DevTools | `Cmd+D`/`Y`/`Shift+J`/`Opt+B`/`Opt+I` | `Ctrl+D`/`H`/`J`/`Shift+O`/`Shift+I`(`F12`) | `Cmd/Ctrl+Shift+B` 书签栏；检查元素 `Cmd/Ctrl+Shift+C` |
| **紧急收回** | `Cmd+Shift+Backspace` | `Ctrl+Shift+Backspace` | 两段收回（连按两次 `Esc` 同效） |

### 2.5 书签、历史、下载与托盘关闭

双作用域书签栏（左 `global` 一级，右带 `6px` 色点 `session` 一级；支持中键后台打开、跨区与入夹拖拽排序、标签/锁标拖入收藏、右键多级移入文件夹与 `popover:bookmark-editor` 就地编辑；全局书签仅查当前身份 `site_favicons` 防泄漏；Chrome 导入默认全局）；历史游标 + 定高虚拟滚动 + 按天折叠；下载记 `sessionId` 顶栏显进度；全量管理归设置「个人数据」。关最后窗默认 A 隐藏进托盘（`hidden` 不断流），B 退出（后台任务先确认），无托盘按 B。

## 3. 防错号与跨会话粘贴拦截

### 3.1 常驻身份锚点

① 窗口标题 `[身份名] — 页面标题`；② 侧栏会话行色条与色点；③ 标签左槽优先站点图标，无图回退 `7px` 身份色点。

### 3.2 跨会话粘贴拦截（I8）

`main` 维护内存 LRU `ClipboardOriginRegistry`（≤20 条、TTL `CLIPBOARD_SOURCE_TTL_MS`，不落盘），记录复制 `http(s)` URL 的 `fromSessionId`。身份 B 地址栏粘贴前往且 `A !== B` 时拦截弹路由确认（B 打开 / 切 A / 新窗 A）；右键跨身份与书签同规。

## 4. 收件箱与一站式 MCP 配对

### 4.1 跨窗口收件箱与审批入口

全局收件箱为唯一审批入口，聚合确认卡、借用申请、`needs_human` 与 M3 草稿；顶带护盾在 `inboxCount > 0` 时强显琥珀慢呼吸角标直连非模态 `InboxDialog`。

### 4.2 一站式接入与权限管理

`⚙︎ 设置 → Agent 配对与授权` 集成：① 回环 HTTP 固定端口设置（默认 `47821`，`mcp_setHttpPort` 热重绑与冲突告警）；② 原地 4 步接入向导（生成一次性 `ginko_pat_*` 仅存 `sha256`、一键复制 AI 接入提示词、实时握手变绿侦测、可选快速授权，关后清零明文）；③ 凭据级四范围 × 二深度 Grant 面板（`grant_admin_*`）与 3s 二次点击删除；④ 轻量 `ginko` CLI 状态与 `~/.local/bin/ginko` 一键 PATH 安装（`cli.*`）。

## 5. 前端硬纪律、视觉护栏与改动路由

- **硬纪律（I9/I13）**：`src/shell/` 禁 `electron`/`node:*`/DB，纯快照驱动；业务 100% 经 `window.ginko.invoke` 走 `ControlGate`；插件视图 `null` 渲 `—` 禁 `val ?? 0`；镜像与拦截层输入不转网页；平台清单由 `app.installedPackages`/`startedPackageIds` 投影。
- **护栏（`check:ui`）**：禁 `<style>`、静态 `style="..."`、裸色值、`text-[Npx]`、`animate-pulse`、跨视图 `blur`、`window.confirm`/`alert`（用 3s 二次点击）与 Emoji 图标；动态 `:style` 白名单在 `scripts/ui-rules.config.json`。
- **改动路由**：颜色/字号改 `styles.css`；顶栏/WCO 改 `TopBar.vue` + `contracts/window-chrome.ts` + `window-host.ts`；新增浮层同步 `contracts/surface.ts` + `overlay-registry.ts` + `window-and-surface.md` §5.4；内置页在 `src/pages/**`（CSP 零内联）；改完跑 `check:ui` → `check:docs` → `m1:check`。
