## Summary

<!-- Describe what this PR changes and why. Both English and 中文 are welcome. -->

Closes #

## Type of Change

- [ ] Bug fix
- [ ] New feature / MCP capability
- [ ] Refactor / performance improvement
- [ ] Documentation / repository polish
- [ ] CI / packaging / tooling

## Verification

<!-- List the commands you ran (e.g. pnpm run check, pnpm run check:all, pnpm run m1:check). -->

- [ ] `pnpm run check` passes locally
- [ ] `pnpm run check:all` passes locally *(required when touching desktop runtime, shell, or plugin host)*

## Architecture & Boundary Checklist

- [ ] Respects one-way dependency topology (`{contracts,cordis} → browser-core → control-plane → apps/desktop`)
- [ ] Keeps the open-source core clean (zero built-in LLM/model SDKs per I14, zero domain-specific business coupling)
- [ ] Updated `docs/design/` (and `capability-catalog.ts` / `tool-schemas.ts` / `mcp-protocol.md` §3.1 if capabilities changed)
- [ ] Did not inflate internal `scripts/doc-budgets.json` caps to bypass doc gates
