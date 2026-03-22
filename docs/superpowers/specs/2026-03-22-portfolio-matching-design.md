# Portfolio Matching & Application Generation

## Overview

Extend the `/company` command to read the user's portfolio materials from the Obsidian vault (`Project/Resume/`), cross-reference them with company research and user-provided application requirements, and generate tailored application deliverables (자기소개서 drafts, portfolio highlights, interview prep, gap analysis). All Korean output passes through humanizer-ko guidelines to eliminate AI writing patterns.

## Motivation

The current `/company` flow produces a company research report with a generic "자기소개서 키포인트" section. Users must manually connect their experience to the company's requirements. This feature automates that matching — pulling in the user's actual portfolio, matching it against the research, and producing ready-to-edit drafts per deliverable.

## User Flow

```
User: /company 한화시스템 ICT 신입

Phase 0 — Check Existing Research
├── GitHub API: check if 한화시스템_기업분석.md exists in Resource/inbox/
├── If exists → fetch content, check frontmatter date:
│   ├── If <30 days old → skip to Phase 2
│   │   Bot: "Found existing research for 한화시스템 (2026-03-10). What are the application requirements?"
│   └── If ≥30 days old → discard, proceed to Phase 1 (auto re-run, no prompt)
└── If not found → proceed to Phase 1

Phase 1 — Research (existing, unchanged)
├── Run agentic research (WebSearch + WebFetch)
├── Commit 한화시스템_기업분석.md to Resource/inbox/
└── Send report as attachment

Phase 2 — Requirements Gathering
├── Bot: "Research complete! What are the application requirements?"
├── User provides free text, e.g.:
│   "자기소개서 3문항:
│    1. 지원동기 (500자)
│    2. 본인의 강점 (500자)
│    3. 협업 경험 (500자)"
└── Store requirements, proceed to Phase 3

Phase 3 — Portfolio Matching & Generation
├── Fetch files from Project/Resume/ via GitHub API (recursive)
│   - Max 20 files, max 200KB total content
│   - If folder missing/empty → warn user, proceed with research-only context
├── Use research content (from Phase 0 or Phase 1)
├── Single Claude call (no web tools, --max-turns 10) with:
│   - All portfolio files as context
│   - Company research report
│   - User's requirements text
│   - Job title
│   - Humanizer-ko guidelines embedded in prompt
├── Claude produces per-deliverable files
├── Commit each file to Resource/inbox/ (continue on individual failures, report errors)
└── Send each as Telegram attachment with summary

Phase 4 — Redo Individual Files
├── Bot sends numbered list: "Generated files:\n1. 한화시스템_지원동기\n2. ..."
│   "Reply with a number to redo, or /cancel to finish."
├── User replies with number → regenerate that file with same context
├── Re-commit and re-send, show list again
└── Exit: user sends /cancel, /company, any URL, or any other command
```

## Architecture

### Portfolio Source: `Project/Resume/`

The user manually maintains this folder in the Obsidian vault. The bot reads but never writes to this path.

Suggested structure (not enforced — Claude parses any markdown):
```
Project/Resume/
  projects.md        — project descriptions, tech stack, outcomes
  experience.md      — work history, roles, achievements
  skills.md          — technical + soft skills inventory
  stories.md         — reusable narratives (teamwork, challenges, motivation)
  자기소개서/
    삼성전자_2025.md  — previously submitted cover letters
    카카오_2025.md
```

No strict schema. Each file is free-form markdown. The Claude call that does the matching is capable of parsing whatever structure the user uses. This keeps maintenance friction low.

### State Management

```typescript
// Existing
const awaitingJob = new Map<number, string>(); // userId → company name

// New
interface ApplicationState {
  company: string;
  job: string;
  researchContent: string;
  requirements?: string;
  portfolioFiles?: Array<{ path: string; content: string }>;
  generatedFiles?: Array<{ filename: string; content: string; type: string }>;
}
const awaitingRequirements = new Map<number, ApplicationState>();
const awaitingRedo = new Map<number, ApplicationState>();
```

**Text handler priority order:**
1. `awaitingRedo` — check if input is a number (redo) or clear state if not
2. `awaitingRequirements` — application requirements input
3. `awaitingJob` — job title for company research (existing)
4. URL auto-clip (existing)

