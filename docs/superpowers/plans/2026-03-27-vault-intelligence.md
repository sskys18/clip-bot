# Vault Intelligence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Transform the clip bot into a vault-aware assistant that understands intent from any message, answers questions grounded in vault notes, and pulls from the entire vault for job applications — all without slash commands.

**Architecture:** Metadata index of all vault `.md` files (path, tags, date, first 3 lines) cached in memory + disk. Claude CLI classifies intent (clip/question/research) and selects relevant files from the index. Three new modules: `claude.ts` (shared CLI helper), `vault-index.ts` (indexing + file selection), `intent.ts` (classification), `answerer.ts` (Q&A flow). `index.ts` simplified to a single message handler.

**Tech Stack:** TypeScript, Bun, Telegraf, GitHub REST API (Contents + Git Trees), Claude CLI (`claude -p`)

**Spec:** `docs/superpowers/specs/2026-03-27-vault-intelligence-design.md`

---

## File Map

| File | Action | Responsibility |
|------|--------|----------------|
| `src/claude.ts` | Create | Shared Claude CLI helper: `callClaude()`, `getCleanEnv()`, output parsing, usage tracking |
| `src/vault-index.ts` | Create | Build/cache metadata index, serialize for prompts, file selection via Claude |
| `src/intent.ts` | Create | Classify message intent, follow-up detection, Intent type |
| `src/answerer.ts` | Create | Vault Q&A: file selection → fetch → Claude answer with citations |
| `src/git.ts` | Modify | Add `getRepoTree()` using Git Trees API |
| `src/clipper.ts` | Modify | Import `callClaude` from `claude.ts`, add related-notes linking |
| `src/researcher.ts` | Modify | Remove `parseCompanyInput`, `redoSingleFile`, `callClaude`, `getCleanEnv`. Use vault index for file selection. Keep `research()`, `generateApplication()` |
| `src/index.ts` | Modify | Remove `/company`, state machines, `fetchPortfolio`. Single message handler with intent routing |

---

### Task 1: Extract shared Claude CLI helper (`src/claude.ts`)

**Files:**
- Create: `src/claude.ts`
- Modify: `src/researcher.ts` (remove `callClaude`, `getCleanEnv`, import from `claude.ts`)
- Modify: `src/clipper.ts` (remove inline Claude invocation, import from `claude.ts`)

This task consolidates the duplicated Claude CLI patterns before adding new call sites.

- [ ] **Step 1: Create `src/claude.ts`**

Extract from `src/researcher.ts` lines 7-94. The file should export:

```ts
// src/claude.ts

export interface ClaudeUsage {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

export interface ClaudeResult {
  data: any;
  usage: ClaudeUsage | null;
}

export function getCleanEnv(): Record<string, string> {
  const cleanEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('CLAUDECODE') && value !== undefined) {
      cleanEnv[key] = value;
    }
  }
  return cleanEnv;
}

export async function callClaude(
  prompt: string,
  schema: string,
  allowedTools?: string[],
  maxTurns: number = 50,
): Promise<ClaudeResult> {
  const args = ['claude', '-p', '--output-format', 'json', '--json-schema', schema];
  if (allowedTools?.length) {
    args.push('--allowedTools', allowedTools.join(','));
  }
  args.push('--max-turns', String(maxTurns));

  const proc = Bun.spawn(args, {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    env: getCleanEnv(),
  });

  proc.stdin.write(prompt);
  await proc.stdin.end();

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`claude exited ${exitCode}: ${stderr}`);
  }

  const outer = JSON.parse(stdout);

  let usage: ClaudeUsage | null = null;
  if (outer.usage) {
    const inputTokens = (outer.usage.input_tokens ?? 0)
      + (outer.usage.cache_creation_input_tokens ?? 0)
      + (outer.usage.cache_read_input_tokens ?? 0);
    const outputTokens = outer.usage.output_tokens ?? 0;
    usage = {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cost_usd: outer.total_cost_usd ?? 0,
    };
  }

  let data: any;
  if (outer.structured_output) {
    data = outer.structured_output;
  } else if (typeof outer.result === 'string' && outer.result.length > 0) {
    data = JSON.parse(outer.result);
  } else if (outer.result && typeof outer.result === 'object') {
    data = outer.result;
  } else if (outer.queries || outer.filename) {
    data = outer;
  } else {
    throw new Error(`Unexpected claude output: ${stdout.substring(0, 500)}`);
  }

  return { data, usage };
}
```

- [ ] **Step 2: Update `src/researcher.ts`**

Remove `getCleanEnv` function (lines 21-29), `callClaude` function (lines 31-94), `ClaudeUsage` interface (lines 8-12), `ClaudeResult` interface (lines 14-17). Add import at top:

```ts
import { callClaude } from './claude.ts';
import type { ClaudeUsage, ClaudeResult } from './claude.ts';
```

