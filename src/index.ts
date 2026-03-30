import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { Telegraf } from 'telegraf';
import { detect } from './sources/detector.ts';
import { extractTwitter } from './sources/twitter.ts';
import { extractYouTube } from './sources/youtube.ts';
import { extractWeb } from './sources/web.ts';
import { extractPdf, extractPdfBuffer } from './sources/pdf.ts';
import { clip, appendRelatedNotes } from './clipper.ts';
import { commitToGitHub, fetchFile, getGitConfig } from './git.ts';
import { research, generateApplication } from './researcher.ts';
import { classifyIntent, clearLastIntent, type Intent } from './intent.ts';
import { callClaude } from './claude.ts';
import { answerQuestion } from './answerer.ts';
import { buildIndex, getIndex, selectFiles, parseAndAddToIndex } from './vault-index.ts';
import type { GitConfig } from './git.ts';

// --- Parse job posting from extracted page content ---
const JOB_PARSE_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    company: { type: 'string' },
    job: { type: 'string' },
    requirements: { type: 'string' },
  },
  required: ['company', 'job', 'requirements'],
});

async function parseJobPosting(content: string): Promise<{ company: string; job: string; requirements: string }> {
  const truncated = content.substring(0, 8000);
  const result = await callClaude(
    `Extract from this job posting:\n- company: company name\n- job: position/role title\n- requirements: what the applicant needs to submit (이력서, 자소서, 포트폴리오, etc.). If not specified, write "이력서"\n\n${truncated}`,
    JOB_PARSE_SCHEMA,
    undefined,
    5,
  );
  return result.data;
}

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

bot.use((ctx, next) => {
  if (!ctx.from || !ALLOWED.has(ctx.from.id)) return;
  return next();
});

bot.start((ctx) => ctx.reply('Obsidian Vault Bot\n\nSend a URL to clip, or ask me anything about your vault.', { reply_markup: { remove_keyboard: true } }));

