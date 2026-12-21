/**
 * MCP 工具输入 Schema 与「是否需要显式目标」元数据（`tools/list` 的唯一生成源）。
 *
 * 权威出处：`docs/design/02-control/mcp-protocol.md` §2（显式目标与 noTarget 白名单）、
 * §3.1（M1 工具表）、§4（工具可见性与放行权解耦）；`docs/design/02-control/control-plane.md`
 * §3.1（`inputSchema` 生成规则）。`docs/design/invariants.md` I2 / I13 / I16。
 *
 * 纪律：
 * - 工具 `name` / `description` 由能力注册表动态派生；本文件只补「协议入参」这一层。
 *   `packages/contracts/src/protocol.ts` 的 `CommandMap` 是入参类型唯一真源。
 * - `human-only` 能力与纯视图动作（`viewAction`）物理不存在于工具面（I16 / I13），
 *   因此本表只覆盖注册表里的非 human-only、非 viewAction 能力。
 * - `confirmationId` 不写进静态表：所有非 `read` 工具的该字段由本模块生成 `tools/list`
 *   时统一附加（control-plane §3.1），且不参与 `params_hash` 计算。
 * - 暴露到 MCP 且 `targetKind !== 'none'` 的能力，其 `inputSchema` 必须包含对应目标 ID
 *   并列入 `required`（`buildToolList` 启动自检）。
 */
import { GinkoError, IDENTITY_COLOR_TOKENS } from '@ginko/browser-core'
import {
  TARGET_ID_FIELD,
  type CapabilityTargetKind,
  type CapabilityTier,
  type JsonSchema,
  type JsonSchemaObjectProperty,
  type JsonSchemaProperty,
} from '@ginko/contracts'

/** `buildToolList` 所需的最小能力面（避免与 `capabilities.ts` 循环依赖）。 */
export type ToolListCapability = {
  id: string
  tier: CapabilityTier
  description: string
  humanOnly: boolean
  viewAction: boolean
  companionOnly?: boolean
  targetKind: CapabilityTargetKind
  inputSchema?: JsonSchema
  taskSupport?: 'optional'
}

export type BuildToolListOptions = {
  /** 是否包含伴生内部工具（缺省 true 用于全量目录校验；外部对话 Agent 传 false 隐藏）。 */
  includeCompanionOnly?: boolean
}

export type {
  JsonSchema,
  JsonSchemaObjectProperty,
  JsonSchemaPrimitiveType,
  JsonSchemaProperty,
} from '@ginko/contracts'

/**
 * 无入参能力（`CommandMap` 中 `Record<string, never>`）的空对象 Schema。
 * 每次都新建，避免多个工具共享同一个可变对象。
 */
function emptyInputSchema(): JsonSchema {
  return { type: 'object', properties: {}, required: [], additionalProperties: false }
}

const SESSION_ID: JsonSchemaProperty = { type: 'string', description: '目标身份 id（显式目标，I2）' }
const TAB_ID: JsonSchemaProperty = { type: 'string', description: '目标标签 id（显式目标，I2）' }
const IDENTITY_COLOR_TOKEN_LIST = IDENTITY_COLOR_TOKENS.join(' | ')
const OPTIONAL_SESSION_ID: JsonSchemaProperty = {
  type: 'string',
  description: '一致性断言用身份 id；若传入必须与服务端反查结果一致',
}

const COMPANION_ENTITY_BINDING_ITEM: JsonSchemaObjectProperty = {
  type: 'object',
  description: '单个业务实体的主会话与关联会话集合',
  properties: {
    entityRef: { type: 'string', description: '业务实体引用（如 workspace.project:prj_01）' },
    primarySessionId: { type: 'string', description: '主浏览器身份 sessionId' },
    sessionIds: {
      type: 'array',
      items: { type: 'string', description: '关联浏览器身份 sessionId' },
      description: '该实体关联的全部浏览器身份 sessionId 列表',
    },
  },
  required: ['entityRef', 'primarySessionId', 'sessionIds'],
  additionalProperties: false,
}

// ── 工具输入 Schema（与 CommandMap 入参逐字段一致）────────────────────────

/**
 * 全部非 human-only、非 viewAction 能力的 `inputSchema`。
 * 键 = 能力 id = MCP 工具名；缺项由 `buildToolList` 抛 `INVALID_INPUT` 防漏配。
 */