Keep `ResearchReport`, `ParsedInput`, `ProgressCallback`, `ApplicationFile`, `ApplicationOutput` types and all the functions that use `callClaude`.

- [ ] **Step 3: Update `src/clipper.ts`**

Replace the inline Claude invocation (lines 59-103) with `callClaude` from `claude.ts`. The `clip()` function becomes:

```ts
import { callClaude } from './claude.ts';
import type { GitConfig } from './git.ts';

// ... keep FORMAT_SPEC_PATH, cachedFormatSpecs, getFormatSpec, SCHEMA, ClipNote interface ...

export async function clip(source: string, extracted: string, sourceType: string, gitConfig: GitConfig): Promise<ClipNote> {
  const today = new Date().toISOString().split('T')[0];
  const formatSpec = await getFormatSpec(gitConfig);

  const botInstruction = `## Output
Respond with ONLY a valid JSON object. No markdown fences, no preamble.
Two fields:
- "filename": Underscore_Separated_Title (no .md extension)
- "content": Full markdown note starting with YAML frontmatter`;

  const userMessage = [
    'Clip this content into an Obsidian note.',
    `URL: ${source}`,
    `Source type: ${sourceType}`,
    `Date: ${today}`,
    '',
    '--- Extracted content below ---',
    extracted.substring(0, 80000),
  ].join('\n');

  const prompt = `${formatSpec}\n\n${botInstruction}\n\n${userMessage}`;

  const result = await callClaude(prompt, SCHEMA, undefined, 1);
  const note: ClipNote = result.data;

  if (!note.filename || !note.content) {
    throw new Error(`Parsed note missing fields — filename: ${!!note.filename}, content: ${!!note.content}`);
  }

  if (!note.filename.trim()) {
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
    note.filename = `clip_${ts}`;
  }

  return note;
}
```

- [ ] **Step 4: Verify typecheck passes**

Run: `cd /Users/sskys/Mine/obsidian-clip-bot && bun run typecheck`
Expected: no errors

- [ ] **Step 5: Commit**

```bash
git add src/claude.ts src/clipper.ts src/researcher.ts
git commit -m "refactor: extract shared Claude CLI helper to src/claude.ts"
```

---

### Task 2: Add `getRepoTree()` to `src/git.ts` + `.gitignore`

**Files:**
- Modify: `src/git.ts`

- [ ] **Step 1: Add `getRepoTree` function**

Add after the existing `listFolder` function in `src/git.ts`:

```ts
export async function getRepoTree(config: GitConfig): Promise<string[]> {
  const apiUrl = `https://api.github.com/repos/${config.repo}/git/trees/main?recursive=1`;
  const res = await fetch(apiUrl, {
    headers: { Authorization: `token ${config.token}` },
  });
  if (!res.ok) {
    const err: any = await res.json().catch(() => ({}));
    throw new Error(`GitHub Trees API error: ${res.status} — ${err.message || 'unknown'}`);
  }
  const data: { tree: Array<{ path: string; type: string }> } = await res.json();
  return data.tree
    .filter(item => item.type === 'blob' && item.path.endsWith('.md'))
    .map(item => item.path);
}
```

- [ ] **Step 2: Verify typecheck passes**

Run: `cd /Users/sskys/Mine/obsidian-clip-bot && bun run typecheck`
Expected: no errors

- [ ] **Step 3: Add vault-index cache files to `.gitignore`**

Append to `.gitignore`:
```
vault-index-*.json
```

- [ ] **Step 4: Commit**

```bash
git add src/git.ts .gitignore
git commit -m "feat: add getRepoTree() using Git Trees API, ignore vault index cache"
```

---

### Task 3: Create vault metadata index (`src/vault-index.ts`)

**Files:**
- Create: `src/vault-index.ts`

- [ ] **Step 1: Create `src/vault-index.ts`**

```ts
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fetchFile, getRepoTree } from './git.ts';
import { callClaude } from './claude.ts';
import type { GitConfig } from './git.ts';

function getIndexPath(repo: string): string {
  return `vault-index-${repo.replace(/\//g, '-')}.json`;
}
const INDEX_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface VaultEntry {
  path: string;
  tags: string[];
  date: string | null;
  firstLines: string;
}

interface IndexCache {
  timestamp: number;
  entries: VaultEntry[];
}

// In-memory index per repo
const indexes = new Map<string, VaultEntry[]>();

function parseFrontmatter(content: string): { tags: string[]; date: string | null; body: string } {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  if (!match) return { tags: [], date: null, body: content };

  const fm = match[1];
  const body = match[2];

  // Extract tags
  const tags: string[] = [];
  const tagSection = fm.match(/tags:\s*\n((?:\s+-\s+.*\n?)*)/);
  if (tagSection) {
    const tagLines = tagSection[1].matchAll(/^\s+-\s+(.+)$/gm);
    for (const m of tagLines) tags.push(m[1].trim());
  }

  // Extract date
  const dateMatch = fm.match(/^date:\s*(\d{4}-\d{2}-\d{2})/m);
  const date = dateMatch?.[1] ?? null;

  return { tags, date, body };
}

