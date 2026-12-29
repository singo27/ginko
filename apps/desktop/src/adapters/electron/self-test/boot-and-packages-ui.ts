/**
 * 冷启动默认会话、0056 壳层布局、示例插件包（安装 / 伴生 / PluginWebContentsView / 窄桥 / 启停）与首帧生命周期门控自测。
 */
import { app, type WebContents } from 'electron'
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { WINDOW_TOP_ROW_HEIGHT } from '@ginko/desktop-contracts'
import { readSandboxFlag } from '../window-host'
import { assert, HEADLESS, sleep, waitFor } from './helpers'
import type { Phase1SelfTestContext } from './types'

export async function runBootAndPackagesUiSuite(ctx: Phase1SelfTestContext): Promise<void> {
  const { deps, record, invoke, invokeOk, exec, execOverlay, pluginWebContentsFor, execPlugin, snapshot } = ctx

  // 1. 首次启动：默认身份
  await record('startup.default-session', async () => {
    const sessions = deps.store.listSessions()
    assert(sessions.length === 1, `期望 1 个默认身份，实际 ${sessions.length}`)
    assert(sessions[0]?.name === '默认', `默认身份名不符：${sessions[0]?.name}`)
    assert(await waitFor(() => snapshot().sessions.length === 1), '壳层快照未包含默认身份')
  })

  // 2. 壳层首帧 DOM 与 0030 左右布局 + 0032 平台包设置内启动 / 侧栏按需显示
  await record('shell.dom-rendered', async () => {
    const ok = await waitFor(async () =>
      Boolean(
        await exec(
          `Boolean(document.querySelector('[data-testid="session-list"]') && document.querySelector('[data-testid="settings-button"]') && document.querySelector('[data-testid="address-input"]') && document.body.innerText.includes('默认'))`,
        ),
      ),
    )
    assert(ok, '壳层 DOM 未渲染出会话列表 / 设置入口 / 地址栏 / 身份名')
    // 0032：全新 userData 默认零启动 → 左上「平台」分组标题与卡片列表整体不渲染
    const hiddenByDefault = await exec(
      `Boolean(document.querySelector('[data-testid="package-list"]') === null && document.querySelector('[data-testid="package-group-label"]') === null)`,
    )
    assert(hiddenByDefault, '默认零启动时仍渲染了「平台」分组或卡片列表')
    // 0056：纯中性灰底 + 唯一右卡；48px 去品牌同轴顶栏；左栏展开 208px + 胶囊设置钮；折叠开关在侧栏底栏
    const shellChrome = (await exec(`(() => {
      const topbar = document.querySelector('[data-testid="topbar"]');
      const collapseBtn = document.querySelector('[data-testid="sidebar-collapse"]');
      const settingsBtn = document.querySelector('[data-testid="settings-button"]');
      const sidebar = document.querySelector('[data-testid="sidebar"]');
      const mainCard = document.querySelector('[data-testid="main-card"]');
      const tabstrip = document.querySelector('.tabstrip');
      const dragSpacer = document.querySelector('[data-testid="tabstrip-drag-spacer"]');
      const brandMark = document.querySelector('[data-testid="topbar-brand-mark"]');
      const topbarRect = topbar ? topbar.getBoundingClientRect() : null;
      const sidebarRect = sidebar ? sidebar.getBoundingClientRect() : null;
      const cardRect = mainCard ? mainCard.getBoundingClientRect() : null;
      const collapseRect = collapseBtn ? collapseBtn.getBoundingClientRect() : null;
      const tabstripRect = tabstrip ? tabstrip.getBoundingClientRect() : null;
      const brandMarkRect = brandMark ? brandMark.getBoundingClientRect() : null;
      return {
        hasIdentityLine: Boolean(document.querySelector('.shell-identity-line')),
        hasIdentityTint: Boolean(document.querySelector('.shell-identity-tint')),
        hasDataButton: Boolean(document.querySelector('[data-testid="data-button"]')),
        topbarHasBrand: Boolean(topbar && topbar.textContent && topbar.textContent.includes('Ginko')),
        hasBrandMark: Boolean(brandMark),
        brandMarkCenterX: brandMarkRect ? Math.round(brandMarkRect.left + brandMarkRect.width / 2) : 0,
        topbarHeight: topbarRect ? Math.round(topbarRect.height) : 0,
        sidebarTop: sidebarRect ? Math.round(sidebarRect.top) : 0,
        sidebarWidthExpanded: sidebarRect ? Math.round(sidebarRect.width) : 0,
        cardLeftExpanded: cardRect ? Math.round(cardRect.left) : 0,
        tabstripLeft: tabstripRect ? Math.round(tabstripRect.left) : 0,
        collapseInSidebar: Boolean(
          sidebar &&
            collapseBtn &&
            collapseRect &&
            sidebarRect &&
            collapseRect.x >= sidebarRect.x &&
            collapseRect.right <= sidebarRect.right,
        ),
        collapseInTopbar: Boolean(document.querySelector('[data-testid="topbar"] [data-testid="sidebar-collapse"]')),
        settingsPill: Boolean(settingsBtn && settingsBtn.classList.contains('rounded-full')),
        collapseCircle: Boolean(collapseBtn && collapseBtn.classList.contains('rounded-full')),
        tabstripHeight: tabstrip ? Math.round(tabstrip.getBoundingClientRect().height) : 0,
        dragSpacerWidth: dragSpacer ? Math.round(dragSpacer.getBoundingClientRect().width) : 0,
        hasBookmarksBtn: Boolean(document.querySelector('[data-testid="address-bookmarks-button"]')),
        hasHistoryBtn: Boolean(document.querySelector('[data-testid="address-history-button"]')),
      };
    })()`)) as {
      hasIdentityLine: boolean
      hasIdentityTint: boolean
      hasDataButton: boolean
      topbarHasBrand: boolean
      hasBrandMark: boolean
      brandMarkCenterX: number
      topbarHeight: number
      sidebarTop: number
      sidebarWidthExpanded: number
      cardLeftExpanded: number
      tabstripLeft: number
      collapseInSidebar: boolean
      collapseInTopbar: boolean
      settingsPill: boolean
      collapseCircle: boolean
      tabstripHeight: number
      dragSpacerWidth: number
      hasBookmarksBtn: boolean
      hasHistoryBtn: boolean
    }
    assert(!shellChrome.hasIdentityLine, '不应再渲染整窗顶部贯穿身份色线（.shell-identity-line）')
    assert(!shellChrome.hasIdentityTint, '不应再渲染地址栏左侧身份胶囊（.shell-identity-tint）')
    assert(!shellChrome.topbarHasBrand, '顶栏不应再渲染 Ginko 品牌字（0056）')
    assert(shellChrome.topbarHeight === 48, `去品牌同轴顶栏高度应精确为 48px，实际 ${shellChrome.topbarHeight}px`)
    assert(shellChrome.sidebarTop === 48, `侧边栏应位于 48px 顶栏正下方，实际 top=${shellChrome.sidebarTop}px`)
    assert(
      shellChrome.sidebarWidthExpanded === 208,
      `侧边栏展开宽度应为 208px，实际 ${shellChrome.sidebarWidthExpanded}px`,
    )
    assert(
      shellChrome.cardLeftExpanded === 228,
      `展开态右侧主卡片左沿应为 228px（10 + 208 + 10），实际 ${shellChrome.cardLeftExpanded}px`,
    )
    assert(
      shellChrome.tabstripLeft === 228,
      `展开态标签条起点应与右侧主卡片左沿对齐（228px），实际 ${shellChrome.tabstripLeft}px`,
    )
    if (process.platform === 'darwin') {
      assert(!shellChrome.hasBrandMark, 'macOS 顶栏左上为红绿灯，不应渲染品牌图形标')
    } else {
      assert(shellChrome.hasBrandMark, 'Win/Linux 顶栏左上应渲染 Ginko 图形标')
      assert(
        Math.abs(shellChrome.brandMarkCenterX - 36) <= 1,
        `Win/Linux 顶栏品牌图形标中心应在 x=36px，实际 ${shellChrome.brandMarkCenterX}px`,
      )
    }
    assert(!shellChrome.hasDataButton, '底栏不应再渲染 data-button（经营看板改挂平台工作台）')
    assert(shellChrome.collapseInSidebar, '折叠开关应在侧栏底栏内')
    assert(!shellChrome.collapseInTopbar, '顶栏不应再放折叠开关')
    assert(shellChrome.settingsPill, '展开态设置应为全圆角胶囊（rounded-full）')
    assert(shellChrome.collapseCircle, '展开态折叠开关应为正圆（rounded-full）')
    assert(shellChrome.tabstripHeight >= 47, `标签栏高度异常：实际 ${shellChrome.tabstripHeight}px`)
    assert(shellChrome.dragSpacerWidth >= 44, `无边框拖拽保底区宽度不足 44px：${shellChrome.dragSpacerWidth}px`)
    assert(shellChrome.hasBookmarksBtn && shellChrome.hasHistoryBtn, '地址栏右侧缺少常驻书签或历史入口图标')

    // 无边框窗口控制按钮：Linux 走壳层自绘三键（Layer 0，彻底消除原生 WCO 遮挡模态层），Windows 保持 WCO 安全区
    if (process.platform === 'linux') {
      const chrome = (await exec(`(() => {
        const box = document.querySelector('[data-testid="window-controls"]');
        const minBtn = document.querySelector('[data-testid="window-minimize"]');
        const maxBtn = document.querySelector('[data-testid="window-maximize"]');
        const closeBtn = document.querySelector('[data-testid="window-close"]');
        const spacer = document.querySelector('[data-testid="window-controls-spacer"]');
        return {
          hasControls: Boolean(box && minBtn && maxBtn && closeBtn),
          controlsWidth: box ? Math.round(box.getBoundingClientRect().width) : 0,
          hasSpacer: Boolean(spacer),
        };
      })()`)) as { hasControls: boolean; controlsWidth: number; hasSpacer: boolean }
      assert(chrome.hasControls, 'Linux 无边框窗口缺少壳层自绘右上三键（window-controls）')
      assert(chrome.controlsWidth > 0, 'Linux 壳层自绘右上三键宽度为 0')
      assert(!chrome.hasSpacer, 'Linux 自绘三键不应再渲染 WCO 安全区占位（window-controls-spacer）')
    } else if (process.platform !== 'darwin') {
      const chrome = (await exec(`(() => {
        const el = document.querySelector('[data-testid="window-controls-spacer"]');
        const overlay = navigator.windowControlsOverlay;
        return {
          hasSpacer: Boolean(el),
          spacerWidth: el ? Math.round(el.getBoundingClientRect().width) : 0,
          hasWco: Boolean(overlay && typeof overlay.getTitlebarAreaRect === 'function'),
        };
      })()`)) as { hasSpacer: boolean; spacerWidth: number; hasWco: boolean }
      assert(chrome.hasSpacer, '无边框窗口缺少系统窗口按钮安全区（window-controls-spacer）')
      assert(chrome.spacerWidth > 0, '系统窗口按钮安全区宽度为 0')
      assert(chrome.hasWco, '未启用 Window Controls Overlay（系统窗口按钮不可用）')
    }

    // 设置 › 平台包（0064 底座零内置 + 复制安装 examples/hello-plugin/hello@1.0.0；设置页在 Layer 4 overlay 模态内）：启动示例插件后左侧出现卡片并持久化
    await exec(`document.querySelector('[data-testid="settings-button"]')?.click()`)
    await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="settings-tab-packages"]'))`)),
    )
    await execOverlay(`document.querySelector('[data-testid="settings-tab-packages"]')?.click()`)
    const managerShown = await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="package-manager"]'))`)),
    )
    assert(managerShown, '设置页未渲染「平台包」分栏')
    const emptyRows = (await execOverlay(`document.querySelectorAll('[data-testid="package-row"]').length`)) as number
    assert(emptyRows === 0, `纯净底座初始已安装包数应为 0，实际 ${emptyRows}`)

    const sampleHelloDir = resolve(app.getAppPath(), '../../examples/hello-plugin/hello@1.0.0')
    assert(existsSync(sampleHelloDir), `缺少示例平台包源码目录：${sampleHelloDir}`)
    const installedHelloDir = join(app.getPath('userData'), 'packages', 'hello@1.0.0')
    mkdirSync(dirname(installedHelloDir), { recursive: true })
    cpSync(sampleHelloDir, installedHelloDir, { recursive: true })
    await invokeOk('pkg_start', { packageId: 'hello' })

    const installedRowShown = await waitFor(async () => {
      const count = (await execOverlay(`document.querySelectorAll('[data-testid="package-row"]').length`)) as number
      const text = (await execOverlay(
        `document.querySelector('[data-testid="package-row"][data-package-id="hello"]')?.textContent ?? ''`,
      )) as string
      return count === 1 && text.includes('hello@1.0.0')
    })
    assert(installedRowShown, '复制安装并启动 hello@1.0.0 后设置页未渲染对应已安装行')
    const cardShown = await waitFor(async () =>
      Boolean(await exec(`Boolean(document.querySelector('[data-testid="package-card"][data-package-id="hello"]'))`)),
    )
    assert(cardShown, '启动示例插件后左侧未出现平台卡片')
    assert(
      await waitFor(() => JSON.stringify(deps.store.getSetting('packages.started')) === '["hello"]'),
      '启动状态未持久化到 app_settings.packages.started',
    )

    // 验证伴生进程自动拉起上线并注册动态工具 hello_ping
    const companionReady = await waitFor(async () => {
      const pingRes = await invoke('hello_ping', { message: 'm1-self-test' })
      return pingRes.ok && (pingRes.data as { echo?: string } | undefined)?.echo === 'm1-self-test'
    }, 6_000)
    assert(companionReady, '启动 hello@1.0.0 后伴生进程未自动拉起并注册响应动态工具 hello_ping')

    // 方式 A + 0046 + 0029：点击卡片隐藏地址栏，壳层渲染 PackageWorkspace 占位，且宿主挂载 PluginWebContentsView 加载 ginko-pkg://hello/index.html
    await exec(`document.querySelector('[data-testid="package-card"][data-package-id="hello"]')?.click()`)
    const packagePageShown = await waitFor(async () =>
      Boolean(
        await exec(
          `Boolean(document.querySelector('[data-testid="package-standalone-page"]') && !document.querySelector('[data-testid="address-input"]') && document.querySelector('[data-testid="tab"]'))`,
        ),
      ),
    )
    assert(packagePageShown, '点击左上平台卡片未切换至 PackageWorkspace 视口占位（或顶栏常驻标签丢失）')

    const pluginViewReady = await waitFor(async () => {
      const contents = pluginWebContentsFor('hello')
      if (contents === null || contents.isLoading()) return false
      if (!contents.getURL().startsWith('ginko-pkg://hello/index.html')) return false
      return Boolean(
        await contents.executeJavaScript(
          `Boolean(
            document.querySelector('[data-testid="package-standalone-page"]') &&
            document.querySelector('[data-testid="hello-tab-overview"]') &&
            document.querySelector('[data-testid="hello-tab-tools"]') &&
            document.querySelector('[data-testid="package-portal-menu-btn"]')
          )`,
          true,
        ),
      )
    })
    assert(
      pluginViewReady,
      'PluginWebContentsView 未成功加载 ginko-pkg://hello/index.html 或缺少视角标签与「打开后台 ▾」按钮',
    )
    const helloPluginContents = pluginWebContentsFor('hello')
    assert(helloPluginContents !== null, '找不到已挂载的 hello PluginWebContentsView')
    assert(readSandboxFlag(helloPluginContents) === true, 'PluginWebContentsView 必须启用 Chromium sandbox')
    const focusedWinId = deps.harness.windowManager.focusedWindowId()
    const hostWin = focusedWinId === null ? null : deps.harness.windowManager.windowHandleFor(focusedWinId)
    assert(hostWin !== null, '找不到宿主窗口')
    const mountedPluginChild = (hostWin.contentView.children ?? []).find(
      (child) => (child as { webContents?: WebContents }).webContents?.id === helloPluginContents.id,
    )
    assert(mountedPluginChild !== undefined, 'PluginWebContentsView 未挂载到宿主窗口 contentView.children')
    const pluginBounds = mountedPluginChild.getBounds()
    assert(
      pluginBounds.x >= 220 &&
        pluginBounds.y >= 48 &&
        pluginBounds.width > 0 &&
        pluginBounds.height > 0 &&
        pluginBounds.width < hostWin.getBounds().width &&
        pluginBounds.height < hostWin.getBounds().height,
      `PluginWebContentsView 视口几何未严格贴合右侧主卡片（覆盖了顶栏或侧栏）：${JSON.stringify(pluginBounds)}`,
    )

    // 真机回归验证 UI Bug：在插件 webContents 中点击「打开后台 ▾」，弹出菜单真实可见且 width >= 200、height >= 60（杜绝 0px 高度坍缩）
    await execPlugin('hello', `document.querySelector('[data-testid="package-portal-menu-btn"]')?.click()`)
    let portalMenuRect: {
      width: number
      height: number
      display: string
      visibility: string
      opacity: number
    } | null = null
    const portalMenuShown = await waitFor(async () => {
      portalMenuRect = (await execPlugin(
        'hello',
        `(() => {
          const el = document.querySelector('[data-testid="package-portal-menu"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const cs = window.getComputedStyle(el);
          return {
            width: Math.round(r.width),
            height: Math.round(r.height),
            display: cs.display,
            visibility: cs.visibility,
            opacity: Number(cs.opacity),
          };
        })()`,
      )) as typeof portalMenuRect
      return (
        portalMenuRect !== null &&
        portalMenuRect.display !== 'none' &&
        portalMenuRect.visibility !== 'hidden' &&
        portalMenuRect.opacity > 0 &&
        portalMenuRect.width >= 200 &&
        portalMenuRect.height >= 60
      )
    })
    assert(
      portalMenuShown,
      `「打开后台 ▾」下拉菜单不可见或尺寸坍缩（期望 width>=200 && height>=60）：${JSON.stringify(portalMenuRect)}`,
    )
    await execPlugin('hello', `document.querySelector('[data-testid="package-portal-menu-btn"]')?.click()`)
    assert(
      await waitFor(async () =>
        Boolean(await execPlugin('hello', `document.querySelector('[data-testid="package-portal-menu"]') === null`)),
      ),
      '再次点击「打开后台 ▾」后下拉菜单未关闭',
    )

    // 真机验证 GinkoPluginBridge 窄桥：getHostState 就绪 + invoke('hello_ping') 真实往返
    assert(
      await waitFor(async () =>
        Boolean(
          await execPlugin(
            'hello',
            `String(document.querySelector('[data-testid="hello-bridge-status"]')?.textContent || '').includes('宿主窄桥已就绪')`,
          ),
        ),
      ),
      'hello-plugin 前端未通过 window.ginkoPlugin.getHostState() 连接宿主窄桥',
    )
    await execPlugin('hello', `document.querySelector('[data-testid="hello-ping-btn"]')?.click()`)
    assert(
      await waitFor(async () =>
        Boolean(
          await execPlugin(
            'hello',
            `String(document.querySelector('[data-testid="hello-ping-output"]')?.textContent || '').includes('"pong":true')`,
          ),
        ),
      ),
      '点击「调用 hello_ping」按钮未通过 window.ginkoPlugin.invoke 返回 pong:true',
    )

    await exec(`document.querySelector('[data-testid="tab"]')?.click()`)
    const backViaTab = await waitFor(async () =>
      Boolean(await exec(`Boolean(document.querySelector('[data-testid="address-input"]'))`)),
    )
    assert(backViaTab, '在平台独立页点击顶栏标签未一键切回浏览视图')
    await exec(`document.querySelector('[data-testid="package-card"][data-package-id="hello"]')?.click()`)
    await waitFor(async () =>
      Boolean(await exec(`Boolean(document.querySelector('[data-testid="package-standalone-page"]'))`)),
    )
    await exec(`document.querySelector('[data-testid="session-row"]')?.click()`)
    const backToBrowser = await waitFor(async () =>
      Boolean(await exec(`Boolean(document.querySelector('[data-testid="address-input"]'))`)),
    )
    assert(backToBrowser, '点击左中会话未切回标准浏览视图')

    // 设置 › 平台包停止：卡片与分组消失，持久化状态回到空，且缓存的 PluginWebContentsView 被销毁回收、动态工具卸载
    await exec(`document.querySelector('[data-testid="settings-button"]')?.click()`)
    await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="settings-tab-packages"]'))`)),
    )
    await execOverlay(`document.querySelector('[data-testid="settings-tab-packages"]')?.click()`)
    await waitFor(async () =>
      Boolean(await execOverlay(`Boolean(document.querySelector('[data-testid="package-manager"]'))`)),
    )
    await execOverlay(`document.querySelector('[data-testid="package-toggle-hello"]')?.click()`)
    assert(
      await waitFor(async () =>
        Boolean(await exec(`Boolean(document.querySelector('[data-testid="package-list"]') === null)`)),
      ),
      '停止示例插件后左侧「平台」分组 / 卡片未消失',
    )
    assert(
      await waitFor(() => JSON.stringify(deps.store.getSetting('packages.started')) === '[]'),
      '停止状态未持久化到 app_settings.packages.started',
    )
    assert(
      await waitFor(() => pluginWebContentsFor('hello') === null),
      '停止平台包后未销毁对应的 PluginWebContentsView',
    )
    const pingAfterStop = await invoke('hello_ping', {})
    assert(
      !pingAfterStop.ok && pingAfterStop.error.code === 'NOT_FOUND',
      `停止平台包后动态工具 hello_ping 应卸载返回 NOT_FOUND，实际 ${JSON.stringify(pingAfterStop)}`,
    )

    // 跨窗口 / 能力停止：正在查看的工作台页自动回到浏览态并恢复原生网页视图
    await execOverlay(`document.querySelector('[data-testid="package-toggle-hello"]')?.click()`)
    await waitFor(async () =>
      Boolean(await exec(`Boolean(document.querySelector('[data-testid="package-card"][data-package-id="hello"]'))`)),
    )
    await exec(`document.querySelector('[data-testid="package-card"][data-package-id="hello"]')?.click()`)
    assert(
      await waitFor(async () =>
        Boolean(await exec(`Boolean(document.querySelector('[data-testid="package-standalone-page"]'))`)),
      ),
      '再次点击平台卡片未进入工作台页',
    )
    await invokeOk('pkg_stop', { packageId: 'hello' })
    assert(
      await waitFor(async () =>
        Boolean(
          await exec(
            `Boolean(document.querySelector('[data-testid="address-input"]') && document.querySelector('[data-testid="package-list"]') === null)`,
          ),
        ),
      ),
      '停止正在查看的平台包后未自动回到浏览态',
    )
    // 等壳层浏览态 PageViewport 重新上报与首帧一致的稳态矩形，供下一用例断言 Z-Order 与 first-frame-stable
    await waitFor(async () => {
      const wid = deps.harness.windowManager.focusedWindowId()
      if (wid === null) return false
      const dom = (await exec(`(() => {
        const el = document.querySelector('.shell-page-viewport');
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
      })()`)) as { x: number; y: number; width: number; height: number } | false
      if (dom === false) return false
      const visible = deps.harness.planTraceFor(wid).filter((entry) => entry.pageVisible)
      const last = visible[visible.length - 1]?.rect
      return (
        last !== undefined &&
        last.x === dom.x &&
        last.y === dom.y &&
        last.width === dom.width &&
        last.height === dom.height
      )
    })
    await sleep(100)
  })

  // 2.5 诊断日志：冷启动已落盘 app.boot 事件，且可从 main 分页查询
  await record('logs.diagnostic-cold-start', async () => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const found = await waitFor(() =>
      deps.harness.diagnosticQuery({ limit: 200 }).records.some((record) => record.event === 'boot.process-start'),
    )
    assert(found, '诊断日志缺少 app.boot / boot.process-start')
    const result = deps.harness.diagnosticQuery({ limit: 50 })
    assert(result.total > 0, '诊断日志查询为空')
    assert(
      result.records.every((record) => !JSON.stringify(record).includes('hunter2')),
      '诊断日志出现凭据金丝雀',
    )
  })

  // 3. 原生视图 Z-Order：壳层 + 页面两个视图，页面落在左侧栏以右、标签条与地址栏之下
  await record('layout.native-views', async () => {
    const windowIds = deps.harness.windowManager.listWindowIds()
    assert(windowIds.length === 1, `期望 1 个业务窗口，实际 ${windowIds.length}`)
    const window = deps.harness.windowManager.windowHandleFor(windowIds[0] ?? '')
    assert(window !== null, '窗口不存在')
    const children = window.contentView.children ?? []
    assert(children.length >= 2, `期望 ≥2 个原生视图（壳层+页面），实际 ${children.length}`)
    const windowBounds = window.getBounds()
    const pageView = children.find((child) => {
      const bounds = child.getBounds()
      return (
        bounds.x > 0 &&
        bounds.y > 0 &&
        bounds.height > 0 &&
        bounds.width > 0 &&
        bounds.width < windowBounds.width &&
        bounds.height < windowBounds.height
      )
    })
    assert(pageView !== undefined, '页面视图 bounds 未落在左侧栏右侧及标签/地址栏之下')
  })

  // 3.1 首帧即稳态：page 槽位第一次可见的矩形就等于稳态矩形，且从未使用默认兜底矩形
  await record('boot.first-frame-stable', async () => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const trace = deps.harness.planTraceFor(windowId)
    const visible = trace.filter((entry) => entry.pageVisible)
    assert(visible.length > 0, 'planTrace 未记录到任何 page 可见帧')
    const first = visible[0]?.rect
    const last = visible[visible.length - 1]?.rect
    assert(first !== undefined && last !== undefined, 'planTrace 缺少 page 矩形')
    // 分数缩放（如 1.5x 下 1px CSS 边框在显窗映射显示器前后由 1.0px 吸附为 0.67px）会产生 ≤1 DIP 四舍五入差，布局跳变（≥48px）仍严格拦截。
    assert(
      Math.abs(first.x - last.x) <= 1 &&
        Math.abs(first.y - last.y) <= 1 &&
        Math.abs(first.width - last.width) <= 1 &&
        Math.abs(first.height - last.height) <= 1,
      `首帧 page 矩形 ${JSON.stringify(first)} 与稳态 ${JSON.stringify(last)} 不一致`,
    )
    const fallbackFrames = trace.filter(
      (entry) =>
        entry.pageVisible && entry.rect.x === 0 && entry.rect.y === WINDOW_TOP_ROW_HEIGHT && entry.rect.width > 0,
    )
    assert(fallbackFrames.length === 0, 'planTrace 出现默认兜底矩形（首帧抢跑）')
    const domRect = (await exec(`(() => {
      const el = document.querySelector('.shell-page-viewport');
      if (el === null) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
    })()`)) as { x: number; y: number; width: number; height: number } | null
    assert(domRect !== null, '壳层找不到 .shell-page-viewport')
    assert(
      Math.abs(domRect.x - first.x) <= 1 &&
        Math.abs(domRect.y - first.y) <= 1 &&
        Math.abs(domRect.width - first.width) <= 1 &&
        Math.abs(domRect.height - first.height) <= 1,
      `首帧 page 矩形与壳层 DOM 不一致：plan=${JSON.stringify(first)} dom=${JSON.stringify(domRect)}`,
    )
  })

  // 3.2 生命周期门控：creating → ready → visible，visible 不得早于 ready
  await record('boot.lifecycle-gated', async () => {
    const windowId = deps.harness.windowManager.focusedWindowId()
    assert(windowId !== null, '没有活动窗口')
    const trace = deps.harness.lifecycleTraceFor(windowId)
    assert(trace[0] === 'creating', `生命周期应从 creating 开始：${trace.join('→')}`)
    const readyIndex = trace.indexOf('ready')
    const visibleIndex = trace.indexOf('visible')
    assert(readyIndex >= 0, `生命周期缺少 ready：${trace.join('→')}`)
    assert(visibleIndex > readyIndex, `visible 不得早于 ready：${trace.join('→')}`)

    // 0056（在首帧稳态断言之后执行，不污染首屏 planTrace）：折叠 52px 时顶栏保持 48px，主卡左沿 72px，视口左沿 73px
    const expectedCollapsedTabstripLeft = process.platform === 'darwin' ? 86 : 72
    const flushHeadlessTransitions = async (): Promise<void> => {
      if (!HEADLESS) return
      await exec(
        `document.getAnimations().forEach((a) => { if (a instanceof CSSTransition) { try { a.finish() } catch {} } })`,
      )
    }
    try {
      await exec(`document.querySelector('[data-testid="sidebar-collapse"]')?.click()`)
      const collapsedOk = await waitFor(async () => {
        await flushHeadlessTransitions()
        const metrics = (await exec(`(() => {
          const topbar = document.querySelector('[data-testid="topbar"]');
          const collapseBtn = document.querySelector('[data-testid="sidebar-collapse"]');
          const settingsBtn = document.querySelector('[data-testid="settings-button"]');
          const sidebar = document.querySelector('[data-testid="sidebar"]');
          const mainCard = document.querySelector('[data-testid="main-card"]');
          const vp = document.querySelector('.shell-page-viewport');
          const tabstrip = document.querySelector('.tabstrip');
          const brandMark = document.querySelector('[data-testid="topbar-brand-mark"]');
          const sidebarRect = sidebar ? sidebar.getBoundingClientRect() : null;
          const cardRect = mainCard ? mainCard.getBoundingClientRect() : null;
          const collapseRect = collapseBtn ? collapseBtn.getBoundingClientRect() : null;
          const tabstripRect = tabstrip ? tabstrip.getBoundingClientRect() : null;
          const brandMarkRect = brandMark ? brandMark.getBoundingClientRect() : null;
          return {
            topbarHeight: topbar ? Math.round(topbar.getBoundingClientRect().height) : 0,
            sidebarWidth: sidebarRect ? Math.round(sidebarRect.width) : 0,
            cardLeft: cardRect ? Math.round(cardRect.left) : 0,
            viewportX: vp ? Math.round(vp.getBoundingClientRect().x) : 0,
            tabstripLeft: tabstripRect ? Math.round(tabstripRect.left) : 0,
            brandMarkCenterX: brandMarkRect ? Math.round(brandMarkRect.left + brandMarkRect.width / 2) : 0,
            collapseInSidebar: Boolean(
              sidebarRect &&
                collapseRect &&
                collapseRect.x >= sidebarRect.x &&
                collapseRect.right <= sidebarRect.right,
            ),
            settingsCircle: Boolean(settingsBtn && settingsBtn.classList.contains('rounded-full')),
            collapseCircle: Boolean(collapseBtn && collapseBtn.classList.contains('rounded-full')),
          };
        })()`)) as {
          topbarHeight: number
          sidebarWidth: number
          cardLeft: number
          viewportX: number
          tabstripLeft: number
          brandMarkCenterX: number
          collapseInSidebar: boolean
          settingsCircle: boolean
          collapseCircle: boolean
        }
        const brandMarkOk = process.platform === 'darwin' || Math.abs(metrics.brandMarkCenterX - 36) <= 1
        return (
          metrics.topbarHeight === 48 &&
          metrics.sidebarWidth === 52 &&
          metrics.cardLeft === 72 &&
          Math.abs(metrics.viewportX - 73) <= 1 &&
          metrics.tabstripLeft === expectedCollapsedTabstripLeft &&
          brandMarkOk &&
          metrics.collapseInSidebar &&
          metrics.settingsCircle &&
          metrics.collapseCircle
        )
      })
      assert(
        collapsedOk,
        `侧边栏折叠后未满足「顶栏 48px + 侧栏 52px + 主卡左沿 72px + 视口左沿 73px + 标签条起点 ${expectedCollapsedTabstripLeft}px + 品牌标同轴 + 底栏两圆 + 折叠开关在侧栏内」`,
      )
    } finally {
      const isCollapsed = (await exec(
        `document.querySelector('[data-testid="sidebar-collapse"]')?.getAttribute('aria-expanded') === 'false'`,
      )) as boolean
      const currentWidth = (await exec(
        `Math.round(document.querySelector('[data-testid="sidebar"]')?.getBoundingClientRect().width ?? 0)`,
      )) as number
      if (isCollapsed || currentWidth !== 208) {
        if (isCollapsed) await exec(`document.querySelector('[data-testid="sidebar-collapse"]')?.click()`)
        await waitFor(async () => {
          await flushHeadlessTransitions()
          return (
            (await exec(
              `Math.round(document.querySelector('[data-testid="sidebar"]')?.getBoundingClientRect().width ?? 0)`,
            )) === 208
          )
        })
      }
    }
  })
}
