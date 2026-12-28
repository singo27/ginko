/**
 * 页面探针增量快照（`sinceSnapshotId` 有界环存 diff / 淘汰与导航降级 / 敏感脱敏不变量）
 * 与子树限定采集（`rootRef` / `maxDepth` / `truncatedChildren`）全覆盖单测。
 */
import { describe, expect, it } from 'vitest'
import { SNAPSHOT_RING_CACHE_SIZE, estimateSnapshotNodeChars } from '@ginko/desktop-contracts'
import { ProbeRequestError, createProbeEngine } from '../../src/probe/probe-engine'
import { createFakeDom, type FakeDocument, type FakeWindow } from './dom-harness'

function buildEngine(doc: FakeDocument, win: FakeWindow, docGen = 'gscope01') {
  return createProbeEngine({
    document: doc as unknown as Document,
    window: win as unknown as Window,
    location: win.location,
    docGen,
  })
}

describe('1. Incremental Snapshot Diff (sinceSnapshotId) & Bounded Ring Cache', () => {
  it('命中同文档环存时返回紧凑 diff（added / removed / changed / unchangedCount）并省略未变更节点体，节省 >75% 序列化体积', () => {
    const { document, window } = createFakeDom()
    const buttons = []
    for (let i = 1; i <= 50; i += 1) {
      const btn = document.el('button', { text: `工作台操作按钮编号_${i}_标准文案` })
      document.body.appendChild(btn)
      buttons.push(btn)
    }
    const remarkInput = document.el('input', {
      attrs: { type: 'text', placeholder: '订单备注' },
      value: '初始备注',
    })
    document.body.appendChild(remarkInput)

    const engine = buildEngine(document, window, 'gdiff001')
    const s1 = engine.collectSnapshot()
    expect(s1.snapshotId).toBe('gdiff001:s1')
    expect(s1.nodes).toHaveLength(51)
    expect(s1.diff).toBeUndefined()
    expect(s1.diffFallbackReason).toBeUndefined()

    const removedRef = s1.nodes[1]!.ref
    const changedBtnRef = s1.nodes[0]!.ref
    const remarkRef = s1.nodes.find((n) => n.tag === 'input')!.ref

    // 模拟 page.act 后局部 DOM 变更：修改文本、修改输入值与 disabled、移除 1 个按钮、新增 1 个确认按钮
    buttons[0]!.textContent = '已执行操作_1'
    buttons[1]!.remove()
    remarkInput.value = '加急处理'
    remarkInput.disabled = true
    const addedBtn = document.el('button', { text: '弹窗确认提交' })
    document.body.appendChild(addedBtn)

    const s2 = engine.collectSnapshot({ sinceSnapshotId: s1.snapshotId })
    expect(s2.snapshotId).toBe('gdiff001:s2')
    expect(s2.nodes).toEqual([])
    expect(s2.diffFallbackReason).toBeUndefined()
    expect(s2.diff).toBeDefined()
    expect(Object.keys(s2.diff!).sort()).toEqual(['added', 'baseSnapshotId', 'changed', 'removed', 'unchangedCount'])
    expect(s2.diff!.baseSnapshotId).toBe('gdiff001:s1')
    expect(s2.diff!.unchangedCount).toBe(48)
    expect(s2.diff!.removed).toEqual([removedRef])
    expect(s2.diff!.added.map((n) => n.name)).toEqual(['弹窗确认提交'])
    expect(s2.diff!.changed).toEqual([
      expect.objectContaining({ ref: changedBtnRef, name: '已执行操作_1' }),
      expect.objectContaining({ ref: remarkRef, value: '加急处理', disabled: true }),
    ])

    // 验证连续循环中序列化体积节省 >= 75%
    const fullBytes = JSON.stringify(s1).length
    const diffBytes = JSON.stringify(s2).length
    expect(diffBytes).toBeLessThan(fullBytes * 0.25)

    // 链式增量：以增量快照返回的 s2.snapshotId 作为下一次 sinceSnapshotId 基准仍可精确对比
    addedBtn.remove()
    const s3 = engine.collectSnapshot({ sinceSnapshotId: s2.snapshotId })
    expect(s3.snapshotId).toBe('gdiff001:s3')
    expect(s3.nodes).toEqual([])
    expect(s3.diff).toEqual({
      baseSnapshotId: 'gdiff001:s2',
      added: [],
      removed: [s2.diff!.added[0]!.ref],
      changed: [],
      unchangedCount: 50,
    })
  })

  it('MutationObserver 激活且 DOM 零变更时，sinceSnapshotId 仍零重扫命中并返回空变更 diff', () => {
    const { document, window } = createFakeDom()
    class IdleMutationObserver {
      observe(): void {}
      disconnect(): void {}
      takeRecords(): unknown[] {
        return []
      }
    }
    ;(window as unknown as { MutationObserver: unknown }).MutationObserver = IdleMutationObserver

    document.body.appendChild(document.el('button', { text: '刷新' }))
    document.body.appendChild(document.el('button', { text: '导出' }))

    const engine = buildEngine(document, window, 'gobs0001')
    const s1 = engine.collectSnapshot()
    const callsAfterFirst = window.computedStyleCalls.length

    const s2 = engine.collectSnapshot({ sinceSnapshotId: s1.snapshotId })
    expect(window.computedStyleCalls.length).toBe(callsAfterFirst)
    expect(s2.nodes).toEqual([])
    expect(s2.diff).toEqual({
      baseSnapshotId: s1.snapshotId!,
      added: [],
      removed: [],
      changed: [],
      unchangedCount: 2,
    })
  })

  it('S1 / I20 安全不变量：密码、OTP 与支付卡控件在增量 diff（changed / added）中严守 [REDACTED] 零明文泄漏', () => {
    const { document, window } = createFakeDom()
    const pwd = document.el('input', {
      attrs: { type: 'password', placeholder: '登录密码' },
      value: 'CANARY_PWD_OLD_111',
    })
    const otp = document.el('input', {
      attrs: { type: 'text', autocomplete: 'one-time-code', placeholder: '动态验证码' },
      value: 'CANARY_OTP_OLD_222',
    })
    const dynamicSecret = document.el('input', {
      attrs: { type: 'text', placeholder: '备用口令栏' },
      value: 'plain_initial',
    })
    document.body.appendChild(pwd)
    document.body.appendChild(otp)
    document.body.appendChild(dynamicSecret)

    const engine = buildEngine(document, window, 'gsec0001')
    const s1 = engine.collectSnapshot()

    // 修改敏感控件值与属性，并将普通输入框切换为 password，同时新增银行卡输入框
    pwd.value = 'CANARY_PWD_NEW_333'
    pwd.setAttribute('aria-label', '更新后的登录密码')
    otp.value = 'CANARY_OTP_NEW_444'
    otp.disabled = true
    dynamicSecret.setAttribute('type', 'password')
    dynamicSecret.value = 'CANARY_UPGRADED_PWD_555'
    const addedCard = document.el('input', {
      attrs: { name: 'bank_card_no', placeholder: '银行卡号' },
      value: 'CANARY_CARD_622202',
    })
    document.body.appendChild(addedCard)

    const s2 = engine.collectSnapshot({ sinceSnapshotId: s1.snapshotId })
    const serialized = JSON.stringify({ s1, s2 })

    for (const canary of [
      'CANARY_PWD_OLD_111',
      'CANARY_PWD_NEW_333',
      'CANARY_OTP_OLD_222',
      'CANARY_OTP_NEW_444',
      'CANARY_UPGRADED_PWD_555',
      'CANARY_CARD_622202',
    ]) {
      expect(serialized).not.toContain(canary)
    }

    expect(s2.diff?.added).toHaveLength(1)
    expect(s2.diff?.added[0]).toMatchObject({
      sensitivity: 'payment',
      value: '[REDACTED]',
    })
    expect(s2.diff?.changed).toHaveLength(3)
    for (const item of s2.diff!.changed) {
      expect(item.value).toBe('[REDACTED]')
      expect(item.sensitivity).not.toBe('none')
    }
  })

  it('环形缓存容量有界（最近 4 份）：超界淘汰回退 base_not_found，跨文档代次回退 navigated', () => {
    expect(SNAPSHOT_RING_CACHE_SIZE).toBe(4)
    const { document, window } = createFakeDom()
    const btn = document.el('button', { text: '计数 0' })
    document.body.appendChild(btn)

    const engine = buildEngine(document, window, 'gring001')
    const s1 = engine.collectSnapshot()
    btn.textContent = '计数 1'
    const s2 = engine.collectSnapshot()
    btn.textContent = '计数 2'
    const s3 = engine.collectSnapshot()
    btn.textContent = '计数 3'
    const s4 = engine.collectSnapshot()
    expect([s1.snapshotId, s2.snapshotId, s3.snapshotId, s4.snapshotId]).toEqual([
      'gring001:s1',
      'gring001:s2',
      'gring001:s3',
      'gring001:s4',
    ])

    // 再拍第 5 份全量快照后，s1 从容量为 4 的环形缓存淘汰（保留 s2..s5）
    btn.textContent = '计数 4'
    const s5 = engine.collectSnapshot()
    expect(s5.snapshotId).toBe('gring001:s5')

    // 请求已淘汰的 s1：优雅回退全量快照并标记 base_not_found
    btn.textContent = '计数 5'
    const evictedFallback = engine.collectSnapshot({ sinceSnapshotId: s1.snapshotId })
    expect(evictedFallback.diff).toBeUndefined()
    expect(evictedFallback.diffFallbackReason).toBe('base_not_found')
    expect(evictedFallback.nodes).toHaveLength(1)
    expect(evictedFallback.nodes[0]?.name).toBe('计数 5')

    // s3 仍在最近 4 份环存（[s3, s4, s5, s6]）内，依然命中 diff
    const hitS3 = engine.collectSnapshot({ sinceSnapshotId: s3.snapshotId })
    expect(hitS3.diffFallbackReason).toBeUndefined()
    expect(hitS3.nodes).toEqual([])
    expect(hitS3.diff?.baseSnapshotId).toBe(s3.snapshotId)

    // 未知非法 snapshotId 同样优雅回退 base_not_found
    const unknownFallback = engine.collectSnapshot({ sinceSnapshotId: 'unknown_id_999' })
    expect(unknownFallback.diff).toBeUndefined()
    expect(unknownFallback.diffFallbackReason).toBe('base_not_found')
    expect(unknownFallback.nodes).toHaveLength(1)

    // 跨文档导航产生新 ProbeEngine（新 docGen）：携带旧文档 snapshotId 优雅回退 navigated
    const nextPageEngine = buildEngine(document, window, 'gring002')
    const navFallback = nextPageEngine.collectSnapshot({ sinceSnapshotId: s5.snapshotId })
    expect(navFallback.diff).toBeUndefined()
    expect(navFallback.diffFallbackReason).toBe('navigated')
    expect(navFallback.nodes).toHaveLength(1)
    expect(navFallback.docGen).toBe('gring002')
  })
})