function getFirstLines(body: string, n: number = 3): string {
  return body
    .split('\n')
    .filter(line => line.trim().length > 0)
    .slice(0, n)
    .join('\n');
}

export async function buildIndex(config: GitConfig, onProgress?: (msg: string) => void): Promise<VaultEntry[]> {
  onProgress?.('Fetching file tree...');
  const paths = await getRepoTree(config);
  onProgress?.(`Found ${paths.length} markdown files`);

  const entries: VaultEntry[] = [];
  const BATCH_SIZE = 20;

  for (let i = 0; i < paths.length; i += BATCH_SIZE) {
    const batch = paths.slice(i, i + BATCH_SIZE);
    onProgress?.(`Indexing ${i + 1}-${Math.min(i + BATCH_SIZE, paths.length)} of ${paths.length}...`);

    const results = await Promise.all(
      batch.map(async (path) => {
        try {
          const content = await fetchFile(path, config);
          if (!content) return null;
          const { tags, date, body } = parseFrontmatter(content);
          return { path, tags, date, firstLines: getFirstLines(body) };
        } catch {
          return null;
        }
      })
    );

    for (const entry of results) {
      if (entry) entries.push(entry);
    }
  }

  // Cache to disk
  const cache: IndexCache = { timestamp: Date.now(), entries };
  writeFileSync(getIndexPath(config.repo), JSON.stringify(cache));

  // Cache in memory
  indexes.set(config.repo, entries);
  onProgress?.(`Index complete: ${entries.length} files`);

  return entries;
}

export async function getIndex(config: GitConfig): Promise<VaultEntry[]> {
  // Check memory
  const cached = indexes.get(config.repo);
  if (cached) return cached;

  // Check disk
  const indexPath = getIndexPath(config.repo);
  if (existsSync(indexPath)) {
    try {
      const raw = readFileSync(indexPath, 'utf-8');
      const cache: IndexCache = JSON.parse(raw);
      if (Date.now() - cache.timestamp < INDEX_MAX_AGE_MS) {
        indexes.set(config.repo, cache.entries);
        return cache.entries;
      }
    } catch { /* ignore corrupt cache */ }
  }

  // Rebuild
  return buildIndex(config);
}

export function parseAndAddToIndex(config: GitConfig, path: string, content: string): void {
  const { tags, date, body } = parseFrontmatter(content);
  addToIndex(config, { path, tags, date, firstLines: getFirstLines(body) });
}

export function addToIndex(config: GitConfig, entry: VaultEntry): void {
  const entries = indexes.get(config.repo);
  if (!entries) return;
  entries.push(entry);

  // Update disk cache
  const cache: IndexCache = { timestamp: Date.now(), entries };
  writeFileSync(getIndexPath(config.repo), JSON.stringify(cache));
}

export function serializeIndex(entries: VaultEntry[]): string {
  return entries
    .map(e => {
      const tags = e.tags.length > 0 ? ` [${e.tags.join(', ')}]` : '';
      const date = e.date ? ` (${e.date})` : '';
      return `${e.path}${date}${tags}\n  ${e.firstLines.replace(/\n/g, '\n  ')}`;
    })
    .join('\n\n');
}

const FILE_SELECTION_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    paths: { type: 'array', items: { type: 'string' } },
  },
  required: ['paths'],
});

export async function selectFiles(
  query: string,
  entries: VaultEntry[],
  maxFiles: number = 10,
): Promise<string[]> {
  const indexText = serializeIndex(entries);

  const prompt = `You are a file selector for an Obsidian vault. Given a query and a list of all files in the vault, pick the ${maxFiles} most relevant files.

## Vault Index

${indexText}

## Query

${query}

Return ONLY the file paths that are relevant. If fewer than ${maxFiles} are relevant, return fewer. Return an empty array if nothing matches.`;

  const result = await callClaude(prompt, FILE_SELECTION_SCHEMA, undefined, 1);
  return result.data.paths;
}
```

- [ ] **Step 2: Verify typecheck passes**

Run: `cd /Users/sskys/Mine/obsidian-clip-bot && bun run typecheck`
Expected: no errors

- [ ] **Step 3: Commit**

```bash
git add src/vault-index.ts
git commit -m "feat: add vault metadata index with disk cache and Claude-based file selection"
```

---

### Task 4: Create intent classifier (`src/intent.ts`)

**Files:**
- Create: `src/intent.ts`

- [ ] **Step 1: Create `src/intent.ts`**

```ts
import { callClaude } from './claude.ts';

