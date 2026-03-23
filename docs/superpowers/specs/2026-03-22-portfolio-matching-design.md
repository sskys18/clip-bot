# Portfolio Matching & Application Generation

## Overview

Extend the `/company` command to read the user's portfolio materials from the Obsidian vault (`Project/Resume/`), cross-reference them with company research and user-provided application requirements, and generate tailored application deliverables (자기소개서 drafts, portfolio highlights, interview prep, gap analysis). All Korean output applies humanizer-ko guidelines to eliminate AI writing patterns.

## Motivation

The current `/company` flow produces a company research report with a generic "자기소개서 키포인트" section. Users must manually connect their experience to the company's requirements. This feature automates that matching — pulling in the user's actual portfolio, matching it against the research, and producing ready-to-edit drafts per deliverable.

## User Flow

```
User: /company 한화시스템 ICT 신입

Phase 0 — Check Existing Research
├── fetchFile('Resource/inbox/한화시스템_기업분석.md') via GitHub Contents API GET
├── If exists → check frontmatter date:
│   ├── If <30 days old → skip to Phase 2
│   │   Bot: "Found existing research for 한화시스템 (2026-03-10). What are the application requirements?"
│   └── If ≥30 days old → discard, proceed to Phase 1 (auto re-run, no prompt)
└── If 404 → proceed to Phase 1

Phase 1 — Research (existing, unchanged)
├── parseCompanyInput() → { company, job, has_job }
├── research(company, job) via callClaude with WebSearch+WebFetch, --max-turns 50
├── commitToGitHub(filename, content) → Resource/inbox/한화시스템_기업분석.md
└── Send report as .md document attachment

Phase 2 — Requirements Gathering
├── Bot: "What are the application requirements?"
├── User provides free text, e.g.:
│   "자기소개서 3문항:
│    1. 지원동기 (500자)
│    2. 본인의 강점 (500자)
│    3. 협업 경험 (500자)"
└── Store in awaitingRequirements map, proceed to Phase 3

Phase 3 — Portfolio Matching & Generation
├── listFolder('Project/Resume/') via GitHub Contents API GET (recursive)
│   - Max 20 files, max 200KB total content, per-file max 50KB
│   - If folder 404 or empty → warn user, proceed with research-only context
├── Use research content (from Phase 0 cache or Phase 1)
├── callClaude(prompt, APPLICATION_SCHEMA, undefined, 10) — no tools, max 10 turns
│   Context: portfolio files + research report + requirements + job + humanizer-ko rules
├── Claude returns ApplicationOutput { files[], summary }
├── For each file: commitToGitHub(filename, content) — continue on individual failures
├── Send each as .md document attachment
└── Report token/cost in summary message

Phase 4 — Redo Individual Files
├── Bot sends numbered list + "Reply with a number to redo, or /cancel to finish."
├── User replies with number → regenerate that single file via callClaude
├── Re-commit and re-send, show list again
├── Non-numeric text → reply "Redo cancelled." and clear awaitingRedo state
└── Exit: /cancel, /company, or any / command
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

Aligns with existing patterns in `src/index.ts`: `activeTasks: Set<string>`, `awaitingJob: Map<number, string>`.

```typescript
// Existing (unchanged)
const activeTasks = new Set<string>();
const awaitingJob = new Map<number, string>(); // userId → company name

// New
interface UsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  totalCost: number;  // USD
}