**State cleanup rules:**
- `/company` command always clears all awaiting states for that user before starting
- `/cancel` command clears all awaiting states
- URL messages: if user sends a URL while in `awaitingRequirements`, treat as requirements text (user likely pasted a job posting URL — not auto-clip)
- Bot restart (pm2): in-memory state is lost. User's next message is treated normally. Acceptable tradeoff for v1 — no persistent state needed.

### Output Schema

```typescript
interface ApplicationOutput {
  files: Array<{
    filename: string;    // e.g., "한화시스템_지원동기"
    content: string;     // full markdown with frontmatter
    type: string;        // "자기소개서" | "포트폴리오" | "면접준비" | "갭분석"
  }>;
  summary: string;       // brief overview for the Telegram message
}
```

Frontmatter for generated files:
```yaml
---
date: YYYY-MM-DD
source: company-application
tags:
  - source/application
  - status/draft
  - company/<company_name>
---
```

All files committed to `Resource/inbox/` via existing `commitToGitHub`.

## Implementation Changes

### `src/git.ts` — New read functions

```typescript
// List files in a vault directory (recursive)
// Encodes each path segment individually (not the whole path) to preserve slashes
export async function listFolder(path: string): Promise<string[]>

// Fetch a single file's content from the vault
// Returns null if file does not exist (404)
export async function fetchFile(path: string): Promise<string | null>
```

Uses GitHub Contents API GET. Same auth pattern as existing `commitToGitHub`.

**Important:** Path encoding must encode each segment individually (`path.split('/').map(encodeURIComponent).join('/')`) rather than `encodeURIComponent(fullPath)`, because the GitHub Contents API expects slashes in the URL path. The existing `commitToGitHub` hardcodes `Resource/inbox/` so this hasn't been an issue, but `Project/Resume/자기소개서/` has Korean subdirectory names that need proper segment encoding.

### `src/researcher.ts` — New function

```typescript
export async function generateApplication(
  company: string,
  job: string,
  requirements: string,
  researchContent: string,
  portfolioFiles: Array<{ path: string; content: string }>,
  onProgress?: ProgressCallback,
): Promise<ApplicationOutput>
```

- Single Claude CLI call via `Bun.spawn`
- No `--allowedTools` (generation phase synthesizes provided context, does not need web search)
- `--max-turns 10` (generation, not multi-step research)
- **Note:** The existing `callClaude` in `researcher.ts` hardcodes `--max-turns 50`. Either add a `maxTurns` parameter to `callClaude`, or create a separate invocation function for generation. The existing research flow must keep `--max-turns 50`.
- Prompt includes:
  - Portfolio files concatenated with filenames as headers
  - Company research report
  - Requirements text
  - Humanizer-ko guidelines (24 patterns to avoid, voice/personality guidance)
  - Instructions to produce per-deliverable files
  - JSON schema for `ApplicationOutput`

### `src/index.ts` — Flow changes

1. **Phase 0 check:** Before running research, call `fetchFile('Resource/inbox/${company}_기업분석.md')`. If found, check frontmatter `date:` — if <30 days old, use cached content. If ≥30 days old, discard and re-run research (no user prompt, avoids extra awaiting state).
2. **Phase 2 transition:** After Phase 1 (or Phase 0 cache hit), store `ApplicationState` in `awaitingRequirements` and prompt user.
3. **Phase 3 trigger:** When text handler detects `awaitingRequirements` entry, fetch `Project/Resume/` contents (with limits: max 20 files, 200KB total), call `generateApplication`, commit each file (continue on individual failures), send attachments.
4. **Phase 4 redo:** After Phase 3, store state in `awaitingRedo` and send numbered file list. If user replies with a number, regenerate that file only. Exit on `/cancel`, `/company`, or any other command.
5. **`/cancel` command:** Clears all awaiting states for the user.

Heartbeat pattern reused for Phase 3 progress updates (elapsed time only — no intermediate progress from single Claude call).

## Humanizer-ko Integration

The humanizer-ko guidelines are embedded directly in the `generateApplication` prompt. This is a single-pass approach — Claude generates already-humanized Korean text rather than requiring a separate post-processing step.

Source: `~/.claude/skills/humanizer/skills/humanizer-ko/SKILL.md` — the full 24-pattern guide is read at build time and included in the prompt as a reference section.

Key guidelines included in the prompt:
- Avoid 24 AI writing patterns (과도한 중요성 부여, 홍보성 언어, ~적 남발, ~고 있다 진행형 남발, AI 특유 어휘, 모호한 출처, 과도한 한자어, 채움 표현, etc.)
- Write with personality: use opinions, vary rhythm, use first person, be specific about emotions
- Self-review step: after drafting, check "does this sound AI-written?" and fix remaining patterns
- Match the user's writing style from their previously submitted 자기소개서 files