export interface Intent {
  type: 'clip' | 'question' | 'research';
  url?: string;
  company?: string;
  job?: string;
  requirements?: string;
  query?: string;
  confidence: 'high' | 'low';
}

const INTENT_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['clip', 'question', 'research'] },
    url: { type: 'string' },
    company: { type: 'string' },
    job: { type: 'string' },
    requirements: { type: 'string' },
    query: { type: 'string' },
    confidence: { type: 'string', enum: ['high', 'low'] },
  },
  required: ['type', 'confidence'],
});

const lastIntents = new Map<number, { intent: Intent; timestamp: number }>();
const FOLLOW_UP_WINDOW_MS = 5 * 60 * 1000; // 5 minutes

export async function classifyIntent(text: string, userId: number): Promise<Intent> {
  // Shortcut: URL present → clip
  const urlMatch = text.match(/https?:\/\/[^\s]+/);
  if (urlMatch) {
    return { type: 'clip', url: urlMatch[0], confidence: 'high' };
  }

  const prompt = `Classify this Telegram message. The user is either:
1. Asking a question about their notes/knowledge ("question")
2. Preparing a job application — mentions a company name + position and/or application requirements ("research")

If it's "research", extract company, job title, and requirements from the message.
If it's "question", extract the query.

Set confidence to "high" if you're sure, "low" if the message is ambiguous (e.g. just a company name with no context, or a short phrase).

Message:
${text}`;

  try {
    const result = await callClaude(prompt, INTENT_SCHEMA, undefined, 1);
    let intent: Intent = result.data;

    // Follow-up detection: if confidence is low and we have a recent intent, merge
    if (intent.confidence === 'low') {
      const last = lastIntents.get(userId);
      if (last && Date.now() - last.timestamp < FOLLOW_UP_WINDOW_MS) {
        const prev = last.intent;
        if (prev.type === 'research') {
          // Merge: fill in missing fields from new message
          intent = {
            ...prev,
            job: intent.job || intent.query || text.trim() || prev.job,
            requirements: intent.requirements || prev.requirements,
            confidence: 'high',
          };
        }
      }
    }

    // Cache this intent
    lastIntents.set(userId, { intent, timestamp: Date.now() });
    return intent;
  } catch (err) {
    console.error('Intent classification failed:', err);
    // Fallback: treat as question
    return { type: 'question', query: text, confidence: 'low' };
  }
}

export function clearLastIntent(userId: number): void {
  lastIntents.delete(userId);
}
```

- [ ] **Step 2: Verify typecheck passes**

Run: `cd /Users/sskys/Mine/obsidian-clip-bot && bun run typecheck`
Expected: no errors

- [ ] **Step 3: Commit**

```bash
git add src/intent.ts
git commit -m "feat: add intent classifier with follow-up detection"
```

---

### Task 5: Create vault Q&A answerer (`src/answerer.ts`)

**Files:**
- Create: `src/answerer.ts`

- [ ] **Step 1: Create `src/answerer.ts`**

```ts
import { callClaude } from './claude.ts';
import { fetchFile } from './git.ts';
import { getIndex, selectFiles, serializeIndex } from './vault-index.ts';
import type { GitConfig } from './git.ts';

const ANSWER_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    answer: { type: 'string' },
  },
  required: ['answer'],
});

const MAX_FILE_BYTES = 50 * 1024;    // 50KB per file
const MAX_TOTAL_BYTES = 200 * 1024;  // 200KB total

export async function answerQuestion(
  question: string,
  config: GitConfig,
): Promise<string> {
  // Step 1: Get index and select relevant files
  const entries = await getIndex(config);
  const paths = await selectFiles(question, entries);

  if (paths.length === 0) {
    return '관련 노트를 찾지 못했습니다.';
  }

  // Step 2: Fetch selected files (with size guardrails)
  const files: Array<{ path: string; content: string }> = [];
  let totalBytes = 0;
  for (const path of paths) {
    try {
      const content = await fetchFile(path, config);
      if (!content) continue;
      const bytes = new TextEncoder().encode(content).length;
      if (bytes > MAX_FILE_BYTES) continue;
      if (totalBytes + bytes > MAX_TOTAL_BYTES) break;
      totalBytes += bytes;
      files.push({ path, content });
    } catch { /* skip unreadable files */ }
  }

  if (files.length === 0) {
    return '관련 노트를 찾지 못했습니다.';
  }

  // Step 3: Claude answers grounded in the notes
  const notesSection = files
    .map(f => `### ${f.path}\n\n${f.content}`)
    .join('\n\n---\n\n');

  const prompt = `You are a personal knowledge assistant. Answer the user's question based ONLY on the notes provided below. Cite notes using [[Note_Name]] wiki-link format (use the filename without extension and path).

Reply in the same language the user used (Korean or English).

## Notes

${notesSection}

## Question

${question}`;

  const result = await callClaude(prompt, ANSWER_SCHEMA, undefined, 1);
  return result.data.answer;
}
```

- [ ] **Step 2: Verify typecheck passes**

Run: `cd /Users/sskys/Mine/obsidian-clip-bot && bun run typecheck`
Expected: no errors

- [ ] **Step 3: Commit**

```bash
git add src/answerer.ts
git commit -m "feat: add vault Q&A answerer with two-step Claude flow"
```

---

### Task 6: Enhance clipper with related-notes linking

**Files:**
- Modify: `src/clipper.ts`

- [ ] **Step 1: Add `findRelatedNotes` function and update `clip` to accept related notes**

Add to `src/clipper.ts`:

```ts
import { getIndex, selectFiles } from './vault-index.ts';