interface ApplicationState {
  company: string;
  job: string;
  researchContent: string;
  requirements?: string;
  portfolioFiles?: Array<{ path: string; content: string }>;
  generatedFiles?: Array<{ filename: string; content: string; type: string }>;
  usage: UsageAccumulator;
}
const awaitingRequirements = new Map<number, ApplicationState>();
const awaitingRedo = new Map<number, ApplicationState>();
```

**Text handler priority in `bot.on('text')` — extends existing handler:**
```typescript
bot.on('text', async (ctx) => {
  const text = ctx.message.text;
  if (text.startsWith('/')) return;
  const userId = ctx.from.id;

  // 1. Redo check (new)
  const redoState = awaitingRedo.get(userId);
  if (redoState) {
    const num = parseInt(text.trim());
    if (!isNaN(num) && redoState.generatedFiles && num >= 1 && num <= redoState.generatedFiles.length) {
      // regenerate file at index num-1
    } else {
      awaitingRedo.delete(userId);
      await ctx.reply('Redo cancelled.');
    }
    return;
  }

  // 2. Requirements input (new)
  const reqState = awaitingRequirements.get(userId);
  if (reqState) {
    // treat entire text (including URLs) as requirements
    reqState.requirements = text.trim();
    awaitingRequirements.delete(userId);
    await runGeneration(ctx, reqState);
    return;
  }

  // 3. Job title for company research (existing, unchanged)
  const company = awaitingJob.get(userId);
  if (company) {
    awaitingJob.delete(userId);
    // ... existing logic ...
  }

  // 4. Auto-clip if URL (existing, unchanged)
  if (/https?:\/\/[^\s]+/.test(text)) {
    await runClip(ctx, text);
  }
});
```

**State cleanup rules:**
- `/company` command handler: clears `awaitingRequirements`, `awaitingRedo`, `awaitingJob` for the user before starting
- `/cancel` command handler (new `bot.command('cancel', ...)`): clears all three maps for the user, replies "Cancelled."
- Bot restart (pm2): in-memory state lost. User's next message treated normally. Acceptable for v1.

### Output Schema

```typescript
// JSON schema passed to callClaude via --json-schema
const APPLICATION_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          filename: { type: 'string' },    // e.g., "한화시스템_지원동기"
          content: { type: 'string' },      // full markdown with frontmatter
          type: { type: 'string' },         // descriptive label, not used programmatically
        },
        required: ['filename', 'content', 'type'],
      },
    },
    summary: { type: 'string' },
  },
  required: ['files', 'summary'],
});
```

Frontmatter for generated files (instructed in prompt, not enforced in code):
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

All files committed to `Resource/inbox/` via existing `commitToGitHub()` — no path changes needed.

## Implementation Changes

### `src/git.ts` — New read functions

Currently `git.ts` only has `commitToGitHub()` which writes to `Resource/inbox/`. Add two read functions:

```typescript
// Existing: GITHUB_TOKEN, GITHUB_REPO from process.env (lines 1-2)

// NEW: encode path segments individually to preserve slashes
function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

// NEW: List files in a vault directory (recursive for nested folders)
// Returns array of file paths relative to repo root
// Returns empty array if directory does not exist (404)
export async function listFolder(path: string): Promise<string[]> { ... }

// NEW: Fetch a single file's decoded content from the vault
// Returns null if file does not exist (404)
export async function fetchFile(path: string): Promise<string | null> { ... }
```

**Why `encodePath` is needed:** The existing `commitToGitHub` uses `encodeURIComponent(filePath)` on line 18, which encodes slashes as `%2F`. This works today only because the path is constructed as a single string `Resource/inbox/${finalName}` and the GitHub API happens to accept it. The new functions need to handle paths like `Project/Resume/자기소개서/삼성전자_2025.md` where Korean segments must be encoded but slashes preserved.

**Note:** The existing `commitToGitHub` should also be updated to use `encodePath`, but this is not required for v1 since it only writes to `Resource/inbox/` with ASCII-safe constructed paths.

### `src/researcher.ts` — Modify `callClaude`, add `generateApplication`

**Modify `callClaude` signature** (currently lines 20-59):

```typescript
// BEFORE:
async function callClaude(
  prompt: string,
  schema: string,
  allowedTools?: string[],
): Promise<any>
// hardcodes: args.push('--max-turns', '50');

// AFTER:
interface ClaudeResult {
  data: any;           // the structured output (same as current return)
  usage: {
    input_tokens: number;
    output_tokens: number;
  } | null;
}

