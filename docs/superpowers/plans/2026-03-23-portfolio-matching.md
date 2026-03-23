# Portfolio Matching & Application Generation — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend `/company` to read portfolio materials, match against company research + job requirements, and generate tailored application deliverables with humanized Korean output.

**Architecture:** Add `fetchFile`/`listFolder` to `src/git.ts` for vault reads. Modify `callClaude` in `src/researcher.ts` to support `maxTurns` param and return usage data. Add `generateApplication` function. Extend `src/index.ts` with Phase 0 cache check, Phase 2 requirements gathering, Phase 3 generation, Phase 4 redo flow.

**Tech Stack:** TypeScript, Bun, Telegraf, GitHub Contents API, Claude CLI

**Spec:** `docs/superpowers/specs/2026-03-22-portfolio-matching-design.md`

---

## File Structure

| File | Responsibility | Change Type |
|------|---------------|-------------|
| `src/git.ts` | GitHub Contents API read/write | Modify: add `encodePath`, `listFolder`, `fetchFile` |
| `src/researcher.ts` | Claude CLI invocation, prompt construction | Modify: `callClaude` signature, add `generateApplication`, `HUMANIZER_KO_RULES`, `APPLICATION_SCHEMA` |
| `src/index.ts` | Telegram bot, orchestration, state management | Modify: new state maps, `/cancel`, Phase 0-4 flow, text handler priority |
| `README.md` | Project documentation | Modify: add multi-user setup section |

---

### Task 1: Add `encodePath` and `fetchFile` to `src/git.ts`

**Files:**
- Modify: `src/git.ts`

- [ ] **Step 1: Add `encodePath` helper at top of file**

After the existing `GITHUB_TOKEN`/`GITHUB_REPO` declarations (lines 1-2), add:

```typescript
function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}
```

- [ ] **Step 2: Add `fetchFile` function**

After `encodePath`, add:

```typescript
export async function fetchFile(path: string): Promise<string | null> {
  const apiUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodePath(path)}`;
  const res = await fetch(apiUrl, {
    headers: {
      Authorization: `token ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github.raw',
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const err: any = await res.json().catch(() => ({}));
    throw new Error(`GitHub API error: ${res.status} — ${err.message || 'unknown'}`);
  }
  return await res.text();
}
```

- [ ] **Step 3: Test `fetchFile` manually**

Run: `bun -e "import { fetchFile } from './src/git.ts'; const r = await fetchFile('README.md'); console.log(r ? 'OK: ' + r.substring(0, 50) : 'null')"`

Expected: prints first 50 chars of README from the vault repo.

- [ ] **Step 4: Migrate `commitToGitHub` to use `encodePath`**

In the existing `commitToGitHub` function, change:
```typescript
    const apiUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodeURIComponent(filePath)}`;
```
To:
```typescript
    const apiUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodePath(filePath)}`;
```

This appears twice in the `while(true)` loop (once for the existence check, once for the PUT). Change both.

- [ ] **Step 5: Commit**

```bash
git add src/git.ts
git commit -m "feat: add encodePath, fetchFile, migrate commitToGitHub to encodePath"
```

---

### Task 2: Add `listFolder` to `src/git.ts`

**Files:**
- Modify: `src/git.ts`

- [ ] **Step 1: Add `listFolder` function**

After `fetchFile`, add:

```typescript
export async function listFolder(path: string): Promise<string[]> {
  const apiUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodePath(path)}`;
  const res = await fetch(apiUrl, {
    headers: { Authorization: `token ${GITHUB_TOKEN}` },
  });
  if (res.status === 404) return [];
  if (!res.ok) {
    const err: any = await res.json().catch(() => ({}));
    throw new Error(`GitHub API error: ${res.status} — ${err.message || 'unknown'}`);
  }
  const items: Array<{ path: string; type: string }> = await res.json();
  const files: string[] = [];
  for (const item of items) {
    if (item.type === 'file') {
      files.push(item.path);
    } else if (item.type === 'dir') {
      const nested = await listFolder(item.path);
      files.push(...nested);
    }
  }
  return files;
}
```

- [ ] **Step 2: Test `listFolder` manually**

Run: `bun -e "import { listFolder } from './src/git.ts'; const r = await listFolder('Resource/inbox'); console.log(r.length + ' files'); console.log(r.slice(0, 3))"`

Expected: prints file count and first 3 paths from `Resource/inbox/`.

- [ ] **Step 3: Commit**

```bash
git add src/git.ts
git commit -m "feat: add listFolder to git.ts for recursive directory listing"
```

---

### Task 3: Modify `callClaude` in `src/researcher.ts` — add `maxTurns` param and usage return

**Files:**
- Modify: `src/researcher.ts`

This is a breaking change to `callClaude`'s return type. All callers must be updated in the same commit.

- [ ] **Step 1: Add `ClaudeResult` interface and `PRICING` constant**

At the top of the file, after the existing `ResearchReport` interface (line 5), add:

```typescript
export interface ClaudeUsage {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

export interface ClaudeResult {
  data: any;
  usage: ClaudeUsage | null;
}
```

- [ ] **Step 2: Modify `callClaude` signature and implementation**

Change the function signature from:
```typescript
async function callClaude(
  prompt: string,
  schema: string,
  allowedTools?: string[],
): Promise<any> {
```

To:
```typescript
async function callClaude(
  prompt: string,
  schema: string,
  allowedTools?: string[],
  maxTurns: number = 50,
): Promise<ClaudeResult> {
```

Change the `--max-turns` line from:
```typescript
  args.push('--max-turns', '50');
```
To:
```typescript
  args.push('--max-turns', String(maxTurns));
```

Replace the return block (the `outer` parsing section) with:

```typescript
  const outer = JSON.parse(stdout);

  // Extract usage from Claude CLI JSON output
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

  // Extract structured data (same logic as before)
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
```

- [ ] **Step 3: Update `parseCompanyInput` to use `.data`**

Change:
```typescript
  return await callClaude(prompt, PARSE_SCHEMA);
```
To:
```typescript
  const result = await callClaude(prompt, PARSE_SCHEMA);
  return result.data;
```

- [ ] **Step 4: Update `research` to use `.data` and return usage**

Change the function signature to also return usage:
```typescript
export async function research(
  company: string,
  job: string,
  onProgress?: ProgressCallback,
): Promise<{ report: ResearchReport; usage: ClaudeUsage | null }> {
```

Change the `callClaude` call:
```typescript
  const result = await callClaude(
    prompt,
    REPORT_SCHEMA,
    ['WebSearch', 'WebFetch'],
  );
  const report: ResearchReport = result.data;
```

And change the return:
```typescript
  return { report, usage: result.usage };
```

- [ ] **Step 5: Update `src/index.ts` to handle new `research()` return type**

In `runResearch` function, change:
```typescript
    const report = await research(company, job, async (msg) => {
```
To:
```typescript
    const { report, usage: researchUsage } = await research(company, job, async (msg) => {
```

Update the completion message to include usage:
```typescript
    // After the heartbeat.stop() and editMessageText:
    let completionMsg = `"${company}" research complete!\n${filepath}`;
    if (researchUsage) {
      const inK = Math.round(researchUsage.input_tokens / 1000);
      const outK = Math.round(researchUsage.output_tokens / 1000);
      completionMsg += `\nTokens: ${inK}k in / ${outK}k out | ~$${researchUsage.cost_usd.toFixed(2)}`;
    }
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      completionMsg,
    );
```

- [ ] **Step 6: Verify existing flow still works**

Run: `bun run start` and send a test URL to the bot. Verify auto-clip still works.
Then send `/company test` and verify parsing still works (will fail at research since "test" isn't a real company, but parse should succeed).

- [ ] **Step 7: Commit**

```bash
git add src/researcher.ts src/index.ts
git commit -m "feat: add maxTurns param and usage tracking to callClaude"
```

---

### Task 4: Add `HUMANIZER_KO_RULES` constant to `src/researcher.ts`

**Files:**
- Modify: `src/researcher.ts`

- [ ] **Step 1: Add the humanizer rules constant**

After the `ClaudeResult` interface, add:

```typescript
const HUMANIZER_KO_RULES = `## 한국어 AI 글쓰기 패턴 제거 가이드

### 반드시 피해야 할 AI 패턴:
1. 과도한 중요성 부여: "핵심적인", "획기적인", "전환점", "이정표" 등 과장 금지
2. 홍보성 언어: "수려한", "빼어난", "매혹적인", "숨막히는" 등 광고 카피 금지
3. ~하며/~하고 피상적 분석: "기여하며", "상징하고" 연속 연결 금지
4. 모호한 출처: "전문가들은", "업계 관계자에 따르면" 등 구체적 출처 없는 인용 금지
5. ~적(的) 접미사 남발: "혁신적", "체계적", "효과적" 한 문장에 여러 개 금지
6. ~고 있다 진행형 남발: 모든 문장을 진행형으로 쓰지 말 것
7. AI 특유 어휘: "아울러", "나아가", "이를 통해", "도모하다", "촉진하다" 등 고빈도 AI 어휘 금지
8. 과도한 연결 표현: "이러한 점에서", "이러한 맥락에서", "한편" 매 문장 시작 금지
9. 과도한 한자어: "도모하다", "기하다", "수립하다", "강구하다" 등 관료적 한자어 금지
10. 부정 병렬구조: "~에 그치지 않고", "~뿐만 아니라" 과도 사용 금지
11. 3의 법칙 남발: 아이디어를 무조건 3개씩 묶지 말 것
12. 채움 표현: "이 목표를 달성하기 위해서는" → "이루려면", "현 시점에서 볼 때" → "지금"
13. 과도한 헤징: "~일 수도 있다는 점에서 일정 부분 긍정적" 같은 약화 금지
14. 막연한 긍정적 결론: "밝은 미래가 기대된다", "흥미진진한 여정" 금지
15. 볼드체 남발: 키워드를 기계적으로 볼드 처리 금지
16. 이모지 금지
17. 챗봇 표현: "도움이 되셨으면", "궁금한 점이 있으시면" 금지
18. 유의어 순환: 같은 대상을 계속 다른 말로 바꿔 부르지 말 것

### 글쓰기 원칙:
- 의견을 가져라: 중립적 나열 대신 판단을 담아라
- 리듬을 바꿔라: 짧은 문장과 긴 문장을 섞어라
- "나"를 써라: 1인칭이 비전문적인 게 아니다
- 구체적 사실을 써라: 막연한 주장 대신 숫자와 사례
- 감정을 구체적으로: "우려된다"가 아니라 구체적 상황 묘사
- 사용자의 기존 자기소개서가 있다면 그 문체와 톤을 따라라`;
```

- [ ] **Step 2: Commit**

```bash
git add src/researcher.ts
git commit -m "feat: add HUMANIZER_KO_RULES constant for Korean anti-AI patterns"
```

---

### Task 5: Add `APPLICATION_SCHEMA` and `generateApplication` to `src/researcher.ts`

**Files:**
- Modify: `src/researcher.ts`

- [ ] **Step 1: Add `ApplicationOutput` interface and `APPLICATION_SCHEMA`**

After `HUMANIZER_KO_RULES`, add:

```typescript
export interface ApplicationFile {
  filename: string;
  content: string;
  type: string;
}

export interface ApplicationOutput {
  files: ApplicationFile[];
  summary: string;
}

const APPLICATION_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          filename: { type: 'string' },
          content: { type: 'string' },
          type: { type: 'string' },
        },
        required: ['filename', 'content', 'type'],
      },
    },
    summary: { type: 'string' },
  },
  required: ['files', 'summary'],
});
```

- [ ] **Step 2: Add `generateApplication` function**

After `APPLICATION_SCHEMA`, add:

```typescript
export async function generateApplication(
  company: string,
  job: string,
  requirements: string,
  researchContent: string,
  portfolioFiles: Array<{ path: string; content: string }>,
  onProgress?: ProgressCallback,
): Promise<{ output: ApplicationOutput; usage: ClaudeUsage | null }> {
  await onProgress?.('Generating application materials...');

  const today = new Date().toISOString().split('T')[0];

  const portfolioSection = portfolioFiles.length > 0
    ? portfolioFiles.map(f => `### ${f.path}\n\n${f.content}`).join('\n\n---\n\n')
    : '(포트폴리오 파일 없음)';

  const prompt = `당신은 취업 지원서 작성 전문가입니다. 아래 자료를 바탕으로 맞춤형 지원 서류를 작성하세요.

## 지원 정보
- 기업: ${company}
- 직무: ${job}
- 지원 요건: ${requirements}
- 작성 날짜: ${today}

## 기업 분석 보고서

${researchContent}

## 포트폴리오 자료

${portfolioSection}

## 작성 지침

1. 지원 요건을 분석하여 필요한 서류를 각각 별도 파일로 작성하세요.
2. 각 서류는 포트폴리오의 실제 경험과 기업 분석을 교차 참조하여 작성하세요.
3. 포트폴리오에 관련 경험이 없는 항목은 솔직하게 다른 강점으로 연결하세요.
4. 글자 수 제한이 명시된 경우 반드시 지키세요.
5. 갭 분석: 기업이 원하는 역량 vs 포트폴리오에서 드러나는 역량을 비교하여, 강조할 점과 보완할 점을 summary에 포함하세요.

## 반드시 지킬 것: AI 글쓰기 패턴 제거

${HUMANIZER_KO_RULES}

## 출력 형식

각 파일의 frontmatter:
\`\`\`
---
date: ${today}
source: company-application
tags:
  - source/application
  - status/draft
  - company/${company.replace(/\s+/g, '_')}
---
\`\`\`

filename은 "${company}_<항목명>" 형태 (Underscore_Separated, .md 제외).
summary에는 갭 분석 요약 + 각 파일 설명을 포함하세요.`;

  const result = await callClaude(prompt, APPLICATION_SCHEMA, undefined, 10);
  const output: ApplicationOutput = result.data;

  if (!output.files || !Array.isArray(output.files) || output.files.length === 0) {
    throw new Error('Application generation returned no files');
  }

  for (const file of output.files) {
    if (!file.filename?.trim()) {
      file.filename = `${company}_지원서류_${output.files.indexOf(file) + 1}`;
    }
  }

  return { output, usage: result.usage };
}
```

- [ ] **Step 3: Add `redoSingleFile` function for Phase 4**

After `generateApplication`, add:

```typescript
const SINGLE_FILE_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    filename: { type: 'string' },
    content: { type: 'string' },
    type: { type: 'string' },
  },
  required: ['filename', 'content', 'type'],
});