export function appendRelatedNotes(content: string, relatedPaths: string[]): string {
  if (relatedPaths.length === 0) return content;

  const links = relatedPaths
    .map(p => {
      const name = p.split('/').pop()!.replace(/\.md$/, '');
      return `- [[${name}]]`;
    })
    .join('\n');

  return `${content}\n\n## Related\n\n${links}\n`;
}
```

- [ ] **Step 2: Verify typecheck passes**

Run: `cd /Users/sskys/Mine/obsidian-clip-bot && bun run typecheck`
Expected: no errors

- [ ] **Step 3: Commit**

```bash
git add src/clipper.ts
git commit -m "feat: add related-notes linking to clipper"
```

---

### Task 7: Simplify `src/researcher.ts`

**Files:**
- Modify: `src/researcher.ts`

Remove `parseCompanyInput`, `redoSingleFile`, and `SINGLE_FILE_SCHEMA`, `PARSE_SCHEMA`. Keep `research()`, `generateApplication()`, `HUMANIZER_KO_RULES`, types.

**Note:** Typecheck will fail after this task because `index.ts` still imports removed exports. This is intentional — Task 8 rewrites `index.ts` and will fix the imports.

- [ ] **Step 1: Remove dead code from researcher.ts**

Delete the following from `src/researcher.ts`:
- `PARSE_SCHEMA` constant and `ParsedInput` interface and `parseCompanyInput()` function (lines 98-130)
- `SINGLE_FILE_SCHEMA` constant and `redoSingleFile()` function (lines 410-487)

Update imports at the top — remove `getCleanEnv` if still referenced, ensure `callClaude` comes from `./claude.ts`.

- [ ] **Step 2: Commit (typecheck deferred to Task 8)**

```bash
git add src/researcher.ts
git commit -m "refactor: remove parseCompanyInput and redoSingleFile from researcher"
```

---

### Task 8: Rewrite `src/index.ts` — unified message handler

**Files:**
- Modify: `src/index.ts`

This is the big one. Remove `/company`, all state machines, `fetchPortfolio`. Replace with intent-based routing.

- [ ] **Step 1: Rewrite `src/index.ts`**

```ts
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { Telegraf } from 'telegraf';
import { detect } from './sources/detector.ts';
import { extractTwitter } from './sources/twitter.ts';
import { extractYouTube } from './sources/youtube.ts';
import { extractWeb } from './sources/web.ts';
import { clip, appendRelatedNotes } from './clipper.ts';
import { commitToGitHub, fetchFile, getGitConfig } from './git.ts';
import { research, generateApplication } from './researcher.ts';
import { classifyIntent, clearLastIntent } from './intent.ts';
import { answerQuestion } from './answerer.ts';
import { buildIndex, getIndex, selectFiles, parseAndAddToIndex } from './vault-index.ts';
import type { GitConfig } from './git.ts';

// --- Startup validation ---
function validateStartup() {
  const required = ['TELEGRAM_BOT_TOKEN', 'ALLOWED_USER_ID', 'CLAUDE_CODE_OAUTH_TOKEN', 'USER_CONFIG'];
  const missing = required.filter(k => !process.env[k]);
  if (missing.length) throw new Error(`Missing env vars: ${missing.join(', ')}`);

  try {
    execFileSync('claude', ['--version'], { stdio: 'pipe' });
  } catch {
    throw new Error('claude CLI not found in PATH');
  }
}

validateStartup();

// --- Bot setup ---
const bot = new Telegraf(process.env.TELEGRAM_BOT_TOKEN!);
const ALLOWED = new Set(
  process.env.ALLOWED_USER_ID!.split(',').map(id => Number(id.trim()))
);

// Auth middleware
bot.use((ctx, next) => {
  if (!ctx.from || !ALLOWED.has(ctx.from.id)) return;
  return next();
});

bot.start((ctx) => ctx.reply('Obsidian Vault Bot\n\nSend a URL to clip, or ask me anything about your vault.'));

// --- State ---
const activeTasks = new Set<string>();

interface UsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