async function callClaude(
  prompt: string,
  schema: string,
  allowedTools?: string[],
  maxTurns: number = 50,
): Promise<ClaudeResult>
// uses: args.push('--max-turns', String(maxTurns));
// extracts usage from outer JSON alongside structured_output
```

**Return type change:** `callClaude` currently returns `any` (just the parsed structured output). Change to return `{ data, usage }`. This requires updating all 3 existing call sites:
- `parseCompanyInput()` — uses `callClaude(prompt, PARSE_SCHEMA)`, needs `.data`
- `research()` — uses `callClaude(prompt, REPORT_SCHEMA, ['WebSearch', 'WebFetch'])`, needs `.data`
- New `generateApplication()` — uses both `.data` and `.usage`

**Usage extraction:** The Claude CLI `--output-format json` returns an object. Check if it contains `usage`, `total_cost`, or similar fields. If the CLI doesn't expose usage directly, parse stderr for token counts (Claude CLI prints usage to stderr). If neither works, usage tracking degrades gracefully to `null`.

**New function:**

```typescript
export async function generateApplication(
  company: string,
  job: string,
  requirements: string,
  researchContent: string,
  portfolioFiles: Array<{ path: string; content: string }>,
  onProgress?: ProgressCallback,
): Promise<{ output: ApplicationOutput; usage: ClaudeResult['usage'] }>
```

- Calls `callClaude(prompt, APPLICATION_SCHEMA, undefined, 10)` — no tools, 10 turns max
- Prompt construction: Korean-language prompt including portfolio context, research, requirements, humanizer-ko rules
- Returns both the structured output and usage data

### `src/index.ts` — Flow changes

**New imports:**
```typescript
import { research, parseCompanyInput, generateApplication } from './researcher.ts';
import { commitToGitHub, fetchFile, listFolder } from './git.ts';
```

**New command — `/cancel`:**
```typescript
bot.command('cancel', async (ctx) => {
  const userId = ctx.from.id;
  awaitingRequirements.delete(userId);
  awaitingRedo.delete(userId);
  awaitingJob.delete(userId);
  await ctx.reply('Cancelled.');
});
```

**Modified `/company` command handler:**
1. Clear all awaiting states for the user first
2. After `parseCompanyInput`, run Phase 0 check before Phase 1
3. Phase 0: `fetchFile('Resource/inbox/${sanitizedCompany}_기업분석.md')`
   - Sanitize company name same way as existing code: `.replace(/[?/\\:*"<>|]/g, '').replace(/\s+/g, '_')`
   - If found, parse `date:` from frontmatter, compare with 30-day threshold
   - If fresh: skip to Phase 2 transition
   - If stale or not found: run existing `runResearch` then Phase 2 transition
4. Phase 2 transition: store `ApplicationState` in `awaitingRequirements`, reply with prompt

**New function — `runGeneration`:**
```typescript
async function runGeneration(ctx: any, state: ApplicationState) {
  const taskKey = `generate-${state.company.toLowerCase()}`;
  // ... activeTasks guard, heartbeat setup ...
  // 1. listFolder('Project/Resume/') with limits
  // 2. generateApplication(...)
  // 3. commitToGitHub per file (continue on failure)
  // 4. Send attachments + summary with token/cost
  // 5. Store in awaitingRedo
}
```

**Modified `runResearch` — return research content for Phase 2:**

Currently `runResearch` is fire-and-forget (handles its own Telegram responses). Modify to also store the research content in `ApplicationState` and transition to Phase 2:

```typescript
// After successful research commit:
awaitingRequirements.set(ctx.from.id, {
  company, job,
  researchContent: report.content,
  usage: { inputTokens: researchUsage?.input_tokens ?? 0, outputTokens: researchUsage?.output_tokens ?? 0, totalCost: 0 },
});
await ctx.reply('What are the application requirements?');
```

**Updated `/start` message:**
```typescript
bot.start((ctx) => ctx.reply(
  'Obsidian Clip Bot\n\nSend a URL to auto-clip.\n/company — Company research + application prep\n/cancel — Cancel current flow',
  Markup.keyboard([['/company', '/cancel']]).resize(),
));
```

## Humanizer-ko Integration

The humanizer-ko guidelines are embedded directly in the `generateApplication` prompt as a string constant in `src/researcher.ts`.

**Source:** `~/.claude/skills/humanizer/skills/humanizer-ko/SKILL.md` — copy the 24-pattern checklist and voice guidance into a `const HUMANIZER_KO_RULES` string in the source code. This avoids runtime file reads and works on the server without the skill installed.

Key rules included:
- 24 AI writing patterns to avoid (과도한 중요성 부여, 홍보성 언어, ~적 남발, ~고 있다 진행형 남발, AI 특유 어휘, 모호한 출처, 과도한 한자어, 채움 표현, etc.)
- Write with personality: opinions, rhythm variation, first person, specific emotions
- Self-review: after drafting, check "does this sound AI-written?" and fix
- Style matching: if previous 자기소개서 files exist in portfolio, match the user's writing style

## Token & Cost Tracking

### Data extraction

`callClaude` returns the full parsed JSON from Claude CLI. The outer object may contain usage fields. Inspect actual Claude CLI `--output-format json` output structure at implementation time:

```typescript
// Possible shapes to check:
outer.usage?.input_tokens
outer.usage?.output_tokens
outer.total_cost_usd
// Or parse from stderr if not in JSON
```

`callClaude` now returns `ClaudeResult { data, usage }`. If usage data is not available, `usage` is `null` — cost tracking degrades gracefully (shows "N/A" instead of numbers).

### Cost calculation

Store pricing as constants (easy to update when pricing changes):
```typescript
const PRICING = {
  inputPerMillion: 15,   // USD — verify actual Claude CLI pricing
  outputPerMillion: 75,  // USD — verify actual Claude CLI pricing
};
```

**Note:** Claude CLI may use Max plan (flat subscription) not per-token billing. If so, cost is informational only ("this would cost $X at API rates"). Clarify at implementation time.

### User-facing reporting

Append to Telegram messages after each phase:

**Phase 1 (Research):**
```
"한화시스템" research complete!
Resource/inbox/한화시스템_기업분석.md
Tokens: 45,230 in / 8,120 out | ~$0.52
```

**Phase 3 (Generation):**
```
Generated 3 files for 한화시스템:
1. 한화시스템_지원동기.md
2. 한화시스템_강점.md
3. 한화시스템_협업경험.md
Tokens: 32,100 in / 12,450 out | ~$0.38
Total: 77,330 in / 20,570 out | ~$0.90
```

**Phase 4 (Redo):** Show per-redo cost + cumulative total.

If usage is `null`, omit the token/cost line entirely.

### Session accumulator

`ApplicationState.usage` accumulates across phases. Each `callClaude` result's usage is added to the running total.

## Edge Cases

| Scenario | Behavior |
|----------|----------|
| `Project/Resume/` folder 404 or empty | Warn user: "No portfolio files found in Project/Resume/. Generating with research only." Proceed with degraded output. |
| Portfolio exceeds limits (>20 files or >200KB total) | Fetch first 20 files by name order, skip files >50KB each, warn user which files were skipped |
| Individual file commit fails in Phase 3 | `console.error`, continue committing remaining files, report failed files to user |
| Research file exists but ≥30 days old | Auto re-run research (no user prompt). Avoids extra awaiting state. |
| User sends URL while in `awaitingRequirements` | Treat as requirements text (user likely pasted a job posting URL) |
| User sends non-numeric text while in `awaitingRedo` | Reply "Redo cancelled.", clear `awaitingRedo`, do not fall through to URL auto-clip |
| Bot restart during active flow | In-memory state lost. User's next message treated normally. Acceptable for v1. |
| Multiple `한화시스템_기업분석` files (collision suffix `_2`) | Phase 0 checks canonical name only. If not found, runs fresh research. |
| Claude CLI does not expose usage in JSON output | `usage` is `null`, token/cost lines omitted from messages |
| `callClaude` return type change breaks existing callers | Update `parseCompanyInput` and `research` to use `.data` — required migration |

## Multi-User Setup

Each person runs their own bot instance with their own env vars. No code changes needed — just documentation.

Add to README:
- Clone repo
- Copy `.env.example` and fill in: `TELEGRAM_BOT_TOKEN`, `ALLOWED_USER_ID`, `CLAUDE_CODE_OAUTH_TOKEN`, `GITHUB_TOKEN`, `GITHUB_REPO`
- Create `Project/Resume/` in your Obsidian vault with portfolio materials
- `bun install && bun run start` (or deploy with pm2)

## Scope

| Feature | In v1 |
|---------|-------|
| Phase 0: Skip existing research (<30 days) | Yes |
| Phase 1: Research (existing, unchanged) | Yes |
| Phase 2: Requirements gathering | Yes |
| Phase 3: Portfolio matching & generation with humanizer-ko | Yes |
| Phase 4: Redo individual files | Yes |
| Token & cost tracking per phase + session total | Yes |
| `/cancel` command | Yes |
| Multi-user setup docs | Yes |

## Files Changed

| File | Change |
|------|--------|
| `src/git.ts` | Add `encodePath()`, `listFolder()`, `fetchFile()` |
| `src/researcher.ts` | Add `maxTurns` + usage return to `callClaude`, add `HUMANIZER_KO_RULES` constant, add `APPLICATION_SCHEMA`, add `generateApplication()`, update `parseCompanyInput` and `research` for new `callClaude` return type |
| `src/index.ts` | Add `awaitingRequirements`/`awaitingRedo` maps, `/cancel` command, Phase 0 cache check in `/company`, Phase 2 transition after research, `runGeneration()` helper, extend text handler with redo + requirements priority, update `/start` message, token/cost reporting |
| `README.md` | Multi-user setup section |

## Testing

- Manual test: `/company 한화시스템 ICT 신입` with no existing research → full Phase 0-4 flow
- Manual test: `/company 한화시스템 ICT 신입` again → Phase 0 cache hit, skip to Phase 2
- Manual test: redo a specific file in Phase 4 by sending a number
- Manual test: send non-numeric text in Phase 4 → "Redo cancelled."
- Manual test: `/cancel` during Phase 2 → clears state
- Manual test: `/company` during Phase 2 → clears old state, starts new flow
- Verify `Project/Resume/` files read correctly (including Korean subdirectory names)
- Verify empty/missing `Project/Resume/` → degraded mode with warning
- Verify generated files have humanized Korean (no AI patterns)
- Verify all files committed to `Resource/inbox/` with correct frontmatter
- Verify token/cost shows in messages (or gracefully omitted if unavailable)
- Verify existing clip flow (send URL → auto-clip) still works unchanged
- Verify existing `/company` research-only flow still works when no requirements provided (user sends `/cancel` at Phase 2)