export async function redoSingleFile(
  company: string,
  job: string,
  requirements: string,
  researchContent: string,
  portfolioFiles: Array<{ path: string; content: string }>,
  fileToRedo: ApplicationFile,
): Promise<{ file: ApplicationFile; usage: ClaudeUsage | null }> {
  const today = new Date().toISOString().split('T')[0];

  const portfolioSection = portfolioFiles.length > 0
    ? portfolioFiles.map(f => `### ${f.path}\n\n${f.content}`).join('\n\n---\n\n')
    : '(포트폴리오 파일 없음)';

  const prompt = `당신은 취업 지원서 작성 전문가입니다. 아래 자료를 바탕으로 하나의 지원 서류를 다시 작성하세요.

## 지원 정보
- 기업: ${company}
- 직무: ${job}
- 지원 요건: ${requirements}
- 작성 날짜: ${today}

## 기업 분석 보고서

${researchContent}

## 포트폴리오 자료

${portfolioSection}

## 다시 작성할 항목
- 파일명: ${fileToRedo.filename}
- 유형: ${fileToRedo.type}

### 이전 버전:
${fileToRedo.content}

## 지침
이전 버전과 다른 접근으로 더 나은 버전을 작성하세요. 같은 내용을 반복하지 마세요.

## 반드시 지킬 것: AI 글쓰기 패턴 제거

${HUMANIZER_KO_RULES}

## 출력 형식
frontmatter:
\`\`\`
---
date: ${today}
source: company-application
tags:
  - source/application
  - status/draft
  - company/${company.replace(/\s+/g, '_')}
---
\`\`\`

filename은 "${fileToRedo.filename}" 그대로 사용.`;

  const result = await callClaude(prompt, SINGLE_FILE_SCHEMA, undefined, 10);
  const file: ApplicationFile = result.data;

  if (!file.filename?.trim()) {
    file.filename = fileToRedo.filename;
  }

  return { file, usage: result.usage };
}
```

- [ ] **Step 4: Commit**

```bash
git add src/researcher.ts
git commit -m "feat: add generateApplication and redoSingleFile with humanizer-ko"
```

---

### Task 6: Add `/cancel` command and state maps to `src/index.ts`

**Files:**
- Modify: `src/index.ts`

- [ ] **Step 1: Add new imports**

Change:
```typescript
import { research, parseCompanyInput } from './researcher.ts';
```
To:
```typescript
import { research, parseCompanyInput, generateApplication, redoSingleFile } from './researcher.ts';
import type { ApplicationFile, ClaudeUsage } from './researcher.ts';
```

Change:
```typescript
import { commitToGitHub } from './git.ts';
```
To:
```typescript
import { commitToGitHub, fetchFile, listFolder } from './git.ts';
```

- [ ] **Step 2: Add new state maps and interfaces**

After the existing `awaitingJob` declaration, add:

```typescript
interface UsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