function formatUsage(usage: UsageAccumulator): string {
  const inK = Math.round(usage.inputTokens / 1000);
  const outK = Math.round(usage.outputTokens / 1000);
  return `Tokens: ${inK}k in / ${outK}k out | ~$${usage.costUsd.toFixed(2)}`;
}

// --- Heartbeat helper ---
function startHeartbeat(ctx: any, chatId: number, messageId: number, label: string) {
  const start = Date.now();
  let currentLabel = label;

  const interval = setInterval(async () => {
    const elapsed = Math.round((Date.now() - start) / 1000);
    try {
      await ctx.telegram.editMessageText(chatId, messageId, undefined, `${currentLabel} (${elapsed}s)`);
    } catch { /* Telegram errors if text unchanged */ }
  }, 10_000);

  return {
    stop: () => clearInterval(interval),
    updateLabel: (newLabel: string) => { currentLabel = newLabel; },
  };
}

function sanitizeFilename(name: string): string {
  return name.replace(/[?/\\:*"<>|]/g, '').replace(/\s+/g, '_');
}

function parseFrontmatterDate(content: string): string | null {
  const match = content.match(/^---\s*\n[\s\S]*?^date:\s*(\d{4}-\d{2}-\d{2})/m);
  return match?.[1] ?? null;
}

function isStale(dateStr: string, maxDays: number = 30): boolean {
  const date = new Date(dateStr);
  const now = new Date();
  return now.getTime() - date.getTime() > maxDays * 24 * 60 * 60 * 1000;
}

// --- Clip flow ---
async function runClip(ctx: any, text: string) {
  const gitConfig = getGitConfig(ctx.from.id);
  const urlMatch = text.match(/https?:\/\/[^\s]+/);
  const url = urlMatch?.[0];
  const taskKey = url || text.substring(0, 80);

  if (activeTasks.has(taskKey)) {
    await ctx.reply('Already clipping this, please wait.');
    return;
  }
  activeTasks.add(taskKey);

  let heartbeat: ReturnType<typeof startHeartbeat> | undefined;

  try {
    console.log(`[clip] received: ${url || text.substring(0, 50)}`);
    const statusMsg = await ctx.reply('Clipping...');
    heartbeat = startHeartbeat(ctx, ctx.chat.id, statusMsg.message_id, 'Clipping...');

    const sourceType = detect(url || text);
    let extracted = '';
    switch (sourceType) {
      case 'twitter': extracted = await extractTwitter(url!); break;
      case 'youtube': extracted = await extractYouTube(url!); break;
      case 'substack': case 'blog': case 'article': case 'pdf':
        extracted = await extractWeb(url!); break;
      case 'note': default: extracted = text; break;
    }

    console.log(`[clip] extracted ${extracted.length} chars`);
    const note = await clip(url || 'plain text', extracted, sourceType, gitConfig);
    console.log(`[clip] got note: ${note.filename}`);

    // Find related notes from vault index
    heartbeat.updateLabel('Finding related notes...');
    try {
      const entries = await getIndex(gitConfig);
      const related = await selectFiles(note.content.substring(0, 2000), entries, 5);
      note.content = appendRelatedNotes(note.content, related);
    } catch (err) {
      console.error('Related notes search failed (non-fatal):', err);
    }

    const filepath = await commitToGitHub(note.filename, note.content, gitConfig);

    // Add to index incrementally (extracts tags from frontmatter)
    parseAndAddToIndex(gitConfig, filepath, note.content);

    const safeName = filepath.split('/').pop()!;
    await ctx.replyWithDocument({
      source: Buffer.from(note.content, 'utf-8'),
      filename: safeName,
    });

    heartbeat.stop();
    await ctx.telegram.editMessageText(
      ctx.chat.id, statusMsg.message_id, undefined,
      `Clipped!\n[[${note.filename}]]\n${filepath}`
    );
  } catch (err) {
    console.error('Clip failed:', err);
    await ctx.reply(`Failed: ${(err as Error).message}`);
  } finally {
    heartbeat?.stop();
    activeTasks.delete(taskKey);
  }
}

// --- Question flow ---
async function runQuestion(ctx: any, query: string) {
  const gitConfig = getGitConfig(ctx.from.id);
  const taskKey = `question-${query.substring(0, 40)}`;

  if (activeTasks.has(taskKey)) return;
  activeTasks.add(taskKey);

  const statusMsg = await ctx.reply('Searching vault...');
  const heartbeat = startHeartbeat(ctx, ctx.chat.id, statusMsg.message_id, 'Searching vault...');

  try {
    const answer = await answerQuestion(query, gitConfig);
    heartbeat.stop();
    // Telegram has a 4096 char limit
    if (answer.length > 4000) {
      await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id);
      await ctx.reply(answer.substring(0, 4000) + '\n\n...(truncated)');
    } else {
      await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, answer);
    }
  } catch (err) {
    console.error('Question failed:', err);
    await ctx.reply(`Failed: ${(err as Error).message}`);
  } finally {
    heartbeat.stop();
    activeTasks.delete(taskKey);
  }
}