// Set bot commands (removes old /company from menu)
bot.telegram.setMyCommands([
  { command: 'cancel', description: 'Cancel current task' },
]);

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
      case 'pdf': extracted = await extractPdf(url!); break;
      case 'substack': case 'blog': case 'article':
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

    heartbeat.stop();

    const ghUrl = `https://github.com/${gitConfig.repo}/blob/main/${encodeURI(filepath)}`;
    const summary = note.koreanSummary || '';
    const replyText = [
      summary,
      '',
      `[[${note.filename}]]`,
      ghUrl,
    ].filter(Boolean).join('\n');

    await ctx.telegram.editMessageText(
      ctx.chat.id, statusMsg.message_id, undefined, replyText,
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
async function runResearchFlow(ctx: any, company: string, job: string, requirements: string) {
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
    // Phase 1 + 2 in parallel: research company AND search vault
    const sanitized = sanitizeFilename(company);
    const researchPath = `Area/Transition/research/${sanitized}_기업분석.md`;

    const researchPromise = (async () => {
      const existing = await fetchFile(researchPath, gitConfig).catch(() => null);
      if (existing) {
        const dateStr = parseFrontmatterDate(existing);
        if (dateStr && !isStale(dateStr)) {
          console.log(`[research] using cached research for ${company} (${dateStr})`);
          return existing;
        }
      }
      return doResearch(ctx, company, job, heartbeat, usage, gitConfig);
    })();

    const vaultPromise = (async () => {
      heartbeat.updateLabel(`"${company}" — Searching vault for relevant experience...`);
      const entries = await getIndex(gitConfig);
      const relevantQuery = `Find notes about the user's real projects, skills, experiences, and achievements that are relevant to applying for "${job}" at "${company}". Prioritize: project documentation, technical notes, personal experiences, MOCs, and portfolio content. Past company research (Area/Transition/research/) and clipped references (Resource/inbox/) may also be useful as context.`;
      const relevantPaths = await selectFiles(relevantQuery, entries, 8);

      const portfolioFiles: Array<{ path: string; content: string }> = [];
      let totalBytes = 0;
      for (const path of relevantPaths) {
        try {
          const content = await fetchFile(path, gitConfig);
          if (!content) continue;
          const bytes = new TextEncoder().encode(content).length;
          if (bytes > 50 * 1024) continue;
          if (totalBytes + bytes > 200 * 1024) break;
          totalBytes += bytes;
          portfolioFiles.push({ path, content });
        } catch { /* skip */ }
      }
      return portfolioFiles;
    })();

    const [researchContent, portfolioFiles] = await Promise.all([researchPromise, vaultPromise]);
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

    // Append references section to each file
    const refsSection = portfolioFiles.length > 0
      ? '\n\n## 참고 자료\n' + portfolioFiles.map(f => {
          const wikilink = f.path.replace(/\.md$/, '').split('/').pop()!;
          return `- [[${wikilink}]]`;
        }).join('\n') + '\n'
      : '';

    // Commit and send each file
    const committed: string[] = [];
    for (const file of output.files) {
      try {
        const content = file.content + refsSection;
        const filename = file.filename.replace(/[?/\\:*"<>|]/g, '').replace(/\s+/g, '_');
        const filepath = await commitToGitHub(filename, content, gitConfig, 'Area/Transition/applications');
        committed.push(filepath);
        const safeName = filepath.split('/').pop()!;
        await ctx.replyWithDocument({
          source: Buffer.from(content, 'utf-8'),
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
  const filepath = await commitToGitHub(filename, report.content, gitConfig, 'Area/Transition/research');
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

  // Classify intent (handles URL vs research detection)
  const intent = await classifyIntent(text, userId);
  console.log(`[intent] ${intent.type} (${intent.confidence}):`, JSON.stringify(intent));

  switch (intent.type) {
    case 'clip':
      await runClip(ctx, text);
      break;
    case 'question':
      await runQuestion(ctx, intent.query || text);
      break;
    case 'research': {
      // If message has a URL, extract the page to fill in missing fields
      const jobUrl = text.match(/https?:\/\/[^\s]+/)?.[0];
      if (jobUrl && (!intent.company || !intent.job || !intent.requirements)) {
        await ctx.reply('채용 공고 분석 중...');
        try {
          const extracted = await extractWeb(jobUrl);
          if (extracted.length > 100) {
            const parsed = await parseJobPosting(extracted);
            intent.company = intent.company || parsed.company;
            intent.job = intent.job || parsed.job;
            intent.requirements = intent.requirements || parsed.requirements;
          }
          if (!intent.job) {
            await ctx.reply('채용 공고를 자동으로 읽을 수 없습니다. 포지션명과 지원 요건을 직접 보내주세요.');
            return;
          }
        } catch (err) {
          console.error('[research] failed to extract job URL:', err);
          await ctx.reply('채용 공고를 자동으로 읽을 수 없습니다. 포지션명과 지원 요건을 직접 보내주세요.');
          return;
        }
      }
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
      console.log(`[research] ${intent.company} / ${intent.job} / ${intent.requirements}`);
      await runResearchFlow(ctx, intent.company, intent.job, intent.requirements);
      break;
    }
  }
});

// PDF file uploads
bot.on('document', async (ctx) => {
  const doc = ctx.message.document;
  if (!doc.file_name?.toLowerCase().endsWith('.pdf')) return;

  const gitConfig = getGitConfig(ctx.from.id);
  const taskKey = `pdf-${doc.file_id}`;
  if (activeTasks.has(taskKey)) {
    await ctx.reply('Already processing this PDF, please wait.');
    return;
  }
  activeTasks.add(taskKey);

  let heartbeat: ReturnType<typeof startHeartbeat> | undefined;
  try {
    console.log(`[clip] received PDF file: ${doc.file_name}`);
    const statusMsg = await ctx.reply('Clipping PDF...');
    heartbeat = startHeartbeat(ctx, ctx.chat.id, statusMsg.message_id, 'Clipping PDF...');

    const fileLink = await ctx.telegram.getFileLink(doc.file_id);
    const res = await fetch(fileLink.href);
    const buffer = Buffer.from(await res.arrayBuffer());
    const extracted = await extractPdfBuffer(buffer, doc.file_name);

    console.log(`[clip] extracted ${extracted.length} chars from PDF`);
    const note = await clip(doc.file_name || 'uploaded PDF', extracted, 'pdf', gitConfig);
    console.log(`[clip] got note: ${note.filename}`);

    heartbeat.updateLabel('Finding related notes...');
    try {
      const entries = await getIndex(gitConfig);
      const related = await selectFiles(note.content.substring(0, 2000), entries, 5);
      note.content = appendRelatedNotes(note.content, related);
    } catch (err) {
      console.error('Related notes search failed (non-fatal):', err);
    }

    const filepath = await commitToGitHub(note.filename, note.content, gitConfig);
    parseAndAddToIndex(gitConfig, filepath, note.content);
    heartbeat.stop();

    const ghUrl = `https://github.com/${gitConfig.repo}/blob/main/${encodeURI(filepath)}`;
    const summary = note.koreanSummary || '';
    const replyText = [summary, '', `[[${note.filename}]]`, ghUrl].filter(Boolean).join('\n');
    await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, replyText);
  } catch (err) {
    console.error('PDF clip failed:', err);
    await ctx.reply(`Failed: ${(err as Error).message}`);
  } finally {
    heartbeat?.stop();
    activeTasks.delete(taskKey);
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