describe('2. Subtree Scoping (rootRef & maxDepth)', () => {
  it('rootRef 仅采集目标元素子树（含开放 Shadow DOM），排除子树外兄弟容器，且保护全局同名歧义标记', () => {
    const { document, window } = createFakeDom()

    const sidebar = document.el('nav', { attrs: { 'aria-label': '左侧导航' } })
    sidebar.appendChild(document.el('a', { href: 'https://example.test/home', text: '首页' }))
    sidebar.appendChild(document.el('button', { text: '删除' }))

    const workspace = document.el('section', { attrs: { 'aria-label': '订单详情区' } })
    workspace.appendChild(document.el('h2', { text: '基本信息' }))
    workspace.appendChild(document.el('button', { text: '保存修改' }))
    const workspaceDelBtn = document.el('button', { text: '删除' })
    workspace.appendChild(workspaceDelBtn)

    const shadowHost = document.el('x-widget')
    const shadow = shadowHost.attachShadow({ mode: 'open' })
    shadow.appendChild(document.el('button', { text: 'Shadow 内置动作' }))
    workspace.appendChild(shadowHost)

    document.body.appendChild(sidebar)
    document.body.appendChild(workspace)

    const engine = buildEngine(document, window, 'groot001')
    const full = engine.collectSnapshot({ mode: 'full' })
    const workspaceNode = full.nodes.find((n) => n.tag === 'section' && n.role === 'region')
    expect(workspaceNode).toBeDefined()

    // 限定在 workspace 子树采集：不包含 sidebar 的链接与按钮，保留开放 Shadow DOM 内按钮
    const scoped = engine.collectSnapshot({ rootRef: workspaceNode!.ref, mode: 'interactive' })
    expect(scoped.nodes.map((n) => n.name)).toEqual(['保存修改', '删除', 'Shadow 内置动作', '基本信息'])

    // 安全守卫：全页存在两个同名“删除”按钮，scoped 快照局部只见 1 个“删除”时不得清除其 ambiguous 标记
    const workspaceDelRef = scoped.nodes.find((n) => n.name === '删除')!.ref
    workspaceDelBtn.remove()
    expect(engine.resolve(workspaceDelRef, { allowHeal: true })).toEqual({ found: false })
  })

  it('rootRef 非法、不存在、跨代次或目标节点已脱离 DOM 时返回结构化 NOT_FOUND / STALE_REF', () => {
    const { document, window } = createFakeDom()
    const section = document.el('section', { attrs: { 'aria-label': '动态面板' } })
    section.appendChild(document.el('button', { text: '确认' }))
    document.body.appendChild(section)

    const engine = buildEngine(document, window, 'gerr0001')
    const full = engine.collectSnapshot({ mode: 'full' })
    const sectionRef = full.nodes.find((n) => n.tag === 'section')!.ref

    // 1) 未知或空 rootRef -> NOT_FOUND
    expect(() => engine.collectSnapshot({ rootRef: 'gerr0001:e999' })).toThrowError(ProbeRequestError)
    expect(() => engine.collectSnapshot({ rootRef: 'gerr0001:e999' })).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    )
    expect(engine.handleRequest({ requestId: 'r_missing', kind: 'snapshot', options: { rootRef: '' } })).toMatchObject({
      requestId: 'r_missing',
      ok: false,
      errorCode: 'NOT_FOUND',
    })

    // 2) 旧文档代次 rootRef -> STALE_REF
    expect(() => engine.collectSnapshot({ rootRef: 'gold9999:e1' })).toThrow(
      expect.objectContaining({ code: 'STALE_REF' }),
    )
    expect(
      engine.handleRequest({ requestId: 'r_old_doc', kind: 'snapshot', options: { rootRef: 'gold9999:e1' } }),
    ).toMatchObject({
      requestId: 'r_old_doc',
      ok: false,
      errorCode: 'STALE_REF',
    })

    // 3) 元素脱离 DOM 后再作为 rootRef -> STALE_REF
    section.remove()
    expect(() => engine.collectSnapshot({ rootRef: sectionRef })).toThrow(
      expect.objectContaining({ code: 'STALE_REF' }),
    )
    expect(
      engine.handleRequest({ requestId: 'r_detached', kind: 'snapshot', options: { rootRef: sectionRef } }),
    ).toMatchObject({
      requestId: 'r_detached',
      ok: false,
      errorCode: 'STALE_REF',
    })
  })

  it('maxDepth 正整数限制子树遍历深度、精确标注节点与快照级 truncatedChildren，且拒绝非正整数', () => {
    const { document, window } = createFakeDom()

    const panel = document.el('section', { attrs: { 'aria-label': '多层设置' } })
    const topBtn = document.el('button', { text: '顶层保存' })
    const subList = document.el('ul', { attrs: { 'aria-label': '高级列表' } })
    const item1 = document.el('li', { text: '条目一' })
    item1.appendChild(document.el('button', { text: '编辑条目一' }))
    const item2 = document.el('li', { text: '条目二' })
    item2.appendChild(document.el('button', { text: '编辑条目二' }))
    item2.appendChild(document.el('button', { text: '复制条目二' }))
    subList.appendChild(item1)
    subList.appendChild(item2)
    panel.appendChild(topBtn)
    panel.appendChild(subList)
    document.body.appendChild(panel)

    const engine = buildEngine(document, window, 'gdepth01')
    const full = engine.collectSnapshot({ mode: 'full' })
    const panelRef = full.nodes.find((n) => n.tag === 'section')!.ref

    // 相对 panel (depth=0) 限定 maxDepth=1：只展开 topBtn 与 subList (depth=1)，subList 的 2 个 <li> 子元素被截断
    const depth1 = engine.collectSnapshot({ rootRef: panelRef, maxDepth: 1, mode: 'full' })
    expect(depth1.truncated).toBe(true)
    expect(depth1.truncatedChildren).toBe(2)
    expect(depth1.nodes.map((n) => n.name)).toEqual(['顶层保存', '多层设置', '高级列表'])
    const listNode = depth1.nodes.find((n) => n.tag === 'ul')!
    expect(listNode.truncatedChildren).toBe(2)
    expect(estimateSnapshotNodeChars(listNode)).toBe(JSON.stringify(listNode).length)

    // maxDepth=2：展开到 item1 / item2 (depth=2)，各自内部按钮 (1 + 2 = 3) 被截断
    const depth2 = engine.collectSnapshot({ rootRef: panelRef, maxDepth: 2, mode: 'full' })
    expect(depth2.truncated).toBe(true)
    expect(depth2.truncatedChildren).toBe(3)
    expect(depth2.nodes.some((n) => n.name === '编辑条目一')).toBe(false)
    const item2Node = depth2.nodes.find((n) => n.tag === 'li' && n.name.startsWith('条目二'))!
    expect(item2Node).toBeDefined()
    expect(item2Node.truncatedChildren).toBe(2)
    expect(estimateSnapshotNodeChars(item2Node)).toBe(JSON.stringify(item2Node).length)

    // maxDepth=3：全部叶子按钮均在深度内，truncated=false 且无 truncatedChildren
    const depth3 = engine.collectSnapshot({ rootRef: panelRef, maxDepth: 3, mode: 'full' })
    expect(depth3.truncated).toBe(false)
    expect(depth3.truncatedChildren).toBeUndefined()
    expect(depth3.nodes.map((n) => n.name)).toContain('编辑条目一')
    expect(depth3.nodes.map((n) => n.name)).toContain('复制条目二')

    // 非正整数 maxDepth 一律拒绝（INVALID_INPUT）
    for (const badDepth of [0, -1, 1.5, Number.NaN]) {
      expect(() => engine.collectSnapshot({ maxDepth: badDepth })).toThrow(
        expect.objectContaining({ code: 'INVALID_INPUT' }),
      )
    }
  })

  it('rootRef + sinceSnapshotId 组合增量 diff，且祖先变为 inert / display:none 时严格遵守可见性剪枝', () => {
    const { document, window } = createFakeDom()
    const outerWrap = document.el('div')
    const dialog = document.el('div', { attrs: { role: 'dialog', 'aria-label': '编辑弹窗' } })
    const nameInput = document.el('input', { attrs: { type: 'text', placeholder: '名称' }, value: '初稿' })
    const submitBtn = document.el('button', { text: '保存' })
    dialog.appendChild(nameInput)
    dialog.appendChild(submitBtn)
    outerWrap.appendChild(dialog)
    document.body.appendChild(outerWrap)

    const engine = buildEngine(document, window, 'gcombo01')
    const full = engine.collectSnapshot({ mode: 'full' })
    const dialogRef = full.nodes.find((n) => n.role === 'dialog')!.ref

    const sub1 = engine.collectSnapshot({ rootRef: dialogRef })
    expect(sub1.nodes.map((n) => n.name)).toEqual(['名称', '保存'])

    nameInput.value = '终稿'
    const sub2 = engine.collectSnapshot({ rootRef: dialogRef, sinceSnapshotId: sub1.snapshotId })
    expect(sub2.nodes).toEqual([])
    expect(sub2.diff).toMatchObject({
      baseSnapshotId: sub1.snapshotId,
      added: [],
      removed: [],
      unchangedCount: 1,
    })
    expect(sub2.diff?.changed).toEqual([expect.objectContaining({ name: '名称', value: '终稿' })])

    // 祖先变为 display:none 时子树可见节点剪枝为空；祖先变为 inert 时同样为空
    outerWrap.style.display = 'none'
    expect(engine.collectSnapshot({ rootRef: dialogRef }).nodes).toEqual([])
    outerWrap.style.display = 'block'
    outerWrap.inert = true
    expect(engine.collectSnapshot({ rootRef: dialogRef }).nodes).toEqual([])
  })
})
