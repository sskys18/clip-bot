# Vault Intelligence — Design Spec

## Overview

Transform the clip bot from a single-purpose URL clipper into a vault-aware assistant. The bot understands intent from any message — no slash commands — and leverages the full Obsidian vault (343 files, synced via GitHub) to give grounded, contextual responses.

## Goals

1. **Any text is a conversation** — no `/company`, no `/ask`. Send a message, bot figures out what to do.
2. **Vault-aware clipping** — new clips link to related existing notes automatically.
3. **Vault Q&A** — ask questions, get answers grounded in your notes with `[[wiki-links]]`.
4. **Smarter research** — company/job prep pulls relevant experience from the entire vault, not just `Project/Resume/`.

## What Gets Removed

- `/company` command and all multi-step state machines
- `awaitingJob`, `awaitingRequirements`, `awaitingRedo` maps
- `parseCompanyInput()`, `redoSingleFile()`
- `fetchPortfolio()` (replaced by vault-index-based file selection)
- Redo flow (Phase 4)

## What Stays

- `/cancel` — stop long-running tasks
- Auth middleware, heartbeat, active task dedup
- Source extractors (twitter, youtube, web)
- `commitToGitHub()`, `fetchFile()`, `listFolder()` in git.ts
- `clip()` in clipper.ts
- `research()` and `generateApplication()` in researcher.ts (simplified — no state machines)

## Architecture

### New Files

```
src/
  claude.ts        — shared Claude CLI helper (consolidates duplicated callClaude patterns)
  vault-index.ts   — build/cache metadata index, file selection via Claude
  intent.ts        — classify message intent via Claude
  answerer.ts      — vault Q&A (two-step Claude flow)
```

### Modified Files

```
src/index.ts       — remove /company, simplify to single message handler
src/researcher.ts  — remove parseCompanyInput, redoSingleFile, use vault index instead of fetchPortfolio, import from claude.ts
src/clipper.ts     — import from claude.ts instead of inline Claude invocation
src/git.ts         — add getRepoTree() using Git Trees API
```

## Metadata Index (`vault-index.ts`)

### What's Indexed

For every `.md` file in the vault:

```ts
interface VaultEntry {
  path: string;        // e.g. "Project/Quantus/README.md"
  tags: string[];      // from frontmatter
  date: string | null; // from frontmatter
  firstLines: string;  // first 3 lines after frontmatter
}
```

### How It's Built

1. Use GitHub **Git Trees API** (`GET /git/trees/{sha}?recursive=1`) to get all file paths in a single API call (replaces recursive `listFolder` which makes one call per directory)
2. `fetchFile()` each `.md` file, parse YAML frontmatter + extract first 3 content lines
3. Batch fetches in groups of 20 (`Promise.all`) to stay within GitHub rate limits
4. Cache to disk as `vault-index.json` with a timestamp — on restart, load from disk if cache is <24h old, otherwise rebuild
5. Also keep in memory for fast access. Serialized to string for Claude prompts: ~70KB for 343 files

### New git.ts Function

```ts
async function getRepoTree(config: GitConfig): Promise<string[]>
```

Uses `GET /repos/{owner}/{repo}/git/trees/main?recursive=1` — returns all paths in one call. Filter to `.md` files only.

### Refresh Strategy

- On startup: load from disk cache if fresh (<24h), otherwise full rebuild
- Incremental: after bot commits a new clip, add that entry to the index + update disk cache
- Auto-rebuild every 24 hours (simple `setInterval`)
- Full rebuild: ~343 fetch calls batched in groups of 20 ≈ ~30s

### File Selection

Given a query, send the full metadata index + query to Claude CLI. Claude returns a JSON array of relevant file paths (5-10 files). Then fetch those files via `fetchFile()`.

## Intent Classification (`intent.ts`)

Single Claude call classifies any message:

```ts
interface Intent {
  type: "clip" | "question" | "research";
  url?: string;           // for clip intent
  company?: string;       // for research intent
  job?: string;           // for research intent
  requirements?: string;  // for research intent
  query?: string;         // for question intent
}
```