interface ApplicationState {
  company: string;
  job: string;
  researchContent: string;
  requirements?: string;
  portfolioFiles?: Array<{ path: string; content: string }>;
  generatedFiles?: ApplicationFile[];
  usage: UsageAccumulator;
}

const awaitingRequirements = new Map<number, ApplicationState>();
const awaitingRedo = new Map<number, ApplicationState>();
```

- [ ] **Step 3: Add `/cancel` command**

Before the existing `/company` command handler, add:

```typescript
bot.command('cancel', async (ctx) => {
  const userId = ctx.from.id;
  awaitingRequirements.delete(userId);
  awaitingRedo.delete(userId);
  awaitingJob.delete(userId);
  await ctx.reply('Cancelled.');
});
```

- [ ] **Step 4: Update `/start` message**

Change:
```typescript
bot.start((ctx) => ctx.reply(
  'Obsidian Clip Bot\n\nSend a URL to auto-clip.\n/company — Company research report',
  Markup.keyboard([['/company']]).resize(),
));
```
To:
```typescript
bot.start((ctx) => ctx.reply(
  'Obsidian Clip Bot\n\nSend a URL to auto-clip.\n/company — Company research + application prep\n/cancel — Cancel current flow',
  Markup.keyboard([['/company', '/cancel']]).resize(),
));
```

- [ ] **Step 5: Commit**

```bash
git add src/index.ts
git commit -m "feat: add /cancel command, state maps, updated imports"
```

---

### Task 7: Add Phase 0 cache check and Phase 2 transition to `/company` flow

**Files:**
- Modify: `src/index.ts`

- [ ] **Step 1: Add helper to sanitize company name for filename matching**

After the state maps, add:

```typescript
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
  const diffMs = now.getTime() - date.getTime();
  return diffMs > maxDays * 24 * 60 * 60 * 1000;
}

