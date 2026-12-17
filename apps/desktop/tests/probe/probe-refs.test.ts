/** 探针稳定引用注册表与紧凑 `docGen` 编解码单测（docs/design/02-control/mcp-protocol.md）。 */
import { describe, expect, it } from 'vitest'
import { ProbeRefStore, generateDocGen, parseRef } from '../../src/probe/probe-refs'
import { createFakeDom } from './dom-harness'

describe('generateDocGen & parseRef', () => {
  it('生成紧凑格式 g<ts36><rand4> 且补齐 4 位随机后缀', () => {
    const minRand = generateDocGen(1_700_000_000_000, () => 0)
    expect(minRand).toMatch(/^g[a-z0-9]+0000$/)
    expect(minRand).not.toContain(':')

    const midRand = generateDocGen(1_700_000_000_000, () => 0.5)
    expect(midRand).toMatch(/^g[a-z0-9]+$/)
    expect(midRand).not.toBe(minRand)
    expect(midRand.length).toBe(minRand.length)
  })

  it('正确解析带代次前缀与裸本地引用，并拒收非法或失配代次', () => {
    const docGen = 'gm1a2b3c4'

    expect(parseRef(`${docGen}:e12`, docGen)).toEqual({
      valid: true,
      docGenMatched: true,
      docGen,
      localRef: 'e12',
    })

    expect(parseRef('gother9999:e12', docGen)).toEqual({
      valid: true,
      docGenMatched: false,
      docGen: 'gother9999',
      localRef: 'e12',
    })

    // 无前缀旧 eN 保持同文档兼容
    expect(parseRef('e12', docGen)).toEqual({
      valid: true,
      docGenMatched: true,
      docGen: null,
      localRef: 'e12',
    })

    for (const invalid of ['', '   ', ':e1', `${docGen}:`, `${docGen}:e1:extra`]) {
      const parsed = parseRef(invalid, docGen)
      expect(parsed.valid).toBe(false)
      expect(parsed.docGenMatched).toBe(false)
    }
  })
})

describe('ProbeRefStore', () => {
  it('同文档复用 WeakMap 映射、递增序号不重置，且仅清理脱离 DOM 的条目', () => {
    const { document } = createFakeDom()
    const btnA = document.el('button', { text: 'A' })
    const btnB = document.el('button', { text: 'B' })
    document.body.appendChild(btnA)
    document.body.appendChild(btnB)

    const store = new ProbeRefStore('gdoc10001')

    const refA1 = store.commitRef(btnA as unknown as Element, { role: 'button', name: 'A', nth: 0 })
    const refB1 = store.commitRef(btnB as unknown as Element, { role: 'button', name: 'B', nth: 0 })
    expect(refA1).toEqual({ localRef: 'e1', qualifiedRef: 'gdoc10001:e1' })
    expect(refB1).toEqual({ localRef: 'e2', qualifiedRef: 'gdoc10001:e2' })

    // 预览未提交节点不会污染 refMap 或递增序号
    const btnC = document.el('button', { text: 'C' })
    document.body.appendChild(btnC)
    const peeked = store.peekCandidateRef(btnC as unknown as Element)
    expect(peeked).toEqual({ localRef: 'e3', qualifiedRef: 'gdoc10001:e3', isNew: true })
    expect(store.hasLocalRef('e3')).toBe(false)
    expect(store.currentSeq()).toBe(2)

    // 移除 btnA 并 pruneDisconnected：仅删 e1，不清空 e2，保留 e1 元数据供第二波自愈
    btnA.remove()
    store.pruneDisconnected()
    expect(store.hasLocalRef('e1')).toBe(false)
    expect(store.hasLocalRef('e2')).toBe(true)
    expect(store.getMeta('e1')).toEqual({ role: 'button', name: 'A', nth: 0 })

    // 再次提交 btnB 复用 e2；新元素 btnC 分配单调递增的 e3（绝不复用 e1）
    expect(store.commitRef(btnB as unknown as Element, { role: 'button', name: 'B', nth: 0 })).toEqual({
      localRef: 'e2',
      qualifiedRef: 'gdoc10001:e2',
    })
    expect(store.commitRef(btnC as unknown as Element, { role: 'button', name: 'C', nth: 0 })).toEqual({
      localRef: 'e3',
      qualifiedRef: 'gdoc10001:e3',
    })

    // resolveRef：代次失配立判 docgen_mismatch；脱离 DOM 返 disconnected 并带 meta；同文档裸 e2 兼容
    expect(store.resolveRef('gother0000:e2')).toEqual({
      status: 'docgen_mismatch',
      docGen: 'gother0000',
      localRef: 'e2',
    })
    expect(store.resolveRef('gdoc10001:e1')).toEqual({
      status: 'disconnected',
      localRef: 'e1',
      meta: { role: 'button', name: 'A', nth: 0 },
    })
    const okBare = store.resolveRef('e2')
    expect(okBare.status).toBe('ok')
    if (okBare.status === 'ok') {
      expect(okBare.element).toBe(btnB)
    }
  })
})