**Rules:**
- URL present → `clip`
- Company/job-related language → `research`
- Everything else → `question`

**Shortcut:** If the message clearly contains a URL, skip the Claude call and go straight to `clip`. Only call Claude for ambiguous text.

## Message Flow

```
User sends message
    │
    ├─ contains URL? ──────────── → clip flow
    │
    └─ no URL → classify intent
         │
         ├─ "question" ──────── → vault Q&A flow
         └─ "research" ─────── → research flow
```

### Clip Flow (enhanced)

1. Detect source type, extract content (unchanged)
2. Claude generates note (unchanged)
3. **NEW:** Search vault index for related notes (Claude picks from index)
4. **NEW:** Append `## Related` section with `[[wiki-links]]` to the generated note
5. Commit to `Resource/inbox/`
6. Send file + confirmation

### Vault Q&A Flow (new)

1. **Step 1 — File selection:** Send metadata index + question to Claude → get 5-10 relevant file paths
2. **Step 2 — Fetch:** `fetchFile()` for each selected path
3. **Step 3 — Answer:** Send file contents + question to Claude → get answer with `[[note]]` citations
4. Reply with answer in Telegram

### Research Flow (simplified)

1. Intent classifier extracts company + job + requirements from the message (Claude figures it out in one pass, no ping-pong)
2. Check cache: `Resource/inbox/{company}_기업분석.md` — if fresh, skip research
3. If needed: run web research (unchanged `research()`)
4. **NEW:** Search vault index for relevant experiences/projects (replaces `fetchPortfolio()`)
5. Fetch those files
6. Generate application materials (existing `generateApplication()`, fed with vault-selected files instead of just `Project/Resume/`)
7. Commit + send files
8. If Claude needs more info (e.g. missing job title), it asks naturally in the reply — user just replies, next message re-enters the flow

## Conversational State

No more `Map<number, State>` tracking. Instead, a simple last-intent cache:

```ts
const lastIntent = new Map<number, { intent: Intent; timestamp: number }>();
```

**Follow-up rule:** When Claude classifies a message, if the confidence is low (e.g. bare text like "Server Developer") AND a last-intent exists within 5 minutes for that user, treat the message as a follow-up to the previous intent. Merge the new info into the cached intent.

**Fallback rule:** If intent classification fails or returns unexpected output, default to `question` (vault Q&A). This is the safest default — it just searches and answers.

- `/cancel` clears any active long-running task (keeps `activeTasks` set)

## No New Env Vars

Uses existing `CLAUDE_CODE_OAUTH_TOKEN` via `claude -p` CLI for all Claude calls.

## Cost Estimates

| Action | Claude calls | Est. cost |
|--------|-------------|-----------|
| Clip (with related notes) | 2 (clip + file selection) | ~$0.02 |
| Vault Q&A | 2 (file selection + answer) | ~$0.01-0.05 |
| Research + generate | 3-4 (intent + research + file selection + generate) | ~$0.10-0.30 |
| Index rebuild | 0 (no Claude, just API fetches) | free |

## Test Case

**Old system (2 commands + 2 follow-up messages):**
```
User: /company 토스 Server Developer (블록체인)
Bot:  Found existing research... What are the application requirements?
User: 이력서 및 경력기술서 자유양식 한 개 파일, 포트폴리오
Bot:  Generating...
```

**New system (1 message):**
```
User: 토스 Server Developer (블록체인)

      이력서 및 경력기술서
      · 이력서 및 경력기술서는 자유양식이며, 한 개의 파일로 통합해 제출해주세요.

      포트폴리오
```

Intent classifier extracts:
```json
{
  "type": "research",
  "company": "토스",
  "job": "Server Developer (블록체인)",
  "requirements": "이력서 및 경력기술서 (자유양식, 한 개 파일로 통합) + 포트폴리오"
}
```

Then: check cache → research if needed → vault index picks relevant files from entire vault (not just `Project/Resume/`) → generate → commit → send.