function formatUsage(usage: UsageAccumulator): string {
  const inK = Math.round(usage.inputTokens / 1000);
  const outK = Math.round(usage.outputTokens / 1000);
  return `Tokens: ${inK}k in / ${outK}k out | ~$${usage.costUsd.toFixed(2)}`;
}
```

- [ ] **Step 2: Modify `/company` command to clear states and add Phase 0**

Replace the entire `bot.command('company', ...)` handler with:

```typescript
bot.command('company', async (ctx) => {
  const userId = ctx.from.id;

  // Clear any existing awaiting states
  awaitingRequirements.delete(userId);
  awaitingRedo.delete(userId);
  awaitingJob.delete(userId);

  const input = ctx.message.text.replace(/^\/company\s*/, '').trim();
  if (!input) {
    const running = [...activeTasks]
      .filter(k => k.startsWith('research-') || k.startsWith('generate-'))
      .map(k => `• ${k}`);
    const status = running.length
      ? `Running tasks:\n${running.join('\n')}\n\n`
      : '';
    await ctx.reply(`${status}Usage: /company <company name or company + position>`);
    return;
  }

  await ctx.reply('Parsing input...');
  try {
    const parsed = await parseCompanyInput(input);
    console.log(`[company] parsed: company="${parsed.company}" job="${parsed.job}" has_job=${parsed.has_job}`);

    if (parsed.has_job && parsed.job) {
      await startCompanyFlow(ctx, parsed.company, parsed.job);
    } else {
      awaitingJob.set(userId, parsed.company);
      await ctx.reply(`"${parsed.company}" — what position are you applying for?`);
    }
  } catch (err) {
    console.error('Parse failed:', err);
    await ctx.reply(`Failed to parse input: ${(err as Error).message}`);
  }
});
```

- [ ] **Step 3: Add `startCompanyFlow` function with Phase 0 check**

After the `/company` handler, add:

```typescript
async function startCompanyFlow(ctx: any, company: string, job: string) {
  const sanitized = sanitizeFilename(company);
  const researchPath = `Resource/inbox/${sanitized}_기업분석.md`;

  // Phase 0: check for existing research
  try {
    const existing = await fetchFile(researchPath);
    if (existing) {
      const dateStr = parseFrontmatterDate(existing);
      if (dateStr && !isStale(dateStr)) {
        console.log(`[company] using cached research for ${company} (${dateStr})`);
        awaitingRequirements.set(ctx.from.id, {
          company, job,
          researchContent: existing,
          usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        });
        await ctx.reply(`Found existing research for "${company}" (${dateStr}).\n\nWhat are the application requirements?`);
        return;
      }
      console.log(`[company] research for ${company} is stale (${dateStr}), re-running`);
    }
  } catch (err) {
    console.error('Phase 0 check failed, proceeding to research:', err);
  }

  // Phase 1: run research
  await runResearch(ctx, company, job);
}
```

- [ ] **Step 4: Modify `runResearch` to transition to Phase 2 after completion**

At the end of the `try` block in `runResearch`, after the existing `editMessageText` call, add:

```typescript
    // Phase 2 transition: store state and prompt for requirements
    awaitingRequirements.set(ctx.from.id, {
      company, job,
      researchContent: report.content,
      usage: {
        inputTokens: researchUsage?.input_tokens ?? 0,
        outputTokens: researchUsage?.output_tokens ?? 0,
        costUsd: researchUsage?.cost_usd ?? 0,
      },
    });
    await ctx.reply('What are the application requirements?\n\n(예: 자기소개서 3문항, 포트폴리오, 면접 준비 등)');
