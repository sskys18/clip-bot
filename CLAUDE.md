# Obsidian Clip Bot

## Package Manager
- Always use `bun` instead of `npm`

## Project
- TypeScript project, runs via bun (no build step)
- ESM project (`"type": "module"` in package.json)
- Entry point: `src/index.ts`
- Uses GitHub Contents API to commit directly to `Resource/inbox/` — no local vault clone

## Conventions
- Use `execFileSync` over `execSync` to avoid shell injection
- Claude CLI invoked with `--json-schema` for structured output
- Notes must match existing vault frontmatter/format (see `clip-prompt.md`)
