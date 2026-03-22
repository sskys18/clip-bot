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
├── If exists → fetch content, skip to Phase 2
│   Bot: "Found existing research for 한화시스템. What are the application requirements?"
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
├── Fetch all files from Project/Resume/ via GitHub API (recursive)
├── Use research content (from Phase 0 or Phase 1)
├── Single agentic Claude call with:
│   - All portfolio files as context
│   - Company research report
│   - User's requirements text
│   - Job title
│   - Humanizer-ko guidelines embedded in prompt
├── Claude produces per-deliverable files
├── Commit each file to Resource/inbox/
└── Send each as Telegram attachment with summary

Phase 4 — Redo Individual Files
├── Bot: "Any file you want me to redo?"
├── User can reply with filename or number (e.g., "지원동기 다시" or "1")
├── Bot regenerates just that one file with same context
├── Re-commit and re-send
└── Or user sends nothing / new command → flow ends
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

Text handler priority order:
1. `awaitingRedo` — redo a specific file
2. `awaitingRequirements` — application requirements input
3. `awaitingJob` — job title for company research (existing)
4. URL auto-clip (existing)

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
export async function listFolder(path: string): Promise<string[]>

// Fetch a single file's content from the vault
export async function fetchFile(path: string): Promise<string>
```

Uses GitHub Contents API GET. Same auth pattern as existing `commitToGitHub`.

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
- `--allowedTools WebSearch,WebFetch` (Claude may want to look up specific details)
- `--max-turns 50`
- Prompt includes:
  - Portfolio files concatenated with filenames as headers
  - Company research report
  - Requirements text
  - Humanizer-ko guidelines (24 patterns to avoid, voice/personality guidance)
  - Instructions to produce per-deliverable files
  - JSON schema for `ApplicationOutput`

### `src/index.ts` — Flow changes

1. **Phase 0 check:** Before running research, call `fetchFile(`Resource/inbox/${company}_기업분석.md`)`. If 200, use cached content.
2. **Phase 2 transition:** After Phase 1 (or Phase 0 cache hit), store `ApplicationState` in `awaitingRequirements` and prompt user.
3. **Phase 3 trigger:** When text handler detects `awaitingRequirements` entry, fetch `Project/Resume/` contents, call `generateApplication`, commit each file, send attachments.
4. **Phase 4 redo:** After Phase 3, store state in `awaitingRedo`. If user replies with file reference, regenerate that file only. Otherwise, next command or URL clears the state.

Heartbeat pattern reused for Phase 3 progress updates.

## Humanizer-ko Integration

The humanizer-ko guidelines are embedded directly in the `generateApplication` prompt. This is a single-pass approach — Claude generates already-humanized Korean text rather than requiring a separate post-processing step.

Key guidelines included in the prompt:
- Avoid 24 AI writing patterns (과도한 중요성 부여, 홍보성 언어, ~적 남발, ~고 있다 진행형 남발, AI 특유 어휘, 모호한 출처, 과도한 한자어, 채움 표현, etc.)
- Write with personality: use opinions, vary rhythm, use first person, be specific about emotions
- Self-review step: after drafting, check "does this sound AI-written?" and fix remaining patterns
- Match the user's writing style from their previously submitted 자기소개서 files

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
| Multi-user setup docs | Yes |

## Files Changed

| File | Change |
|------|--------|
| `src/git.ts` | Add `listFolder()`, `fetchFile()` |
| `src/researcher.ts` | Add `generateApplication()` with humanizer-ko prompt |
| `src/index.ts` | Phase 0 check, `awaitingRequirements` state, Phase 2-4 flow, text handler priority |
| `README.md` | Multi-user setup section |

## Testing

- Manual test: run `/company` with a company that has no existing research → full Phase 0-4 flow
- Manual test: run `/company` with same company again → Phase 0 cache hit, skip to Phase 2
- Manual test: redo a specific file in Phase 4
- Verify `Project/Resume/` files are read correctly
- Verify generated files have humanized Korean (no AI patterns)
- Verify all files committed to `Resource/inbox/` with correct frontmatter