export const TOOL_INPUT_SCHEMAS: Record<string, JsonSchema> = {
  // ── 会话（身份）────────────────────────────────────────────────────────
  'session.list': emptyInputSchema(),
  'session.create': {
    type: 'object',
    properties: {
      name: { type: 'string', description: '身份名称（显示在身份切换器与整窗色带）' },
      color: {
        type: 'string',
        enum: [...IDENTITY_COLOR_TOKENS],
        description: `身份色预设 token（10 选 1：${IDENTITY_COLOR_TOKEN_LIST}）；省略由 main 自动分配`,
      },
      accountHint: { type: 'string', description: '账号提示（如手机号后四位；不是凭据）' },
      proxy: {
        type: 'object',
        description: '代理配置；省略则跟随软件默认（inherit）',
        properties: {
          mode: {
            type: 'string',
            enum: ['direct', 'system', 'inherit', 'profile', 'fixed_servers'],
            description: '代理模式：直连 / 跟随系统 / 跟随软件默认 / 命名配置 / 固定服务器',
          },
          profileId: {
            type: 'string',
            description: 'mode=profile 时必填的配置 id（pxp_ 前缀）',
          },
          rules: {
            type: 'string',
            description:
              '固定服务器代理规则（mode=fixed_servers 时必填），如 http://127.0.0.1:7890；不得含账密或 direct:// 故障转移',
          },
          bypassList: { type: 'string', description: '不经过代理的主机列表（逗号分隔）' },
        },
        required: ['mode'],
        additionalProperties: false,
      },
      userAgent: { type: 'string', description: 'UA 整串覆盖；省略使用默认 UA' },
    },
    required: ['name'],
    additionalProperties: false,
  },
  'session.status': {
    type: 'object',
    properties: { sessionId: SESSION_ID },
    required: ['sessionId'],
    additionalProperties: false,
  },
  'proxy.profile.list': emptyInputSchema(),
  'session.update': {
    type: 'object',
    properties: {
      sessionId: SESSION_ID,
      patch: {
        type: 'object',
        description: '要修改的字段子集；省略的字段保持不变',
        properties: {
          name: { type: 'string', description: '新名称' },
          color: {
            type: 'string',
            enum: [...IDENTITY_COLOR_TOKENS],
            description: `新身份色预设 token（10 选 1：${IDENTITY_COLOR_TOKEN_LIST}）`,
          },
          accountHint: { type: 'string', description: '新账号提示' },
          proxy: {
            type: 'object',
            description: '新代理配置（direct / system / inherit / profile / fixed_servers；不得含账密）',
          },
          userAgent: { type: 'string', description: '新 UA 整串' },
        },
        required: [],
        additionalProperties: false,
      },
    },
    required: ['sessionId', 'patch'],
    additionalProperties: false,
  },

  // ── 标签 ───────────────────────────────────────────────────────────────
  'tab.list': {
    type: 'object',
    properties: { sessionId: SESSION_ID },
    required: ['sessionId'],
    additionalProperties: false,
  },
  'tab.open': {
    type: 'object',
    properties: {
      sessionId: SESSION_ID,
      url: { type: 'string', description: '要打开的 http(s) URL；省略打开起始页' },
      activate: { type: 'boolean', description: '是否激活（人的标签默认激活）' },
      render: {
        type: 'string',
        enum: ['visible', 'background'],
        description: '渲染方式：visible=可见标签；background=后台 OSR 标签（仅客户端）',
      },
    },
    required: ['sessionId'],
    additionalProperties: false,
  },
  'tab.close': {
    type: 'object',
    properties: { tabId: TAB_ID, sessionId: OPTIONAL_SESSION_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'tab.activate': {
    type: 'object',
    properties: { tabId: TAB_ID, sessionId: OPTIONAL_SESSION_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'page.navigate': {
    type: 'object',
    properties: {
      tabId: TAB_ID,
      url: { type: 'string', description: 'http/https URL' },
      sessionId: OPTIONAL_SESSION_ID,
    },
    required: ['tabId', 'url'],
    additionalProperties: false,
  },
  'page.back': {
    type: 'object',
    properties: { tabId: TAB_ID, sessionId: OPTIONAL_SESSION_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'page.forward': {
    type: 'object',
    properties: { tabId: TAB_ID, sessionId: OPTIONAL_SESSION_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'page.reload': {
    type: 'object',
    properties: {
      tabId: TAB_ID,
      sessionId: OPTIONAL_SESSION_ID,
      ignoreCache: { type: 'boolean', description: '是否忽略缓存强制刷新' },
    },
    required: ['tabId'],
    additionalProperties: false,
  },
  'page.findInPage': {
    type: 'object',
    properties: {
      tabId: TAB_ID,
      sessionId: OPTIONAL_SESSION_ID,
      query: { type: 'string', description: '页内查找文本' },
    },
    required: ['tabId', 'query'],
    additionalProperties: false,
  },
  'page.wait': {
    type: 'object',
    properties: {
      tabId: TAB_ID,
      sessionId: OPTIONAL_SESSION_ID,
      until: {
        type: 'object',
        description:
          '等待条件（AND 组合，至少传一项）：文本/选择器出现或消失、refGone、URL 匹配、加载完成或真实网络静默',
        properties: {
          text: { type: 'string', description: '等待该可见文本出现在任意活帧（含开放 Shadow DOM）' },
          textGone: { type: 'string', description: '等待该可见文本从全部活帧消失' },
          selector: { type: 'string', description: '等待该 CSS 选择器在任意活帧（含开放 Shadow DOM）匹配可见元素' },
          selectorGone: { type: 'string', description: '等待该 CSS 选择器在全部活帧不再匹配可见元素' },
          refGone: {
            type: 'string',
            description: '等待 page.snapshot 返回的 ref（主帧或子帧）脱离 DOM、换代次或变为不可见',
          },
          url: { type: 'string', description: '等待顶层页面 URL 包含该子串或匹配 * 通配模式' },
          load: {
            type: 'string',
            enum: ['complete', 'networkidle'],
            description: '等待加载完成或真实网络静默（零 CDP）',
          },
        },
        required: [],
        additionalProperties: false,
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1,
        description: '等待上限（毫秒）；省略时使用默认有界超时',
      },
    },
    required: ['tabId', 'until'],
    additionalProperties: false,
  },
  'page.evaluate': {
    type: 'object',
    properties: {
      tabId: TAB_ID,
      sessionId: OPTIONAL_SESSION_ID,
      expression: { type: 'string', description: '要在页面执行的 JavaScript 表达式' },
    },
    required: ['tabId', 'expression'],
    additionalProperties: false,
  },
  'page.screenshot': {
    type: 'object',
    properties: {
      tabId: TAB_ID,
      sessionId: OPTIONAL_SESSION_ID,
    },
    required: ['tabId'],
    additionalProperties: false,
  },
  'tab.requestLend': {
    type: 'object',
    properties: {
      tabId: { type: 'string', description: '要借用的人标签 id' },
      sessionId: OPTIONAL_SESSION_ID,
      reason: { type: 'string', description: '申请理由（展示给人，不可信文本）' },
    },
    required: ['tabId'],
    additionalProperties: false,
  },
  'tab.release': {
    type: 'object',
    properties: { tabId: { type: 'string', description: '要归还的借出标签 id' }, sessionId: OPTIONAL_SESSION_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'page.act': {
    type: 'object',
    properties: {
      tabId: { type: 'string', description: '目标标签 id（必须是自有标签或已借出的标签）' },
      sessionId: OPTIONAL_SESSION_ID,
      kind: {
        type: 'string',
        enum: ['click', 'hover', 'fill', 'type', 'press', 'scroll', 'select'],
        description: '输入类型；严禁传裸坐标',
      },
      ref: { type: 'string', description: 'page.snapshot 返回的元素引用（含文档代次）' },
      value: {
        type: 'string',
        description:
          'fill/type 的文本、press 的按键名或组合键（如 Control+a / Meta+a）、scroll 的像素增量、select 的选项值',
      },
      clickCount: {
        type: 'integer',
        enum: [1, 2],
        description: 'click 点击次数（1=单击，2=双击；仅 kind=click 生效）',
      },
    },
    required: ['tabId', 'kind', 'ref'],
    additionalProperties: false,
  },
  'page.snapshot': {
    type: 'object',
    properties: {
      tabId: { type: 'string', description: '要读取快照的标签 id（显式目标，I2）' },
      sessionId: OPTIONAL_SESSION_ID,
      mode: {
        type: 'string',
        enum: ['interactive', 'full'],
        description: '快照模式：interactive=交互元素优先（默认）；full=完整结构',
      },
    },
    required: ['tabId'],
    additionalProperties: false,
  },
  'page.read': {
    type: 'object',
    properties: {
      tabId: { type: 'string', description: '要读取正文的标签 id（显式目标，I2）' },
      sessionId: OPTIONAL_SESSION_ID,
      mode: {
        type: 'string',
        enum: ['text', 'outline'],
        description: '阅读模式：text=可见正文（默认）；outline=标题大纲',
      },
      maxChars: {
        type: 'integer',
        minimum: 1,
        description: '最大返回字符数（超出上限时由探针按 PAGE_READ_MAX_CHARS 封顶截断）',
      },
    },
    required: ['tabId'],
    additionalProperties: false,
  },
  'page.console': {
    type: 'object',
    properties: {
      tabId: { type: 'string', description: '标签 id（显式目标，I2）' },
      sessionId: OPTIONAL_SESSION_ID,
      levels: {
        type: 'array',
        items: {
          type: 'string',
          enum: ['verbose', 'info', 'warning', 'error'],
          description: '日志级别：verbose | info | warning | error',
        },
        description: '过滤日志级别（缺省返回全部级别）',
      },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回条数（默认 50，最大 200）' },
      sinceTs: { type: 'integer', minimum: 0, description: '只返回该毫秒时间戳之后的日志' },
    },
    required: ['tabId'],
    additionalProperties: false,
  },
  'page.network': {
    type: 'object',
    properties: {
      tabId: { type: 'string', description: '标签 id（显式目标，I2）' },
      sessionId: OPTIONAL_SESSION_ID,
      status: {
        type: 'string',
        enum: ['all', 'failed', 'slow'],
        description: '过滤条件：all（默认，全部）/ failed（网络错误或 4xx/5xx）/ slow（超过 slowThresholdMs）',
      },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回条数（默认 50，最大 200）' },
      sinceTs: { type: 'integer', minimum: 0, description: '只返回该毫秒时间戳之后发起的请求' },
      slowThresholdMs: { type: 'integer', minimum: 50, maximum: 60000, description: '慢请求阈值毫秒（默认 1000）' },
    },
    required: ['tabId'],
    additionalProperties: false,
  },

  // ── 书签 / 历史 / 下载 ─────────────────────────────────────────────────
  'bookmark.list': {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: ['session', 'global'], description: '作用域：session（默认）或 global' },
      sessionId: OPTIONAL_SESSION_ID,
    },
    required: [],
    additionalProperties: false,
  },
  'bookmark.add': {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: ['session', 'global'], description: '作用域：session（默认）或 global' },
      sessionId: OPTIONAL_SESSION_ID,
      title: { type: 'string', description: '书签标题' },
      url: { type: 'string', description: '书签 URL' },
      folder: { type: 'string', description: '书签文件夹路径；省略放在根目录' },
      parentId: { type: 'string', description: '目标父文件夹 id；空串 = 根下（与 folder 互斥优先）' },
      root: { type: 'string', enum: ['toolbar', 'other'], description: '目标根；省略默认 toolbar' },
    },
    required: ['title', 'url'],
    additionalProperties: false,
  },
  'bookmark.tree': {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: ['session', 'global'], description: '作用域：session（默认）或 global' },
      sessionId: OPTIONAL_SESSION_ID,
    },
    required: [],
    additionalProperties: false,
  },
  'bookmark.createFolder': {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: ['session', 'global'], description: '作用域：session（默认）或 global' },
      sessionId: OPTIONAL_SESSION_ID,
      parentId: { type: 'string', description: '父文件夹 id；空串 = 根下' },
      root: { type: 'string', enum: ['toolbar', 'other'], description: '目标根' },
      title: { type: 'string', description: '文件夹名' },
    },
    required: ['root', 'title'],
    additionalProperties: false,
  },
  'bookmark.update': {
    type: 'object',
    properties: {
      bookmarkId: { type: 'string', description: '书签 / 文件夹 id' },
      title: { type: 'string', description: '新标题' },
      url: { type: 'string', description: '新 URL（仅书签）' },
    },
    required: ['bookmarkId'],
    additionalProperties: false,
  },
  'bookmark.move': {
    type: 'object',
    properties: {
      bookmarkId: { type: 'string', description: '要移动的节点 id' },
      parentId: { type: 'string', description: '目标父 id；空串 = 根下' },
      root: { type: 'string', enum: ['toolbar', 'other'], description: '目标根' },
      position: { type: 'integer', minimum: 0, description: '目标位置；省略追加末尾' },
      targetScope: { type: 'string', enum: ['global', 'session'], description: '跨作用域移动目标作用域' },
      targetSessionId: { type: 'string', description: '目标为 session 时的目标身份 id' },
    },
    required: ['bookmarkId', 'parentId', 'root'],
    additionalProperties: false,
  },
  'bookmark.remove': {
    type: 'object',
    properties: {
      bookmarkId: { type: 'string', description: '要删除的书签 id（显式目标，I2）' },
      sessionId: OPTIONAL_SESSION_ID,
    },
    required: ['bookmarkId'],
    additionalProperties: false,
  },
  'history.search': {
    type: 'object',
    properties: {
      sessionId: SESSION_ID,
      query: { type: 'string', description: '搜索词；省略列出最近历史' },
      limit: { type: 'integer', minimum: 1, description: '最多返回条数' },
      beforeTs: { type: 'number', minimum: 0, description: '游标时间：与 beforeId 组成复合游标' },
      beforeId: { type: 'integer', minimum: 1, description: '游标 id：同一毫秒内继续翻页' },
    },
    required: ['sessionId'],
    additionalProperties: false,
  },
  'history.clear': {
    type: 'object',
    properties: {
      sessionId: SESSION_ID,
      fromTs: {
        type: 'number',
        minimum: 0,
        description: '删除该时间戳（毫秒）及之前的记录；省略表示全部清空',
      },
    },
    required: ['sessionId'],
    additionalProperties: false,
  },
  'download.list': {
    type: 'object',
    properties: { sessionId: SESSION_ID },
    required: ['sessionId'],
    additionalProperties: false,
  },

  // ── 应用 / 偏好 ────────────────────────────────────────────────────────
  'settings.get': emptyInputSchema(),
  'grant.list': emptyInputSchema(),
  'grant.capabilities': emptyInputSchema(),
  'ginko.overview': emptyInputSchema(),
  'pkg.skill': {
    type: 'object',
    properties: {
      skillId: {
        type: 'string',
        description: '技能唯一标识（<namespace>/<slug>，如 ginko/multi-account-browse）',
      },
    },
    required: ['skillId'],
    additionalProperties: false,
  },
  'grant.request': {
    type: 'object',
    properties: {
      capabilities: {
        type: 'array',
        items: { type: 'string' },
        description: '要申请的能力 id 列表',
      },
      scope: {
        type: 'object',
        description: '申请作用域；origins 不得为 all（仅人可在设置里授予不限站点）',
        properties: {
          sessions: { type: 'array', items: { type: 'string' }, description: '显式 sessionId 数组' },
          origins: { type: 'array', items: { type: 'string' }, description: 'origin 模式数组，禁止 all' },
          entities: {
            type: 'array',
            items: { type: 'string' },
            description: '实体目标 entityRef 数组（data.* 的 targetKind: entity 必需；不得为空串）',
          },
          global: {
            type: 'boolean',
            description: '是否申请全局共享只读域（如读取全局书签；默认 false）',
          },
        },
        required: ['sessions', 'origins'],
        additionalProperties: false,
      },
      reason: { type: 'string', description: '申请理由（展示给人，不可信文本）' },
      constraints: { type: 'object', description: 'M1 忽略；M2 才求值的约束' },
    },
    required: ['capabilities', 'scope', 'reason'],
    additionalProperties: false,
  },
  'grant.revoke': {
    type: 'object',
    properties: { grantId: { type: 'string', description: '要撤销的本客户端 Grant id' } },
    required: ['grantId'],
    additionalProperties: false,
  },
  'confirmation.status': {
    type: 'object',
    properties: { confirmationId: { type: 'string', description: '要查询的确认卡 id' } },
    required: ['confirmationId'],
    additionalProperties: false,
  },
  'settings.update': {
    type: 'object',
    properties: {
      patch: {
        type: 'object',
        description: '要更新的非敏感 UI 偏好子集；省略的字段保持不变',
        properties: {
          bookmarkBarVisible: { type: 'boolean', description: '是否常驻显示书签栏' },
          defaultBookmarkScope: {
            type: 'string',
            enum: ['global', 'session'],
            description: '收藏小卡片默认作用域',
          },
          addressBarPins: {
            type: 'object',
            description: '地址栏工具常驻偏好（home/agent/inbox/downloads/permissions/history/bookmarks 布尔映射）',
          },
          searchEngineTemplate: {
            type: 'string',
            description: '默认搜索引擎模板，%s 为查询占位符',
          },
          homeUrl: {
            type: 'string',
            description: '主页地址；空串表示使用内置起始页',
          },
          shellTransparency: {
            type: 'string',
            enum: ['opaque', 'low', 'medium', 'high'],
            description: 'macOS 壳层毛玻璃透明度档位（opaque=不透明 / low=低透 / medium=中透 / high=高透）',
          },
          closeBehavior: {
            type: 'string',
            enum: ['tray', 'quit'],
            description: '关闭最后一个可见窗口：托盘后台或完全退出',
          },
          hideClientUserAgent: {
            type: 'boolean',
            description: '是否隐藏默认 User-Agent 中的 Ginko 客户端标识（仅保留标准 Chromium UA）',
          },
          softwareProxy: {
            type: 'object',
            description: '软件默认出口（direct / system / profile；禁止 inherit；无账密）',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
    required: ['patch'],
    additionalProperties: false,
  },

  // ── 平台声明式只读三原语与伴生 RPA 状态上报 / 绑定同步（0065 / 0026） ─────────
  'platform.identityProbe': {
    type: 'object',
    properties: {
      sessionId: SESSION_ID,
      packageId: { type: 'string', description: '已启动且过 I24 验签的官方平台包 id' },
      platformId: { type: 'string', description: '平台标识（如 console / analytics）' },
      tabId: { type: 'string', description: '可选：已有自有/借出标签 id；省略时在当前会话自有标签中探测' },
      endpointId: { type: 'string', description: '可选：包内声明的只读身份端点 id' },
    },
    required: ['sessionId', 'packageId', 'platformId'],
    additionalProperties: false,
  },
  'platform.signedFetch': {
    type: 'object',
    properties: {
      tabId: TAB_ID,
      packageId: { type: 'string', description: '已启动且过 I24 验签的官方平台包 id' },
      endpointId: { type: 'string', description: '包内 endpoints.yaml 声明的只读端点 id（禁裸 URL）' },
      params: { type: 'object', description: '路径/查询参数对象（按端点 Schema 强校验）' },
      body: { type: 'object', description: 'POST 只读查询请求体（GET/HEAD 禁传）' },
    },
    required: ['tabId', 'packageId', 'endpointId'],
    additionalProperties: false,
  },
  'platform.downloadFile': {
    type: 'object',
    properties: {
      sessionId: SESSION_ID,
      packageId: { type: 'string', description: '已启动且过 I24 验签的官方平台包 id' },
      url: { type: 'string', description: 'https 下载地址（host 须精确命中包 download.allowedHosts）' },
      expectedSourceId: { type: 'string', description: '可选：预期 source id（审计与落盘命名）' },
      suggestedFilename: { type: 'string', description: '可选：建议文件名（主进程清洗防路径穿越）' },
    },
    required: ['sessionId', 'packageId', 'url'],
    additionalProperties: false,
  },
  'rpa.companion.reportState': {
    type: 'object',
    properties: {
      companionId: { type: 'string', description: '伴生采集器 id' },
      packageId: { type: 'string', description: '归属官方平台包 id' },
      version: { type: 'string', description: '伴生采集器版本号' },
      heartbeatAt: { type: 'number', description: '心跳毫秒时间戳' },
      controlEndpoint: { type: 'string', description: '可选：本机回环控制地址（仅 127.0.0.1）' },
      plans: { type: 'array', description: '采集计划只读投影列表' },
      tools: {
        type: 'array',
        description: '可选：伴生声明的动态工具列表（<packageId>.*）',
        items: {
          type: 'object',
          description: '动态工具元数据声明',
          properties: {
            id: { type: 'string', description: '工具能力 id（须以 <packageId>. 为前缀）' },
            tier: {
              type: 'string',
              enum: ['read', 'act', 'act.lent', 'platform.write', 'data.write', 'system'],
              description: '能力档位（禁止 human-only）',
            },
            description: { type: 'string', description: '工具说明' },
            targetKind: {
              type: 'string',
              enum: ['none', 'session', 'entity'],
              description: '目标种类',
            },
            inputSchema: { type: 'object', description: '工具入参 JSON Schema' },
            auditFields: {
              type: 'array',
              items: { type: 'string' },
              description: '可选：审计字段白名单',
            },
            taskSupport: {
              type: 'string',
              enum: ['optional'],
              description: '可选：支持 MCP Tasks 异步长任务',
            },
          },
          required: ['id', 'tier', 'description', 'targetKind', 'inputSchema'],
          additionalProperties: false,
        },
      },
      entityBindings: {
        type: 'array',
        description: '可选：伴生同步的业务实体与浏览器会话关联列表',
        items: COMPANION_ENTITY_BINDING_ITEM,
      },
    },
    required: ['companionId', 'packageId', 'version', 'heartbeatAt', 'plans'],
    additionalProperties: false,
  },
  'rpa.companion.syncBindings': {
    type: 'object',
    properties: {
      companionId: { type: 'string', description: '伴生采集器 id' },
      packageId: { type: 'string', description: '归属官方平台包 id' },
      bindings: {
        type: 'array',
        description: '业务实体与浏览器会话关联列表（空数组表示当前无已绑定实体）',
        items: COMPANION_ENTITY_BINDING_ITEM,
      },
    },
    required: ['companionId', 'packageId', 'bindings'],
    additionalProperties: false,
  },
}

const RECT: JsonSchemaObjectProperty = {
  type: 'object',
  description: '窗口内容坐标系矩形',
  properties: {
    x: { type: 'number' },
    y: { type: 'number' },
    width: { type: 'number' },
    height: { type: 'number' },
  },
  required: ['x', 'y', 'width', 'height'],
  additionalProperties: false,
}

const SIZE: JsonSchemaObjectProperty = {
  type: 'object',
  description: '宽高',
  properties: {
    width: { type: 'number' },
    height: { type: 'number' },
  },
  required: ['width', 'height'],
  additionalProperties: false,
}

const POINT_DELTA: JsonSchemaObjectProperty = {
  type: 'object',
  description: '拖拽增量',
  properties: {
    x: { type: 'number' },
    y: { type: 'number' },
  },
  required: ['x', 'y'],
  additionalProperties: false,
}

/** human-only / viewAction 能力的运行期 Schema（不导出 MCP，但 ControlGate 同样强校验）。 */
export const HUMAN_AND_VIEW_SCHEMAS: Record<string, JsonSchema> = {
  // ── 壳层几何 / 浮层（viewAction）───────────────────────────────────────
  'layout.reportViewport': {
    type: 'object',
    properties: {
      rect: RECT,
      transition: { type: 'string', enum: ['capture', 'hold', 'commit'], description: '视口过渡桥接相位' },
    },
    required: ['rect'],
    additionalProperties: false,
  },
  'layout.updateWindowControls': {
    type: 'object',
    properties: {
      color: { type: 'string', description: '标题栏底色' },
      symbolColor: { type: 'string', description: '系统按钮前景色' },
    },
    required: ['color', 'symbolColor'],
    additionalProperties: false,
  },
  'ui.setScale': {
    type: 'object',
    properties: {
      scale: { type: 'number', enum: [0.85, 0.9, 1, 1.1, 1.25, 1.5], description: '界面缩放档位' },
    },
    required: ['scale'],
    additionalProperties: false,
  },
  'shell.reportError': {
    type: 'object',
    properties: {
      level: { type: 'string', enum: ['warn', 'error'], description: '错误级别' },
      event: { type: 'string', description: '固定事件名（不含页面文本）' },
      message: { type: 'string', description: '错误摘要（main 侧再脱敏）' },
      stack: { type: 'string', description: '栈摘要（截断到前 3 帧）' },
    },
    required: ['level', 'event', 'message'],
    additionalProperties: false,
  },
  'bookmark.exportHtml': {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: ['session', 'global'], description: '导出作用域' },
      sessionId: OPTIONAL_SESSION_ID,
    },
    required: [],
    additionalProperties: false,
  },
  'bookmark.openFolderMenu': {
    type: 'object',
    properties: {
      bookmarkId: { type: 'string', description: '文件夹 id' },
      x: { type: 'number', description: '锚点 x（CSS px）' },
      y: { type: 'number', description: '锚点 y（CSS px）' },
    },
    required: ['bookmarkId', 'x', 'y'],
    additionalProperties: false,
  },
  'diagnostic.query': {
    type: 'object',
    properties: {
      level: { type: 'string', enum: ['debug', 'info', 'warn', 'error', 'fatal'], description: '日志级别' },
      subsystem: { type: 'string', description: '子系统闭集' },
      sessionId: { type: 'string', description: '按身份过滤' },
      traceId: { type: 'string', description: '按 traceId 过滤' },
      keyword: { type: 'string', description: '按 event / msg 关键词过滤' },
      beforeTs: { type: 'number', description: '游标：仅返回早于或等于该时间戳的记录' },
      beforeOffset: { type: 'integer', minimum: 0, description: '同毫秒游标已读条数偏移' },
      limit: { type: 'integer', minimum: 1, description: '分页大小（≤500）' },
      offset: { type: 'integer', minimum: 0, description: '分页偏移' },
    },
    required: [],
    additionalProperties: false,
  },
  'diagnostic.export': emptyInputSchema(),
  'ui.setViewMode': {
    type: 'object',
    properties: { mode: { type: 'object', description: '窗口视图模式' } },
    required: ['mode'],
    additionalProperties: false,
  },
  'ui.setContent': {
    type: 'object',
    properties: { content: { type: 'object', description: '窗口内容模式' } },
    required: ['content'],
    additionalProperties: false,
  },
  'ui.openSurface': {
    type: 'object',
    properties: { surface: { type: 'object', description: '浮层请求' } },
    required: ['surface'],
    additionalProperties: false,
  },
  'ui.closeSurface': {
    type: 'object',
    properties: { surfaceId: { type: 'string', description: '要关闭的浮层 id；省略关栈顶' } },
    required: [],
    additionalProperties: false,
  },
  'ui.reportSurfaceMetrics': {
    type: 'object',
    properties: {
      surfaceId: { type: 'string', description: '浮层 id' },
      intrinsicSize: SIZE,
    },
    required: ['surfaceId', 'intrinsicSize'],
    additionalProperties: false,
  },
  'ui.moveSurface': {
    type: 'object',
    properties: {
      surfaceId: { type: 'string', description: '浮层 id' },
      delta: POINT_DELTA,
    },
    required: ['surfaceId', 'delta'],
    additionalProperties: false,
  },
  'ui.pointerDown': {
    type: 'object',
    properties: {
      region: { type: 'string', enum: ['chrome', 'catcher'], description: '指针按下区域' },
    },
    required: ['region'],
    additionalProperties: false,
  },
  'ui.setThemePreference': {
    type: 'object',
    properties: {
      preference: { type: 'string', enum: ['system', 'dark', 'light'], description: '主题偏好' },
    },
    required: ['preference'],
    additionalProperties: false,
  },
  'notice.raise': {
    type: 'object',
    properties: {
      severity: { type: 'string', enum: ['info', 'success', 'warning', 'error'] },
      message: { type: 'string' },
      detail: { type: 'string' },
      ttlMs: { type: 'integer', minimum: 1 },
      dedupeKey: { type: 'string' },
      untrusted: { type: 'boolean' },
    },
    required: ['severity', 'message'],
    additionalProperties: false,
  },
  'notice.dismiss': {
    type: 'object',
    properties: { noticeId: { type: 'string' } },
    required: ['noticeId'],
    additionalProperties: false,
  },
  'notice.setExpanded': {
    type: 'object',
    properties: {
      noticeId: { type: 'string' },
      expanded: { type: 'boolean' },
    },
    required: ['noticeId', 'expanded'],
    additionalProperties: false,
  },
  'ui.resolveDecision': {
    type: 'object',
    properties: {
      decisionId: { type: 'string' },
      actionId: { type: 'string' },
      reason: { type: 'string' },
    },
    required: ['decisionId', 'actionId'],
    additionalProperties: false,
  },
  'ui.submitHttpAuth': {
    type: 'object',
    properties: {
      challengeId: { type: 'string' },
      action: { type: 'string', enum: ['submit', 'cancel'] },
      username: { type: 'string' },
      password: { type: 'string' },
    },
    required: ['challengeId', 'action'],
    additionalProperties: false,
  },
  'password.list': {
    type: 'object',
    properties: {
      query: { type: 'string' },
      scope: { type: 'string', enum: ['all', 'global', 'session'] },
      sessionId: OPTIONAL_SESSION_ID,
    },
    required: [],
    additionalProperties: false,
  },
  'password.save': {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: ['global', 'session'] },
      sessionId: OPTIONAL_SESSION_ID,
      origin: { type: 'string' },
      username: { type: 'string' },
      password: { type: 'string' },
    },
    required: ['scope', 'origin', 'username', 'password'],
    additionalProperties: false,
  },
  'password.update': {
    type: 'object',
    properties: {
      credentialId: { type: 'string' },
      origin: { type: 'string' },
      username: { type: 'string' },
      password: { type: 'string' },
      scope: { type: 'string', enum: ['global', 'session'] },
      sessionId: OPTIONAL_SESSION_ID,
    },
    required: ['credentialId'],
    additionalProperties: false,
  },
  'password.remove': {
    type: 'object',
    properties: {
      credentialId: { type: 'string' },
    },
    required: ['credentialId'],
    additionalProperties: false,
  },
  'password.reveal': {
    type: 'object',
    properties: {
      credentialId: { type: 'string' },
    },
    required: ['credentialId'],
    additionalProperties: false,
  },
  'password.resolvePrompt': {
    type: 'object',
    properties: {
      promptId: { type: 'string' },
      action: { type: 'string', enum: ['save', 'dismiss'] },
      scope: { type: 'string', enum: ['global', 'session'] },
      username: { type: 'string' },
      password: { type: 'string' },
    },
    required: ['promptId', 'action'],
    additionalProperties: false,
  },
  'password.applyAutofill': {
    type: 'object',
    properties: {
      requestId: { type: 'string' },
      credentialId: { type: 'string' },
    },
    required: ['requestId', 'credentialId'],
    additionalProperties: false,
  },
  'decision.listPending': emptyInputSchema(),
  'session.switch': {
    type: 'object',
    properties: { sessionId: SESSION_ID },
    required: ['sessionId'],
    additionalProperties: false,
  },
  'nav.zoom': {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['in', 'out', 'reset'] },
    },
    required: ['action'],
    additionalProperties: false,
  },
  'app.newWindow': {
    type: 'object',
    properties: { sessionId: SESSION_ID },
    required: ['sessionId'],
    additionalProperties: false,
  },
  'app.closeWindow': emptyInputSchema(),

  // ── human-only 业务 / 壳层动作 ─────────────────────────────────────────
  'session.setAllowEvaluate': {
    type: 'object',
    properties: {
      sessionId: SESSION_ID,
      allow: { type: 'boolean', description: '是否允许 page.evaluate' },
    },
    required: ['sessionId', 'allow'],
    additionalProperties: false,
  },
  'session.inspectExposure': {
    type: 'object',
    properties: {
      sessionId: SESSION_ID,
      probeExit: { type: 'boolean', description: '是否经该身份网络外发出口探测（默认 false）' },
    },
    required: ['sessionId'],
    additionalProperties: false,
  },
  'session.togglePin': {
    type: 'object',
    properties: { sessionId: SESSION_ID },
    required: ['sessionId'],
    additionalProperties: false,
  },
  'session.reorder': {
    type: 'object',
    properties: {
      sessionId: SESSION_ID,
      toIndex: { type: 'integer', minimum: 0, description: '目标序号（同组内调整）' },
    },
    required: ['sessionId', 'toIndex'],
    additionalProperties: false,
  },
  'session.showMenu': {
    type: 'object',
    properties: { sessionId: SESSION_ID },
    required: ['sessionId'],
    additionalProperties: false,
  },
  'proxy.profile.create': {
    type: 'object',
    properties: {
      name: { type: 'string', description: '配置显示名' },
      protocol: { type: 'string', enum: ['http', 'https', 'socks5'], description: '代理协议' },
      host: { type: 'string', description: '主机名或 IP（不得含 userinfo）' },
      port: { type: 'integer', minimum: 1, maximum: 65535, description: '端口' },
      bypassList: { type: 'string', description: '不经过代理的主机列表（逗号分隔）' },
      credential: {
        type: 'object',
        description: '一次性账密；响应与投影只留 hasCredential',
        properties: {
          username: { type: 'string', description: '代理用户名' },
          password: { type: 'string', description: '代理密码' },
        },
        required: ['username', 'password'],
        additionalProperties: false,
      },
    },
    required: ['name', 'protocol', 'host', 'port'],
    additionalProperties: false,
  },
  'proxy.profile.update': {
    type: 'object',
    properties: {
      profileId: { type: 'string', description: '要修改的配置 id（pxp_）' },
      patch: {
        type: 'object',
        description: '要修改的字段子集；省略的字段保持不变',
        properties: {
          name: { type: 'string', description: '新名称' },
          protocol: { type: 'string', enum: ['http', 'https', 'socks5'], description: '新协议' },
          host: { type: 'string', description: '新主机' },
          port: { type: 'integer', minimum: 1, maximum: 65535, description: '新端口' },
          bypassList: { type: 'string', description: '新绕过列表；空串表示清空' },
        },
        required: [],
        additionalProperties: false,
      },
      credential: {
        type: 'object',
        description: '一次性账密；传 null 清密；响应不回显',
        properties: {
          username: { type: 'string', description: '代理用户名' },
          password: { type: 'string', description: '代理密码' },
        },
        required: ['username', 'password'],
        additionalProperties: false,
      },
    },
    required: ['profileId', 'patch'],
    additionalProperties: false,
  },
  'proxy.profile.delete': {
    type: 'object',
    properties: { profileId: { type: 'string', description: '要删除的配置 id（pxp_）' } },
    required: ['profileId'],
    additionalProperties: false,
  },
  'session.delete': {
    type: 'object',
    properties: { sessionId: SESSION_ID },
    required: ['sessionId'],
    additionalProperties: false,
  },
  'tab.togglePin': {
    type: 'object',
    properties: { tabId: TAB_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'tab.toggleMute': {
    type: 'object',
    properties: { tabId: TAB_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'tab.reorder': {
    type: 'object',
    properties: {
      tabId: TAB_ID,
      toIndex: { type: 'integer', minimum: 0, description: '目标序号' },
    },
    required: ['tabId', 'toIndex'],
    additionalProperties: false,
  },
  'tab.closeOthers': {
    type: 'object',
    properties: { tabId: TAB_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'tab.activateIndex': {
    type: 'object',
    properties: {
      index: { type: 'integer', description: '0..8 或 -1 表示最后一个' },
    },
    required: ['index'],
    additionalProperties: false,
  },
  'tab.cycle': {
    type: 'object',
    properties: {
      step: { type: 'integer', enum: [1, -1], description: '循环方向' },
    },
    required: ['step'],
    additionalProperties: false,
  },
  'tab.startMirror': {
    type: 'object',
    properties: { tabId: TAB_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'tab.stopMirror': emptyInputSchema(),
  'audit.list': {
    type: 'object',
    properties: {
      limit: { type: 'integer', minimum: 1, description: '最多返回条数' },
      beforeSeq: { type: 'integer', minimum: 1, description: '仅返回 auditSeq 严格小于该值的更早记录' },
      tier: { type: 'string', description: '按能力档位过滤（all 或具体档位）' },
    },
    required: [],
    additionalProperties: false,
  },
  'needsHuman.list': emptyInputSchema(),
  'needsHuman.handle': {
    type: 'object',
    properties: { tabId: TAB_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'tab.takeOver': {
    type: 'object',
    properties: { tabId: TAB_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'tab.lend': {
    type: 'object',
    properties: {
      tabId: TAB_ID,
      clientId: { type: 'string', description: '目标已配对未吊销客户端 id' },
      ttlMs: { type: 'integer', minimum: 1, description: '可选：借出超时（毫秒），到期自动收回' },
    },
    required: ['tabId', 'clientId'],
    additionalProperties: false,
  },
  'tab.approveLend': {
    type: 'object',
    properties: { tabId: TAB_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'tab.rejectLend': {
    type: 'object',
    properties: { tabId: TAB_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'tab.reclaim': {
    type: 'object',
    properties: { tabId: TAB_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'lend.listRequests': emptyInputSchema(),
  'tab.showMenu': {
    type: 'object',
    properties: { tabId: TAB_ID },
    required: ['tabId'],
    additionalProperties: false,
  },
  'tab.restoreRecentlyClosed': emptyInputSchema(),
  'nav.go': {
    type: 'object',
    properties: { input: { type: 'string', description: '地址栏提交文本' } },
    required: ['input'],
    additionalProperties: false,
  },
  'nav.back': emptyInputSchema(),
  'nav.forward': emptyInputSchema(),
  'nav.reload': {
    type: 'object',
    properties: { ignoreCache: { type: 'boolean' } },
    required: [],
    additionalProperties: false,
  },
  'nav.stop': emptyInputSchema(),
  'nav.home': emptyInputSchema(),
  'find.start': {
    type: 'object',
    properties: { query: { type: 'string', description: '查找词' } },
    required: [],
    additionalProperties: false,
  },
  'find.update': {
    type: 'object',
    properties: { query: { type: 'string', description: '查找词' } },
    required: ['query'],
    additionalProperties: false,
  },
  'find.next': {
    type: 'object',
    properties: { forward: { type: 'boolean', description: 'true 下一处 / false 上一处' } },
    required: ['forward'],
    additionalProperties: false,
  },
  'find.stop': emptyInputSchema(),
  'history.remove': {
    type: 'object',
    properties: {
      entryId: { type: 'integer', minimum: 1, description: '历史记录自增 id' },
      sessionId: { type: 'string', description: '身份 id（缺省为当前窗口身份）' },
    },
    required: ['entryId'],
    additionalProperties: false,
  },
  'permission.list': {
    type: 'object',
    properties: { sessionId: { type: 'string', description: '身份 id（缺省为当前窗口身份）' } },
    required: [],
    additionalProperties: false,
  },
  'permission.revoke': {
    type: 'object',
    properties: {
      sessionId: { type: 'string', description: '身份 id（缺省为当前窗口身份）' },
      origin: { type: 'string', description: '站点 origin，如 https://app.example.com' },
      permission: {
        type: 'string',
        enum: ['camera', 'microphone', 'notifications', 'clipboard-read', 'geolocation'],
        description: '只撤销这一项；缺省撤销该站点全部',
      },
    },
    required: ['origin'],
    additionalProperties: false,
  },
  'download.clear': {
    type: 'object',
    properties: { sessionId: { type: 'string', description: '身份 id（缺省为当前窗口身份）' } },
    required: [],
    additionalProperties: false,
  },
  'download.open': {
    type: 'object',
    properties: { downloadId: { type: 'string', description: '下载记录 id' } },
    required: ['downloadId'],
    additionalProperties: false,
  },
  'download.showInFolder': {
    type: 'object',
    properties: { downloadId: { type: 'string', description: '下载记录 id' } },
    required: ['downloadId'],
    additionalProperties: false,
  },
  'download.cancel': {
    type: 'object',
    properties: { downloadId: { type: 'string', description: '进行中的下载记录 id' } },
    required: ['downloadId'],
    additionalProperties: false,
  },
  'download.retry': {
    type: 'object',
    properties: { downloadId: { type: 'string', description: '中断或已取消的下载记录 id' } },
    required: ['downloadId'],
    additionalProperties: false,
  },
  'migrate.chromeBookmarks': {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: ['html', 'json'], description: '导入文件格式' },
      scope: {
        type: 'string',
        enum: ['session', 'global'],
        description: '导入作用域（默认 global / session 视调用方）',
      },
      sessionId: OPTIONAL_SESSION_ID,
    },
    required: ['mode'],
    additionalProperties: false,
  },
  'migrate.chromeHistory': emptyInputSchema(),
  'migrate.chromePasswords': {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        enum: ['direct', 'csv'],
        description: '导入方式：direct 直读 Chrome 本地库 / csv 导入文件',
      },
      scope: {
        type: 'string',
        enum: ['global', 'session'],
        description: '导入作用域（默认 global 全身份可用）',
      },
      sessionId: OPTIONAL_SESSION_ID,
    },
    required: [],
    additionalProperties: false,
  },
  'pairing.list': emptyInputSchema(),
  'pairing.create': {
    type: 'object',
    properties: {
      displayName: { type: 'string', description: '客户端显示名' },
      harnessKind: {
        type: 'string',
        enum: ['claude-code', 'codex', 'cursor', 'generic'],
        description: 'harness 类型',
      },
    },
    required: ['displayName', 'harnessKind'],
    additionalProperties: false,
  },
  'pairing.revoke': {
    type: 'object',
    properties: { clientId: { type: 'string' } },
    required: ['clientId'],
    additionalProperties: false,
  },
  'pairing.delete': {
    type: 'object',
    properties: { clientId: { type: 'string' } },
    required: ['clientId'],
    additionalProperties: false,
  },
  'grant.admin.list': {
    type: 'object',
    properties: { clientId: { type: 'string', description: '可选：按凭据 clientId 筛选' } },
    required: [],
    additionalProperties: false,
  },
  'grant.admin.create': {
    type: 'object',
    properties: {
      clientId: { type: 'string', description: '目标配对凭据 clientId' },
      scopeKind: { type: 'string', enum: ['site', 'session', 'all_sessions'], description: '授权范围' },
      depth: { type: 'string', enum: ['readonly', 'operate'], description: '授权深度' },
      sessionId: { type: 'string', description: '单站点 / 单身份范围必传的目标身份 id' },
      origin: { type: 'string', description: '单站点范围必传的精确站点 origin' },
      allowSubdomains: {
        type: 'boolean',
        description: '单站点范围可选：是否显式开启子域通配（仅允许非公共托管域）',
      },
      excludeSessions: {
        type: 'array',
        items: { type: 'string' },
        description: '全浏览器范围可选排除的隐私身份 id 列表',
      },
      ttl: { type: 'string', enum: ['today', '30d', 'forever'], description: '有效期' },
    },
    required: ['clientId', 'scopeKind', 'depth', 'ttl'],
    additionalProperties: false,
  },
  'grant.admin.revoke': {
    type: 'object',
    properties: { grantId: { type: 'string', description: '要撤销的 Grant id' } },
    required: ['grantId'],
    additionalProperties: false,
  },
  'mcp.setHttpPort': {
    type: 'object',
    properties: { port: { type: 'integer', minimum: 1024, maximum: 65535, description: '回环固定监听端口' } },
    required: ['port'],
    additionalProperties: false,
  },
  'cli.status': emptyInputSchema(),
  'cli.installPath': emptyInputSchema(),
  'cli.uninstallPath': emptyInputSchema(),
  'skill.sync.status': emptyInputSchema(),
  'skill.sync.apply': {
    type: 'object',
    properties: {
      agentIds: {
        type: 'array',
        items: {
          type: 'string',
          enum: ['claude-code', 'codex', 'cursor', 'antigravity', 'agents-shared'],
        },
        description: '要写入极薄 Ginko Router Skill 的本机 Agent 目录标识列表',
      },
    },
    required: ['agentIds'],
    additionalProperties: false,
  },
  'confirmation.list': emptyInputSchema(),
  'confirmation.approve': {
    type: 'object',
    properties: {
      confirmationId: { type: 'string' },
      mode: { type: 'string', enum: ['once', 'day', 'forever'] },
    },
    required: ['confirmationId', 'mode'],
    additionalProperties: false,
  },
  'confirmation.reject': {
    type: 'object',
    properties: { confirmationId: { type: 'string' } },
    required: ['confirmationId'],
    additionalProperties: false,
  },
  'pkg.start': {
    type: 'object',
    properties: { packageId: { type: 'string' } },
    required: ['packageId'],
    additionalProperties: false,
  },
  'pkg.stop': {
    type: 'object',
    properties: { packageId: { type: 'string' } },
    required: ['packageId'],
    additionalProperties: false,
  },
  'pkg.store.refresh': {
    type: 'object',
    properties: { force: { type: 'boolean' } },
    required: [],
    additionalProperties: false,
  },
  'pkg.store.preview': {
    type: 'object',
    properties: { packageId: { type: 'string' }, version: { type: 'string' } },
    required: ['packageId'],
    additionalProperties: false,
  },
  'pkg.install': {
    type: 'object',
    properties: {
      packageId: { type: 'string' },
      version: { type: 'string' },
      expectedDirSha256: { type: 'string' },
    },
    required: ['packageId'],
    additionalProperties: false,
  },
  'pkg.upgrade': {
    type: 'object',
    properties: {
      packageId: { type: 'string' },
      version: { type: 'string' },
      expectedDirSha256: { type: 'string' },
    },
    required: ['packageId'],
    additionalProperties: false,
  },
  'pkg.rollback': {
    type: 'object',
    properties: { packageId: { type: 'string' }, targetVersion: { type: 'string' } },
    required: ['packageId', 'targetVersion'],
    additionalProperties: false,
  },
  'pkg.uninstall': {
    type: 'object',
    properties: { packageId: { type: 'string' } },
    required: ['packageId'],
    additionalProperties: false,
  },
  'app.setDefaultBrowser': {
    type: 'object',
    properties: { enable: { type: 'boolean' } },
    required: ['enable'],
    additionalProperties: false,
  },
  'app.clearSiteData': {
    type: 'object',
    properties: {
      sessionId: OPTIONAL_SESSION_ID,
      origin: { type: 'string', description: '要清除的站点 origin' },
    },
    required: ['origin'],
    additionalProperties: false,
  },
  'devtools.toggle': {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['toggle', 'open', 'close', 'set-dock', 'resize'] },
      dock: { type: 'string', enum: ['right', 'bottom', 'detach'] },
      sizePx: { type: 'integer', minimum: 160, maximum: 1600 },
      tabId: { type: 'string' },
    },
    required: [],
    additionalProperties: false,
  },
  'devtools.inspect': {
    type: 'object',
    properties: {
      x: { type: 'number' },
      y: { type: 'number' },
      tabId: { type: 'string' },
    },
    required: [],
    additionalProperties: false,
  },
  'rpa.companion.control': {
    type: 'object',
    properties: {
      companionId: { type: 'string', description: '目标伴生采集器 id' },
      action: { type: 'string', enum: ['run_now', 'pause', 'resume', 'update_plan'], description: '人工控制动作' },
      planId: { type: 'string', description: '可选：目标计划 id' },
      entityRef: { type: 'string', description: '可选：目标实体引用' },
      payload: { type: 'object', description: '可选：附加动作参数' },
    },
    required: ['companionId', 'action'],
    additionalProperties: false,
  },
  'rpa.companion.status': {
    type: 'object',
    properties: {
      companionId: { type: 'string', description: '可选：过滤单个伴生采集器 id' },
    },
    required: [],
    additionalProperties: false,
  },
}

/** 全能力运行期 Schema（MCP 工具面 + 人侧 IPC / 浮层）。 */
export const ALL_CAPABILITY_SCHEMAS: Record<string, JsonSchema> = {
  ...TOOL_INPUT_SCHEMAS,
  ...HUMAN_AND_VIEW_SCHEMAS,
}

/** 启动自检：每个已注册能力都必须有运行期 Schema，且显式声明的 `auditFields` 均属于 `properties`。 */
export function assertAllCapabilitySchemas(
  capabilities: ReadonlyArray<{
    id: string
    inputSchema?: JsonSchema | undefined
    auditFields?: readonly string[] | undefined
  }>,
): void {
  for (const capability of capabilities) {
    const schema = capability.inputSchema ?? ALL_CAPABILITY_SCHEMAS[capability.id]
    if (schema === undefined) {
      throw new GinkoError('INVALID_INPUT', `缺少能力 schema：${capability.id}`)
    }
    for (const field of capability.auditFields ?? []) {
      if (!Object.hasOwn(schema.properties, field)) {
        throw new GinkoError(
          'INVALID_INPUT',
          `能力 ${capability.id} 声明了不存在于 inputSchema.properties 的审计字段：${field}`,
        )
      }
    }
  }
}

/** 由 `targetKind` 派生：`none` 免显式目标，其余必须有目标。 */
export function toolRequiresTarget(capability: { targetKind: CapabilityTargetKind }): boolean {
  return capability.targetKind !== 'none'
}

/**
 * 兼容旧调用点：暴露工具的 `id → requiresTarget`。
 * 以注册表 `targetKind` 为真源；未出现在入参列表中的 id 不在此表。
 */
export function buildRequiresTargetMap(capabilities: ToolListCapability[]): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const capability of capabilities) {
    if (capability.humanOnly || capability.viewAction) continue
    out[capability.id] = toolRequiresTarget(capability)
  }
  return out
}

// ── tools/list 生成 ───────────────────────────────────────────────────────

/** `tools/list` 的一个工具条目（MCP `Tool` 的协议子集）。 */
export type McpToolDefinition = {
  name: string
  description: string
  inputSchema: JsonSchema
  taskSupport?: 'optional'
}

/**
 * 非 `read` 能力统一附加的 `confirmationId` 属性（control-plane §3.1 / mcp-protocol §2）。
 * 只进 `properties`、不进 `required`：轮询模式「仅这次」获批后重调才携带，其余情况省略。
 */
const CONFIRMATION_ID_PROPERTY: JsonSchemaProperty = {
  type: 'string',
  description: '轮询模式下「仅这次」获批后重调时携带的确认卡 id；其余情况省略',
}

/** 返回附加 `confirmationId` 后的新 Schema（不修改静态表，避免跨调用互相污染）。 */
function withConfirmationId(schema: JsonSchema): JsonSchema {
  return {
    type: 'object',
    properties: {
      ...schema.properties,
      confirmationId: { ...CONFIRMATION_ID_PROPERTY },
    },
    required: [...schema.required],
    additionalProperties: schema.additionalProperties,
  }
}

export function assertTargetFieldInSchema(capability: ToolListCapability, schema: JsonSchema): void {
  if (schema.type !== 'object') {
    throw new GinkoError('INVALID_INPUT', `能力 ${capability.id} 的 inputSchema.type 必须是 object`)
  }
  const field = TARGET_ID_FIELD[capability.targetKind]
  if (field === null) return
  if (!Object.hasOwn(schema.properties, field) || !schema.required.includes(field)) {
    throw new GinkoError(
      'INVALID_INPUT',
      `能力 ${capability.id} 的 inputSchema 必须把 ${field} 列入 required（targetKind=${capability.targetKind}）`,
    )
  }
}

/**
 * 由能力注册表派生 `tools/list`：过滤 `human-only` 与纯视图动作，其余每个能力必须有
 * `inputSchema`，且 `targetKind !== 'none'` 时目标 ID 必须在 `required` 中。
 */
export function buildToolList(
  capabilities: ToolListCapability[],
  options: BuildToolListOptions = {},
): McpToolDefinition[] {
  const includeCompanionOnly = options.includeCompanionOnly ?? true
  return capabilities
    .filter(
      (capability) =>
        !capability.humanOnly && !capability.viewAction && (includeCompanionOnly || capability.companionOnly !== true),
    )
    .map((capability) => {
      const inputSchema =
        capability.inputSchema ?? ALL_CAPABILITY_SCHEMAS[capability.id] ?? TOOL_INPUT_SCHEMAS[capability.id]
      if (inputSchema === undefined) {
        throw new GinkoError('INVALID_INPUT', `缺少工具 schema：${capability.id}`)
      }
      assertTargetFieldInSchema(capability, inputSchema)
      return {
        name: capability.id,
        description: capability.description,
        inputSchema: capability.tier === 'read' ? inputSchema : withConfirmationId(inputSchema),
        ...(capability.taskSupport !== undefined ? { taskSupport: capability.taskSupport } : {}),
      }
    })
}
