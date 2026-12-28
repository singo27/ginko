import { describe, expect, it } from 'vitest'
import {
  BUILTIN_GINKO_SKILLS,
  buildGinkoRouterSkillMarkdown,
  GINKO_ROUTER_SKILL_MARKER,
  parseSkillMarkdown,
  ROUTER_SKILL_AGENT_IDS,
  toSkillSummary,
} from '../src/skills'

describe('protocolized skills contract (0032 / 0067)', () => {
  it('parses valid frontmatter (block and inline lists) and validates expected namespace', () => {
    const raw = [
      '---',
      'id: sample/quick-check',
      'name: "Quick Check"',
      'whenToUse: When user asks for a quick diagnostic check',
      'avoidWhen: General web browsing',
      'tools:',
      '  - ginko_overview',
      '  - sample_ping',
      'samplePrompts: ["Run sample check", "Verify sample ping"]',
      '---',
      '',
      '# Quick Check',
      '1. Call `ginko_overview`.',
    ].join('\n')

    const parsed = parseSkillMarkdown(raw, 'sample')
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.frontmatter).toEqual({
      id: 'sample/quick-check',
      name: 'Quick Check',
      whenToUse: 'When user asks for a quick diagnostic check',
      avoidWhen: 'General web browsing',
      tools: ['ginko_overview', 'sample_ping'],
      samplePrompts: ['Run sample check', 'Verify sample ping'],
    })
    expect(parsed.body).toContain('# Quick Check')
  })

  it('unescapes double-quoted frontmatter scalars in a single pass (\\", \\\\, \\\\n, \\n)', () => {
    const raw = [
      '---',
      'id: sample/escape-check',
      'name: "Quote \\"A\\" & Slash \\\\"',
      'whenToUse: "Line1\\nLiteral \\\\n and \\"quoted\\" path C:\\\\new"',
      'tools: [sample_ping]',
      'samplePrompts: ["Check \\\\n and \\"quote\\"\\\\"]',
      '---',
      '',
      '# Escape Check',
    ].join('\n')

    const parsed = parseSkillMarkdown(raw, 'sample')
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.frontmatter.name).toBe('Quote "A" & Slash \\')
    expect(parsed.frontmatter.whenToUse).toBe('Line1\nLiteral \\n and "quoted" path C:\\new')
    expect(parsed.frontmatter.samplePrompts).toEqual(['Check \\n and "quote"\\'])
  })

  it('rejects namespace mismatch, missing required fields, and empty body', () => {
    const wrongNs = [
      '---',
      'id: other/hijack',
      'name: Hijack',
      'whenToUse: Never',
      'tools: [other.tool]',
      'samplePrompts: ["hello"]',
      '---',
      'body',
    ].join('\n')
    const wrongRes = parseSkillMarkdown(wrongNs, 'sample')
    expect(wrongRes.ok).toBe(false)

    const emptyBody = [
      '---',
      'id: sample/empty',
      'name: Empty',
      'whenToUse: Never',
      'tools: [sample.tool]',
      'samplePrompts: ["hello"]',
      '---',
      '   ',
    ].join('\n')
    expect(parseSkillMarkdown(emptyBody, 'sample').ok).toBe(false)

    expect(parseSkillMarkdown('no frontmatter here').ok).toBe(false)
  })

  it('ships 3 valid builtin ginko/* skills with clean L1 summaries', () => {
    expect(BUILTIN_GINKO_SKILLS.map((s) => s.id)).toEqual([
      'ginko/multi-account-browse',
      'ginko/collaborate-current-tab',
      'ginko/human-handoff',
    ])
    for (const doc of BUILTIN_GINKO_SKILLS) {
      expect(doc.source).toBe('builtin')
      expect(doc.body.trim().length).toBeGreaterThan(20)
      const summary = toSkillSummary(doc)
      expect('body' in summary).toBe(false)
      expect(summary.samplePrompts.length).toBeGreaterThan(0)
    }
  })

  it('builds thin managed router skill markdown with routing entrypoints and zero commercial terms', () => {
    const markdown = buildGinkoRouterSkillMarkdown()
    expect(markdown).toContain('name: ginko')
    expect(markdown).toContain('description:')
    expect(markdown).toContain(GINKO_ROUTER_SKILL_MARKER)
    expect(markdown).toContain('ginko_overview')
    expect(markdown).toContain('pkg_skill')
    expect(markdown).toContain('ginko://skills')
    expect(ROUTER_SKILL_AGENT_IDS).toEqual(['claude-code', 'codex', 'cursor', 'antigravity', 'agents-shared'])
    expect(markdown).not.toMatch(/data[._](query|import)/)
    expect(markdown.length).toBeLessThan(2_000)
  })
})