```

- [ ] **Step 5: Update `awaitingJob` handler to use `startCompanyFlow`**

In the text handler, change:
```typescript
    await runResearch(ctx, company, job);
```
To:
```typescript
    await startCompanyFlow(ctx, company, job);
```

- [ ] **Step 6: Commit**

```bash
git add src/index.ts
git commit -m "feat: add Phase 0 cache check and Phase 2 requirements transition"
```

---

### Task 8: Add `runGeneration` (Phase 3) to `src/index.ts`

**Files:**
- Modify: `src/index.ts`

- [ ] **Step 1: Add portfolio fetching helper**

After `formatUsage`, add:

```typescript
const PORTFOLIO_PATH = 'Project/Resume';
const MAX_PORTFOLIO_FILES = 20;
const MAX_PORTFOLIO_BYTES = 200 * 1024;
const MAX_FILE_BYTES = 50 * 1024;

async function fetchPortfolio(): Promise<{ files: Array<{ path: string; content: string }>; warnings: string[] }> {
  const warnings: string[] = [];
  const filePaths = await listFolder(PORTFOLIO_PATH);

  if (filePaths.length === 0) {
    warnings.push('No portfolio files found in Project/Resume/. Generating with research only.');
    return { files: [], warnings };
  }

  const files: Array<{ path: string; content: string }> = [];
  let totalBytes = 0;

  const toFetch = filePaths.slice(0, MAX_PORTFOLIO_FILES);
  if (filePaths.length > MAX_PORTFOLIO_FILES) {
    warnings.push(`Portfolio has ${filePaths.length} files, using first ${MAX_PORTFOLIO_FILES}.`);
  }

  for (const fp of toFetch) {
    try {
      const content = await fetchFile(fp);
      if (!content) continue;
      const bytes = new TextEncoder().encode(content).length;
      if (bytes > MAX_FILE_BYTES) {
        warnings.push(`Skipped ${fp} (${Math.round(bytes / 1024)}KB > 50KB limit)`);
        continue;
      }
      if (totalBytes + bytes > MAX_PORTFOLIO_BYTES) {
        warnings.push(`Reached 200KB limit, skipped remaining files starting from ${fp}`);
        break;
      }
      totalBytes += bytes;
      files.push({ path: fp, content });
    } catch (err) {
      warnings.push(`Failed to read ${fp}: ${(err as Error).message}`);
    }
  }

  return { files, warnings };
}
```

- [ ] **Step 2: Add `runGeneration` function**

After `fetchPortfolio`, add:

```typescript
async function runGeneration(ctx: any, state: ApplicationState) {
  const taskKey = `generate-${state.company.toLowerCase()}`;

  if (activeTasks.has(taskKey)) {
    await ctx.reply(`Already generating for "${state.company}", please wait.`);
    return;
  }
  activeTasks.add(taskKey);

  const statusMsg = await ctx.reply(`"${state.company}" × "${state.job}" — generating application materials...`);
  const heartbeat = startHeartbeat(
    ctx, ctx.chat.id, statusMsg.message_id,
    `"${state.company}" × "${state.job}" — Generating...`,
  );

  try {
    // Fetch portfolio
    const { files: portfolioFiles, warnings } = await fetchPortfolio();
    if (warnings.length > 0) {
      await ctx.reply(warnings.join('\n'));
    }
    state.portfolioFiles = portfolioFiles;

    // Generate application materials
    const { output, usage } = await generateApplication(
      state.company,
      state.job,
      state.requirements!,
      state.researchContent,
      portfolioFiles,
    );

    // Accumulate usage
    if (usage) {
      state.usage.inputTokens += usage.input_tokens;
      state.usage.outputTokens += usage.output_tokens;
      state.usage.costUsd += usage.cost_usd;
    }

    // Commit and send each file
    const committed: string[] = [];
    const failed: string[] = [];

    for (const file of output.files) {
      try {
        const filename = file.filename.replace(/[?/\\:*"<>|]/g, '').replace(/\s+/g, '_');
        const filepath = await commitToGitHub(filename, file.content);
        committed.push(filepath);

        const safeName = filepath.split('/').pop()!;
        await ctx.replyWithDocument({
          source: Buffer.from(file.content, 'utf-8'),
          filename: safeName,
        });
      } catch (err) {
        console.error(`Failed to commit ${file.filename}:`, err);
        failed.push(file.filename);
      }
    }

    // Summary message
    heartbeat.stop();
    const fileList = output.files
      .map((f, i) => `${i + 1}. ${f.filename} (${f.type})`)
      .join('\n');

    let summaryMsg = `Generated ${committed.length} files for "${state.company}":\n${fileList}`;
    if (failed.length > 0) {
      summaryMsg += `\n\nFailed to commit: ${failed.join(', ')}`;
    }
    if (usage) {
      const genUsage = `Tokens: ${Math.round(usage.input_tokens / 1000)}k in / ${Math.round(usage.output_tokens / 1000)}k out | ~$${usage.cost_usd.toFixed(2)}`;
      summaryMsg += `\n${genUsage}`;
      summaryMsg += `\nTotal: ${formatUsage(state.usage)}`;
    }
    summaryMsg += `\n\n${output.summary}`;

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      summaryMsg,
    );

    // Phase 4: enter redo mode
    state.generatedFiles = output.files;
    awaitingRedo.set(ctx.from.id, state);
    await ctx.reply('Reply with a number to redo a file, or /cancel to finish.');

  } catch (err) {
    console.error('Generation failed:', err);
    await ctx.reply(`Generation failed: ${(err as Error).message}`);
  } finally {
    heartbeat.stop();
    activeTasks.delete(taskKey);
  }
}
```

- [ ] **Step 3: Commit**

```bash
git add src/index.ts
git commit -m "feat: add runGeneration with portfolio fetching and Phase 3 flow"
```

---

### Task 9: Extend text handler with redo and requirements priority

**Files:**
- Modify: `src/index.ts`

- [ ] **Step 1: Replace the existing `bot.on('text')` handler**

Replace the entire `bot.on('text', ...)` handler with:

```typescript
bot.on('text', async (ctx) => {
  const text = ctx.message.text;
  if (text.startsWith('/')) return;

  const userId = ctx.from.id;

  // 1. Redo check
  const redoState = awaitingRedo.get(userId);
  if (redoState) {
    const num = parseInt(text.trim());
    if (!isNaN(num) && redoState.generatedFiles && num >= 1 && num <= redoState.generatedFiles.length) {
      const fileToRedo = redoState.generatedFiles[num - 1];
      await ctx.reply(`Redoing "${fileToRedo.filename}"...`);
      try {
        const { file: newFile, usage } = await redoSingleFile(
          redoState.company,
          redoState.job,
          redoState.requirements!,
          redoState.researchContent,
          redoState.portfolioFiles ?? [],
          fileToRedo,
        );

        // Accumulate usage
        if (usage) {
          redoState.usage.inputTokens += usage.input_tokens;
          redoState.usage.outputTokens += usage.output_tokens;
          redoState.usage.costUsd += usage.cost_usd;
        }

        // Commit and send
        const filename = newFile.filename.replace(/[?/\\:*"<>|]/g, '').replace(/\s+/g, '_');
        const filepath = await commitToGitHub(filename, newFile.content);
        const safeName = filepath.split('/').pop()!;
        await ctx.replyWithDocument({
          source: Buffer.from(newFile.content, 'utf-8'),
          filename: safeName,
        });

        // Update generatedFiles with new version
        redoState.generatedFiles[num - 1] = newFile;

        let msg = `Redone: ${newFile.filename}`;
        if (usage) {
          msg += `\nTokens: ${Math.round(usage.input_tokens / 1000)}k in / ${Math.round(usage.output_tokens / 1000)}k out | ~$${usage.cost_usd.toFixed(2)}`;
          msg += `\nTotal: ${formatUsage(redoState.usage)}`;
        }
        await ctx.reply(msg);
        await ctx.reply('Reply with a number to redo another file, or /cancel to finish.');
      } catch (err) {
        console.error('Redo failed:', err);
        await ctx.reply(`Redo failed: ${(err as Error).message}`);
        await ctx.reply('Reply with a number to redo another file, or /cancel to finish.');
      }
    } else {
      awaitingRedo.delete(userId);
      await ctx.reply('Redo cancelled.');
    }
    return;
  }

  // 2. Requirements input
  const reqState = awaitingRequirements.get(userId);
  if (reqState) {
    reqState.requirements = text.trim();
    awaitingRequirements.delete(userId);
    await runGeneration(ctx, reqState);
    return;
  }

  // 3. Job title for company research (existing)
  const company = awaitingJob.get(userId);
  if (company) {
    awaitingJob.delete(userId);
    const job = text.trim();
    if (!job) {
      await ctx.reply('Please enter a job title.');
      return;
    }
    await startCompanyFlow(ctx, company, job);
    return;
  }

  // 4. Auto-clip if URL (existing)
  if (/https?:\/\/[^\s]+/.test(text)) {
    await runClip(ctx, text);
  }
});
```

- [ ] **Step 2: Verify nothing breaks**

Run: `bun run typecheck`

Expected: no type errors.

- [ ] **Step 3: Commit**

```bash
git add src/index.ts
git commit -m "feat: extend text handler with redo and requirements priority"
```

---

### Task 10: Update README with multi-user setup docs

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Read current README**

Read `README.md` to understand existing structure.

- [ ] **Step 2: Add multi-user setup section**

Add a "Setup" or "Getting Started" section:

```markdown
## Setup

1. Clone the repo
2. Copy `.env.example` to `.env` and fill in:
   - `TELEGRAM_BOT_TOKEN` — from @BotFather
   - `ALLOWED_USER_ID` — your Telegram user ID (comma-separated for multiple)
   - `CLAUDE_CODE_OAUTH_TOKEN` — Claude CLI auth token
   - `GITHUB_TOKEN` — fine-grained PAT with Contents read/write
   - `GITHUB_REPO` — `owner/repo` format
3. Create `Project/Resume/` in your Obsidian vault with portfolio materials
4. `bun install && bun run start`

### Deploy with pm2

```bash
pm2 start "bun run start" --name clip-bot
```
```

- [ ] **Step 3: Commit**

```bash
git add README.md
git commit -m "docs: add multi-user setup instructions"
```

---

### Task 11: End-to-end manual testing

**Files:** None (testing only)

- [ ] **Step 1: Start the bot locally**

Run: `bun run dev`

- [ ] **Step 2: Test existing clip flow**

Send a URL to the bot. Verify it auto-clips as before.

- [ ] **Step 3: Test `/cancel` command**

Send `/cancel`. Verify it replies "Cancelled."

- [ ] **Step 4: Test `/company` with fresh company**

Send `/company TestCompany Software Engineer`. Verify:
- Phase 0 check (should be 404)
- Phase 1 research runs with heartbeat
- Research report sent as attachment
- Usage shown in completion message
- Bot asks "What are the application requirements?"

- [ ] **Step 5: Test Phase 2 → Phase 3**

Reply with requirements text. Verify:
- Portfolio files fetched (or warning if empty)
- Generation runs with heartbeat
- Files sent as attachments
- Summary with token/cost shown
- Redo prompt shown

- [ ] **Step 6: Test Phase 4 redo**

Reply with "1" to redo first file. Verify file is regenerated.
Then send "done" to verify "Redo cancelled." response.

- [ ] **Step 7: Test cached research**

Send `/company TestCompany Software Engineer` again. Verify Phase 0 finds cached research and skips to Phase 2.

- [ ] **Step 8: Test `/company` clears old state**

Start a `/company` flow, get to Phase 2, then send `/company AnotherCompany Designer`. Verify old state is cleared and new flow starts.
