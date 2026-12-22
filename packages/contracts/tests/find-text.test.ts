/** `page_findInPage` 隔离世界计数纯函数：大小写不敏感、非重叠。 */
import { describe, expect, it } from 'vitest'
import { countCaseInsensitiveMatches } from '../src/probe-protocol'

describe('countCaseInsensitiveMatches', () => {
  it('空查询或空文本返回 0', () => {
    expect(countCaseInsensitiveMatches('hello', '')).toBe(0)
    expect(countCaseInsensitiveMatches('hello', '   ')).toBe(0)
    expect(countCaseInsensitiveMatches('', 'foo')).toBe(0)
  })

  it('精确大小写不敏感且非重叠', () => {
    expect(countCaseInsensitiveMatches('Foo bar FOO', 'foo')).toBe(2)
    expect(countCaseInsensitiveMatches('aaaa', 'aa')).toBe(2)
    expect(countCaseInsensitiveMatches('bar bar bar', 'BAR')).toBe(3)
  })
})