// --- Research flow ---
async function runResearch(ctx: any, company: string, job: string, requirements: string) {
  const gitConfig = getGitConfig(ctx.from.id);
  const taskKey = `research-${company.toLowerCase()}`;

  if (activeTasks.has(taskKey)) {
    await ctx.reply(`Already researching "${company}", please wait.`);
    return;
  }
  activeTasks.add(taskKey);

  const usage: UsageAccumulator = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const statusMsg = await ctx.reply(`"${company}" × "${job}" — starting...`);
  const heartbeat = startHeartbeat(ctx, ctx.chat.id, statusMsg.message_id, `"${company}" — Researching...`);

  try {
    // Phase 1: Check cache or research
    const sanitized = sanitizeFilename(company);
    const researchPath = `Resource/inbox/${sanitized}_기업분석.md`;
    let researchContent: string;

    const existing = await fetchFile(researchPath, gitConfig).catch(() => null);
    if (existing) {
      const dateStr = parseFrontmatterDate(existing);
      if (dateStr && !isStale(dateStr)) {
        console.log(`[research] using cached research for ${company} (${dateStr})`);
        researchContent = existing;
      } else {
        researchContent = await doResearch(ctx, company, job, heartbeat, usage, gitConfig);
      }
    } else {
      researchContent = await doResearch(ctx, company, job, heartbeat, usage, gitConfig);
    }

    // Phase 2: Select relevant vault files (replaces fetchPortfolio)
    heartbeat.updateLabel(`"${company}" — Searching vault for relevant experience...`);
    const entries = await getIndex(gitConfig);
    const relevantQuery = `${company} ${job} 이력서 경력 프로젝트 경험 기술`;
    const relevantPaths = await selectFiles(relevantQuery, entries, 15);

    const portfolioFiles: Array<{ path: string; content: string }> = [];
    let totalBytes = 0;
    for (const path of relevantPaths) {
      try {
        const content = await fetchFile(path, gitConfig);
        if (!content) continue;
        const bytes = new TextEncoder().encode(content).length;
        if (bytes > 50 * 1024) continue;       // skip files > 50KB
        if (totalBytes + bytes > 200 * 1024) break;  // stop at 200KB total
        totalBytes += bytes;
        portfolioFiles.push({ path, content });
      } catch { /* skip */ }
    }

    console.log(`[research] found ${portfolioFiles.length} relevant vault files`);

    // Phase 3: Generate application materials
    heartbeat.updateLabel(`"${company}" — Generating application materials...`);
    const { output, usage: genUsage } = await generateApplication(
      company, job, requirements, researchContent, portfolioFiles,
    );

    if (genUsage) {
      usage.inputTokens += genUsage.input_tokens;
      usage.outputTokens += genUsage.output_tokens;
      usage.costUsd += genUsage.cost_usd;
    }

    // Commit and send each file
    const committed: string[] = [];
    for (const file of output.files) {
      try {
        const filename = file.filename.replace(/[?/\\:*"<>|]/g, '').replace(/\s+/g, '_');
        const filepath = await commitToGitHub(filename, file.content, gitConfig);
        committed.push(filepath);
        const safeName = filepath.split('/').pop()!;
        await ctx.replyWithDocument({
          source: Buffer.from(file.content, 'utf-8'),
          filename: safeName,
        });
      } catch (err) {
        console.error(`Failed to commit ${file.filename}:`, err);
      }
    }

    heartbeat.stop();
    const fileList = output.files.map((f, i) => `${i + 1}. ${f.filename} (${f.type})`).join('\n');
    let summaryMsg = `"${company}" complete!\n${fileList}\n${formatUsage(usage)}`;
    if (output.summary) summaryMsg += `\n\n${output.summary}`;
    await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, summaryMsg);

  } catch (err) {
    console.error('Research failed:', err);
    await ctx.reply(`Failed: ${(err as Error).message}`);
  } finally {
    heartbeat.stop();
    activeTasks.delete(taskKey);
  }
}

async function doResearch(
  ctx: any, company: string, job: string,
  heartbeat: ReturnType<typeof startHeartbeat>,
  usage: UsageAccumulator, gitConfig: GitConfig,
): Promise<string> {
  const { report, usage: researchUsage } = await research(company, job, async (msg) => {
    heartbeat.updateLabel(`"${company}" — ${msg}`);
  });

  if (researchUsage) {
    usage.inputTokens += researchUsage.input_tokens;
    usage.outputTokens += researchUsage.output_tokens;
    usage.costUsd += researchUsage.cost_usd;
  }

  const filename = report.filename.replace(/[?/\\:*"<>|]/g, '').replace(/\s+/g, '_');
  const filepath = await commitToGitHub(filename, report.content, gitConfig);
  console.log(`[research] committed to ${filepath}`);

  const safeName = filepath.split('/').pop()!;
  await ctx.replyWithDocument({
    source: Buffer.from(report.content, 'utf-8'),
    filename: safeName,
  });

  return report.content;
}

// --- /cancel command ---
bot.command('cancel', async (ctx) => {
  clearLastIntent(ctx.from.id);
  await ctx.reply('Cancelled.');
});

// --- Unified text handler ---
bot.on('text', async (ctx) => {
  const text = ctx.message.text;
  if (text.startsWith('/')) return;

  const userId = ctx.from.id;

  // URL shortcut — skip intent classification
  if (/https?:\/\/[^\s]+/.test(text)) {
    await runClip(ctx, text);
    return;
  }

  // Classify intent via Claude
  const intent = await classifyIntent(text, userId);
  console.log(`[intent] ${intent.type} (${intent.confidence}):`, JSON.stringify(intent));

  switch (intent.type) {
    case 'clip':
      await runClip(ctx, text);
      break;
    case 'question':
      await runQuestion(ctx, intent.query || text);
      break;
    case 'research':
      if (!intent.company) {
        await ctx.reply('어떤 회사인지 알려주세요.');
        return;
      }
      if (!intent.job) {
        await ctx.reply(`"${intent.company}" — 어떤 포지션에 지원하나요?`);
        return;
      }
      if (!intent.requirements) {
        await ctx.reply(`"${intent.company}" × "${intent.job}" — 지원 요건을 알려주세요.\n(예: 자기소개서 3문항, 포트폴리오, 이력서 등)`);
        return;
      }
      await runResearch(ctx, intent.company, intent.job, intent.requirements);
      break;
  }
});

// Forwarded media with captions
bot.on('message', async (ctx) => {
  const caption = 'caption' in ctx.message ? (ctx.message as any).caption : undefined;
  if (!caption) return;
  if (/https?:\/\/[^\s]+/.test(caption)) {
    await runClip(ctx, caption);
  }
});

bot.catch((err) => console.error('Bot error:', err));

// Build vault index on startup
(async () => {
  try {
    const configs = JSON.parse(process.env.USER_CONFIG || '{}');
    for (const userId of Object.keys(configs)) {
      const config = configs[userId];
      console.log(`[startup] building vault index for user ${userId}...`);
      await buildIndex(config, (msg) => console.log(`[index] ${msg}`));
    }
  } catch (err) {
    console.error('[startup] vault index build failed (non-fatal):', err);
  }

  // Auto-rebuild every 24 hours
  setInterval(async () => {
    try {
      const configs = JSON.parse(process.env.USER_CONFIG || '{}');
      for (const userId of Object.keys(configs)) {
        await buildIndex(configs[userId], (msg) => console.log(`[index-refresh] ${msg}`));
      }
    } catch (err) {
      console.error('[index-refresh] failed:', err);
    }
  }, 24 * 60 * 60 * 1000);
})();

bot.launch({ dropPendingUpdates: true });
console.log('Vault bot is running');

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
```

- [ ] **Step 2: Verify typecheck passes**

Run: `cd /Users/sskys/Mine/obsidian-clip-bot && bun run typecheck`
Expected: no errors

- [ ] **Step 3: Test locally**

Run: `cd /Users/sskys/Mine/obsidian-clip-bot && bun run dev`
Expected: Bot starts, vault index builds, logs show file count.

Test in Telegram:
1. Send a URL → should clip with `## Related` section
2. Send "내 프로젝트 목록" → should answer from vault
3. Send "토스 Server Developer (블록체인)\n이력서 및 경력기술서\n포트폴리오" → should run full research flow

- [ ] **Step 4: Commit**

```bash
git add src/index.ts
git commit -m "feat: rewrite index.ts with unified message handler and vault intelligence"
```

---

### Task 9: Deploy and verify

**Prerequisite:** All prior tasks committed successfully.

- [ ] **Step 1: Push to main**

```bash
git push origin main
```

- [ ] **Step 2: Deploy to Oracle Cloud**

```bash
ssh -i ~/Mine/oracle-cloud/ssh/oci_instance_key ubuntu@152.67.210.188 "cd ~/obsidian-clip-bot && git pull && pm2 restart clip-bot"
```

- [ ] **Step 3: Verify in Telegram**

Test the three flows:
1. Send a URL → clips with related notes
2. Send "내 크립토 전략 요약해줘" → vault Q&A answer
3. Send the full 토스 test case → research + vault search + generate

- [ ] **Step 4: Check logs**

```bash
ssh -i ~/Mine/oracle-cloud/ssh/oci_instance_key ubuntu@152.67.210.188 "pm2 logs clip-bot --lines 50"
```

Verify: index build completes on startup, intents classify correctly, no errors.