## Token & Cost Tracking

Each Claude CLI call returns usage data in its JSON output. The bot extracts and reports this to the user after each phase.

### Data extraction

Claude CLI `--output-format json` includes a `usage` field in the response:
```typescript
interface ClaudeUsage {
  input_tokens: number;
  output_tokens: number;
  // cost can be calculated from token counts + model pricing
}
```

Parse this from the `callClaude` response alongside the structured output.

### Cost calculation

Use current Claude API pricing (stored as constants, easy to update):
- Input: $X per 1M tokens
- Output: $Y per 1M tokens
- Calculate per-phase cost in USD

### User-facing reporting

After each phase, append token/cost info to the Telegram message:

**Phase 1 (Research):**
```
"한화시스템 research complete!
Resource/inbox/한화시스템_기업분석.md
📊 Tokens: 45,230 in / 8,120 out | Cost: ~$0.52"
```

**Phase 3 (Generation):**
```
"Generated 3 files for 한화시스템:
1. 한화시스템_지원동기.md
2. 한화시스템_강점.md
3. 한화시스템_협업경험.md
📊 Tokens: 32,100 in / 12,450 out | Cost: ~$0.38
📊 Total session: 77,330 in / 20,570 out | Cost: ~$0.90"
```

**Phase 4 (Redo):** Show per-redo cost + cumulative session total.

### Session accumulator

`ApplicationState` gains a `usage` field that accumulates across phases:
```typescript
interface ApplicationState {
  // ... existing fields ...
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalCost: number;  // USD
  };
}
```

## Edge Cases

| Scenario | Behavior |
|----------|----------|
| `Project/Resume/` folder missing or empty | Warn user: "No portfolio files found in Project/Resume/. Generating with research only." Proceed with degraded output. |
| Portfolio exceeds limits (>20 files or >200KB) | Fetch first 20 files by name order, warn user which files were skipped |
| Individual file commit fails in Phase 3 | Log error, continue committing remaining files, report failed files to user |
| Research file exists but ≥30 days old | Auto re-run research (no user prompt). Avoids extra awaiting state. |
| User sends URL while in `awaitingRequirements` | Treat as requirements text (might be a job posting URL) |
| Bot restart during active flow | In-memory state lost. User's next message treated normally. Acceptable for v1. |
| Multiple `한화시스템_기업분석` files (collision suffix) | Phase 0 checks canonical name only. If not found, runs fresh research. |

## Multi-User Setup

Each person runs their own bot instance with their own env vars. No code changes needed — just documentation.

Add to README:
- Clone repo
- Set env vars: `TELEGRAM_BOT_TOKEN`, `ALLOWED_USER_ID`, `CLAUDE_CODE_OAUTH_TOKEN`, `GITHUB_TOKEN`, `GITHUB_REPO`
- Maintain `Project/Resume/` in your vault
- Deploy with pm2

## Scope

| Feature | In v1 |
|---------|-------|
| Phase 0: Skip existing research | Yes |
| Phase 1: Research (existing) | Yes (unchanged) |
| Phase 2: Requirements gathering | Yes |
| Phase 3: Portfolio matching & generation with humanizer-ko | Yes |
| Phase 4: Redo individual files | Yes |
| Token & cost tracking per phase + session total | Yes |
| `/cancel` command | Yes |
| Multi-user setup docs | Yes |

## Files Changed

| File | Change |
|------|--------|
| `src/git.ts` | Add `listFolder()`, `fetchFile()` |
| `src/researcher.ts` | Add `maxTurns` param to `callClaude`, add `generateApplication()` with humanizer-ko prompt, extract token/cost from Claude CLI output |
| `src/index.ts` | Phase 0 check, `awaitingRequirements` state, Phase 2-4 flow, `/cancel` command handler, text handler priority, token/cost reporting |
| `README.md` | Multi-user setup section |

## Testing

- Manual test: run `/company` with a company that has no existing research → full Phase 0-4 flow
- Manual test: run `/company` with same company again → Phase 0 cache hit, skip to Phase 2
- Manual test: redo a specific file in Phase 4
- Verify `Project/Resume/` files are read correctly
- Verify generated files have humanized Korean (no AI patterns)
- Verify all files committed to `Resource/inbox/` with correct frontmatter
