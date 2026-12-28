/** 测试文件跑在 Node / vitest 里，不进任何产物：只对「运行时源码」做纯度与边界约束。 */
const NOT_TEST = '\\.(test|spec)\\.ts$'

/**
 * 依赖图门禁（`docs/decisions/01-foundation-and-architecture.md`、`docs/governance.md`）：包边界与跨层方向的唯一静态强制点。
 *
 * 分工：`oxlint` 的 `no-restricted-imports` 兜住 `.vue` 的 script（depcruise 不解析 .vue），
 * depcruise 兜住 `.ts` 的整张依赖图与循环依赖；两边口径必须一致，改规则时同步改。
 *
 * 两种匹配口径（`to` 只能是一个对象，故按「一种约束一条规则」拆开写）：
 * - `to.path` 匹配 `node_modules/<pkg>/` **或**裸模块名：`electron` / 未装进本包依赖的包，
 *   depcruise 解析不到真实文件路径（`dependencyTypes` 为 `unknown`、`resolved` 就是模块名），
 *   只写 `node_modules/...` 会**漏报**（负例已验证）；
 * - node 内建用 `dependencyTypes: ['core']`；workspace 包边界用 `to.path` 的包目录。
 *
 * 注意：depcruise 对 `to.path` 正则做 safe-regex 检查，禁止 `(/.*)?$` 这类嵌套量词，
 * 统一写成 `(/|$)` 形式。
 */
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment:
        '模块之间不循环依赖。packages/cordis 是上游 Context 枢纽的固有互引（context/fiber/events/reflect），单独豁免。',
      from: { pathNot: '^packages/cordis/' },
      to: { circular: true },
    },

    // ── @ginko/plugin-sdk：跨仓公共插件契约，零运行时依赖 ──────────────────────
    {
      name: 'plugin-sdk-no-node-builtins',
      severity: 'error',
      comment: '@ginko/plugin-sdk 是零依赖跨仓公共插件契约：不得 import node 内建',
      from: { path: '^packages/plugin-sdk/', pathNot: NOT_TEST },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'plugin-sdk-no-electron',
      severity: 'error',
      comment: '@ginko/plugin-sdk 不得 import electron',
      from: { path: '^packages/plugin-sdk/' },
      to: { path: '(^|/)node_modules/electron(/|$)|^electron(/|$)' },
    },
    {
      name: 'plugin-sdk-no-ui-framework',
      severity: 'error',
      comment: '@ginko/plugin-sdk 不得依赖 vue / pinia',
      from: { path: '^packages/plugin-sdk/' },
      to: { path: '(^|/)node_modules/(vue|pinia)(/|$)|^(vue|pinia)(/|$)' },
    },
    {
      name: 'plugin-sdk-no-downstream',
      severity: 'error',
      comment: '@ginko/plugin-sdk 是最底层公共跨仓契约：不得反向依赖桌面内部包或宿主应用',
      from: { path: '^packages/plugin-sdk/' },
      to: {
        path: [
          '(^|/)packages/(desktop-contracts|browser-core|control-plane|cordis)/',
          '(^|/)apps/',
        ],
      },
    },

    // ── @ginko/desktop-contracts：桌面端内部私有共享协议，零运行时依赖 ──────────
    {
      name: 'contracts-no-node-builtins',
      severity: 'error',
      comment: '@ginko/desktop-contracts 必须能被沙箱探针与 renderer 安全引用：不得 import node 内建',
      from: { path: '^packages/desktop-contracts/', pathNot: NOT_TEST },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'contracts-no-electron',
      severity: 'error',
      comment: '@ginko/desktop-contracts 不得 import electron',
      from: { path: '^packages/desktop-contracts/' },
      to: { path: '(^|/)node_modules/electron(/|$)|^electron(/|$)' },
    },
    {
      name: 'contracts-no-ui-framework',
      severity: 'error',
      comment: '@ginko/desktop-contracts 不得依赖 vue / pinia（壳层框架只能出现在 apps/desktop）',
      from: { path: '^packages/desktop-contracts/' },
      to: { path: '(^|/)node_modules/(vue|pinia)(/|$)|^(vue|pinia)(/|$)' },
    },
    {
      name: 'contracts-no-downstream',
      severity: 'error',
      comment: '@ginko/desktop-contracts 是公共底座：不得依赖下游包、cordis 或宿主应用（否则依赖方向倒置）',
      from: { path: '^packages/desktop-contracts/' },
      to: {
        path: [
          '(^|/)packages/(browser-core|control-plane|cordis)/',
          '(^|/)apps/',
        ],
      },
    },

    // ── @ginko/cordis：内聚组合运行时，零运行时依赖 ────────────────────────────
    {
      name: 'cordis-no-node-builtins',
      severity: 'error',
      comment: '@ginko/cordis 必须能被控制面与主进程安全引用：不得 import node 内建',
      from: { path: '^packages/cordis/', pathNot: NOT_TEST },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'cordis-no-electron',
      severity: 'error',
      comment: '@ginko/cordis 不得 import electron',
      from: { path: '^packages/cordis/' },
      to: { path: '(^|/)node_modules/electron(/|$)|^electron(/|$)' },
    },
    {
      name: 'cordis-no-ui-framework',
      severity: 'error',
      comment: '@ginko/cordis 不得依赖 vue / pinia（壳层框架只能出现在 apps/desktop）',
      from: { path: '^packages/cordis/' },
      to: { path: '(^|/)node_modules/(vue|pinia)(/|$)|^(vue|pinia)(/|$)' },
    },
    {
      name: 'cordis-no-downstream',
      severity: 'error',
      comment:
        '@ginko/cordis 零内部或外部依赖：不得依赖 contracts / browser-core / control-plane 或宿主应用',
      from: { path: '^packages/cordis/' },
      to: {
        path: [
          '(^|/)packages/(plugin-sdk|desktop-contracts|browser-core|control-plane)/',
          '(^|/)apps/',
        ],
      },
    },

    // ── @ginko/browser-core：浏览器纯领域层 ─────────────────────────────────────
    {
      name: 'browser-core-no-electron',
      severity: 'error',
      comment: '@ginko/browser-core 严禁 import electron（Electron API 全部封装在 apps/desktop/src/adapters/）',
      from: { path: '^packages/browser-core/' },
      to: { path: '(^|/)node_modules/electron(/|$)|^electron(/|$)' },
    },
    {
      name: 'browser-core-no-ui-framework',
      severity: 'error',
      comment: '@ginko/browser-core 不得依赖 vue / pinia',
      from: { path: '^packages/browser-core/' },
      to: { path: '(^|/)node_modules/(vue|pinia)(/|$)|^(vue|pinia)(/|$)' },
    },
    {
      name: 'browser-core-no-upstream',
      severity: 'error',
      comment:
        '@ginko/browser-core 不得依赖控制面、cordis 或应用层（依赖单向：contracts → browser-core → control-plane → app）',
      from: { path: '^packages/browser-core/' },
      to: {
        path: [
          '(^|/)packages/control-plane/',
          '(^|/)packages/cordis/',
          '(^|/)apps/',
        ],
      },
    },

    // ── @ginko/control-plane：纯控制面 ─────────────────────────────────────────
    {
      name: 'control-plane-no-electron',
      severity: 'error',
      comment: '@ginko/control-plane 严禁 import electron',
      from: { path: '^packages/control-plane/' },
      to: { path: '(^|/)node_modules/electron(/|$)|^electron(/|$)' },
    },
    {
      name: 'control-plane-no-ui-framework',
      severity: 'error',
      comment: '@ginko/control-plane 不得依赖 vue / pinia',
      from: { path: '^packages/control-plane/' },
      to: { path: '(^|/)node_modules/(vue|pinia)(/|$)|^(vue|pinia)(/|$)' },
    },
    {
      name: 'control-plane-no-app-layer',
      severity: 'error',
      comment: '@ginko/control-plane 不得依赖应用层',
      from: { path: '^packages/control-plane/' },
      to: { path: ['(^|/)apps/'] },
    },
    {
      name: 'desktop-no-external-plugins',
      severity: 'error',
      comment: '桌面底座（apps/desktop）严禁直接引用外部领域插件包（仅允许官方公共契约 @ginko/plugin-sdk）',
      from: { path: '^apps/desktop/' },
      to: {
        path: ['(^|/)node_modules/@ginko/plugin-|^@ginko/plugin-'],
        pathNot: ['(^|/)node_modules/@ginko/plugin-sdk(/|$)|^@ginko/plugin-sdk(/|$)'],
      },
    },

    // ── apps/desktop/src/shell：纯快照渲染层（I9 / I13）─────────────────────────
    {
      name: 'shell-no-node-builtins',
      severity: 'error',
      comment: '壳层是纯快照渲染层：不得 import node 内建（会被打进 renderer 产物，I9）',
      from: { path: '^apps/desktop/src/shell/', pathNot: NOT_TEST },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'shell-no-electron',
      severity: 'error',
      comment: '壳层不得 import electron（原生能力全部封装在 src/adapters/，经 preload 窄通道）',
      from: { path: '^apps/desktop/src/shell/' },
      to: { path: '(^|/)node_modules/electron(/|$)|^electron(/|$)' },
    },
    {
      name: 'shell-no-domain-packages',
      severity: 'error',
      comment:
        '壳层只允许依赖 @ginko/desktop-contracts（纯快照与协议）：不得直接依赖领域层、控制面与 cordis，' +
        '业务动作一律经能力注册表（I13）',
      from: { path: '^apps/desktop/src/shell/' },
      to: {
        path: [
          '(^|/)packages/browser-core/',
          '(^|/)packages/control-plane/',
          '(^|/)packages/cordis/',
        ],
      },
    },

    // ── apps/desktop/src/preload：沙箱化 preload ──────────────────────────────
    {
      name: 'preload-no-node-builtins',
      severity: 'error',
      comment:
        'preload 会被打成沙箱产物：node 内建只会以 externalized 痕迹残留，应用启动即报错' +
        '（v1 的 node:crypto 事故同源）。electron 本身允许（preload 的唯一合法依赖）。',
      from: { path: '^apps/desktop/src/preload/', pathNot: NOT_TEST },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'preload-no-domain-packages',
      severity: 'error',
      comment: 'preload 只允许 electron 与 @ginko/desktop-contracts，不得依赖领域层、控制面与 cordis',
      from: { path: '^apps/desktop/src/preload/' },
      to: {
        path: [
          '(^|/)packages/browser-core/',
          '(^|/)packages/control-plane/',
          '(^|/)packages/cordis/',
        ],
      },
    },

    // ── apps/desktop/src/probe：沙箱化单文件探针（S5 / I22）───────────────────
    {
      name: 'probe-no-node-builtins',
      severity: 'error',
      comment: '页面探针是沙箱化单文件 preload：不得 import node 内建',
      from: { path: '^apps/desktop/src/probe/', pathNot: NOT_TEST },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'probe-no-ui-framework',
      severity: 'error',
      comment: '页面探针不得依赖 vue / pinia',
      from: { path: '^apps/desktop/src/probe/' },
      to: { path: '(^|/)node_modules/(vue|pinia)(/|$)|^(vue|pinia)(/|$)' },
    },
    {
      name: 'probe-no-domain-packages',
      severity: 'error',
      comment: '页面探针只允许 electron 的 ipcRenderer 与 @ginko/desktop-contracts，不得依赖领域层、控制面与 cordis',
      from: { path: '^apps/desktop/src/probe/' },
      to: {
        path: [
          '(^|/)packages/browser-core/',
          '(^|/)packages/control-plane/',
          '(^|/)packages/cordis/',
        ],
      },
    },

    // ── apps/desktop/src/pages：普通网页视图内置页（零特权，I11）──────────────
    {
      name: 'pages-no-node-builtins',
      severity: 'error',
      comment: '内置网页跑在零特权 WebContentsView 中：不得 import node 内建',
      from: { path: '^apps/desktop/src/pages/', pathNot: NOT_TEST },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'pages-no-electron',
      severity: 'error',
      comment: '内置网页不得 import electron',
      from: { path: '^apps/desktop/src/pages/' },
      to: { path: '(^|/)node_modules/electron(/|$)|^electron(/|$)' },
    },
    {
      name: 'pages-no-ui-framework',
      severity: 'error',
      comment: '内置网页保持零框架运行时：不得依赖 vue / pinia',
      from: { path: '^apps/desktop/src/pages/' },
      to: { path: '(^|/)node_modules/(vue|pinia)(/|$)|^(vue|pinia)(/|$)' },
    },
    {
      name: 'pages-no-workspace-packages',
      severity: 'error',
      comment: '内置网页保持原生独立（支持无构建单测回退）：不得依赖内部 workspace 包',
      from: { path: '^apps/desktop/src/pages/' },
      to: {
        path: [
          '(^|/)packages/desktop-contracts/',
          '(^|/)packages/browser-core/',
          '(^|/)packages/control-plane/',
          '(^|/)packages/cordis/',
        ],
      },
    },

    // ── apps/desktop/src/mcp：纯 Node stdio 薄桥 ──────────────────────────────
    {
      name: 'mcp-bridge-no-electron',
      severity: 'error',
      comment: 'ginko-mcp 是纯 Node 薄桥 CLI：不得 import electron',
      from: { path: '^apps/desktop/src/mcp/' },
      to: { path: '(^|/)node_modules/electron(/|$)|^electron(/|$)' },
    },
    {
      name: 'mcp-bridge-no-ui-framework',
      severity: 'error',
      comment: 'ginko-mcp 是纯 Node 薄桥 CLI：不得依赖 vue / pinia',
      from: { path: '^apps/desktop/src/mcp/' },
      to: { path: '(^|/)node_modules/(vue|pinia)(/|$)|^(vue|pinia)(/|$)' },
    },
    {
      name: 'mcp-bridge-no-domain-packages',
      severity: 'error',
      comment: 'ginko-mcp 薄桥零业务状态：不得依赖浏览器领域、控制面与 cordis',
      from: { path: '^apps/desktop/src/mcp/' },
      to: {
        path: [
          '(^|/)packages/browser-core/',
          '(^|/)packages/control-plane/',
          '(^|/)packages/cordis/',
        ],
      },
    },
    {
      name: 'renderer-sandboxes-no-main-or-runtime',
      severity: 'error',
      comment: 'shell / pages / preload / probe / mcp 薄桥不得反向依赖主进程或适配器代码',
      from: { path: '^apps/desktop/src/(shell|pages|preload|probe|mcp)/' },
      to: { path: '^apps/desktop/src/(main|adapters)/' },
    },

    // ── 插件横向隔离：禁止兄弟插件子目录直接 import（§2.6.1）────────────────
    {
      name: 'plugins-no-horizontal-import',
      severity: 'error',
      comment: '内置插件只经 ctx/事件协作：禁止任意 plugins/<id>/ 直接 import 兄弟插件子目录',
      from: { path: '^apps/desktop/src/main/plugins/([^/]+)/' },
      to: { path: '^apps/desktop/src/main/plugins/', pathNot: '^apps/desktop/src/main/plugins/$1/' },
    },

    // ── 插件只可经 bedrock/api 白名单访问宿主（host-composition.md §8.1）──────
    {
      name: 'plugins-use-bedrock-api-only',
      severity: 'error',
      comment: '内置插件不得直接 import main/bedrock 内部模块：纯函数/常量/窄类型只经 bedrock/api.ts，宿主服务经 ctx 访问',
      from: { path: '^apps/desktop/src/main/plugins/' },
      to: { path: '^apps/desktop/src/main/bedrock/', pathNot: '^apps/desktop/src/main/bedrock/api\\.ts$' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    // 注意：这里**不能**把 `node_modules` 加进 exclude——被 exclude 的解析目标会让
    // 「app → electron / vue」这类依赖整条从结果里消失，规则永远不报（负例已验证）。
    // 进入 node_modules 的展开由 `doNotFollow` 兜住，性能不受影响。
    exclude: {
      path: ['(^|/)dist/', '(^|/)test-results/', '(^|/)_seed/'],
    },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.depcruise.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
    reporterOptions: {
      text: { highlightFocused: true },
    },
  },
}
