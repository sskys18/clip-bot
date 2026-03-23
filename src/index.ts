import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { Markup, Telegraf } from 'telegraf';
import { detect } from './sources/detector.ts';
import { extractTwitter } from './sources/twitter.ts';
import { extractYouTube } from './sources/youtube.ts';
import { extractWeb } from './sources/web.ts';
import { clip } from './clipper.ts';
import { commitToGitHub, commitFile, fetchFile, listFolder, getGitConfig } from './git.ts';
import type { GitConfig } from './git.ts';
import { research, parseCompanyInput, generateApplication, redoSingleFile } from './researcher.ts';
import type { ApplicationFile, ClaudeUsage } from './researcher.ts';

// --- Startup validation ---
function validateStartup() {
  const required = ['TELEGRAM_BOT_TOKEN', 'ALLOWED_USER_ID', 'CLAUDE_CODE_OAUTH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_REPO'];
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

bot.start((ctx) => ctx.reply(
  'Obsidian Clip Bot\n\nSend a URL to auto-clip.\n/company — Company research + application prep\n/cancel — Cancel current flow',
  Markup.keyboard([['/company', '/cancel']]).resize(),
));

// --- State ---
const activeTasks = new Set<string>();
const awaitingJob = new Map<number, string>(); // userId → company name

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
  gitConfig: GitConfig;
}

const awaitingRequirements = new Map<number, ApplicationState>();
const awaitingRedo = new Map<number, ApplicationState>();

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

// --- Heartbeat helper ---
function startHeartbeat(
  ctx: any,
  chatId: number,
  messageId: number,
  label: string,
) {
  const start = Date.now();
  let currentLabel = label;

  const interval = setInterval(async () => {
    const elapsed = Math.round((Date.now() - start) / 1000);
    try {
      await ctx.telegram.editMessageText(
        chatId,
        messageId,
        undefined,
        `${currentLabel} (${elapsed}s)`,
      );
    } catch { /* Telegram errors if text unchanged */ }
  }, 10_000);

  return {
    stop: () => clearInterval(interval),
    updateLabel: (newLabel: string) => { currentLabel = newLabel; },
  };
}

// --- Clip helper ---
async function runClip(ctx: any, text: string) {
  const gitConfig = getGitConfig(ctx.from.id);
  const urlMatch = text.match(/https?:\/\/[^\s]+/);
  const url = urlMatch?.[0];
  const taskKey = url || text.substring(0, 80);

  if (activeTasks.has(taskKey)) {
    await ctx.reply('Already clipping this URL, please wait.');
    return;
  }
  activeTasks.add(taskKey);

  let heartbeat: ReturnType<typeof startHeartbeat> | undefined;

  try {
    console.log(`[clip] received: ${url || text.substring(0, 50)}`);
    const statusMsg = await ctx.reply('Clipping...');
    heartbeat = startHeartbeat(ctx, ctx.chat.id, statusMsg.message_id, 'Clipping...');

    // 1. Detect source type
    const sourceType = detect(url || text);
    console.log(`[clip] source type: ${sourceType}`);

    // 2. Extract content
    let extracted = '';
    switch (sourceType) {
      case 'twitter':
        extracted = await extractTwitter(url!);
        break;
      case 'youtube':
        extracted = await extractYouTube(url!);
        break;
      case 'substack':
      case 'blog':
      case 'article':
      case 'pdf':
        extracted = await extractWeb(url!);
        break;
      case 'note':
      default:
        extracted = text;
        break;
    }

    console.log(`[clip] extracted ${extracted.length} chars`);

    // 3. Generate markdown via Claude
    console.log('[clip] calling claude...');
    const note = await clip(url || 'plain text', extracted, sourceType, gitConfig);
    console.log(`[clip] got note: ${note.filename}`);

    // 4. Commit to GitHub
    const filepath = await commitToGitHub(note.filename, note.content, gitConfig);

    // 5. Send .md file as document
    const safeName = filepath.split('/').pop()!;
    await ctx.replyWithDocument({
      source: Buffer.from(note.content, 'utf-8'),
      filename: safeName,
    });

    // 6. Confirm
    heartbeat.stop();
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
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

// --- /cancel command ---
bot.command('cancel', async (ctx) => {
  const userId = ctx.from.id;
  awaitingRequirements.delete(userId);
  awaitingRedo.delete(userId);
  awaitingJob.delete(userId);
  await ctx.reply('Cancelled.');
});

// --- /company command ---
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

// --- Company flow (Phase 0: cache check) ---
async function startCompanyFlow(ctx: any, company: string, job: string) {
  const gitConfig = getGitConfig(ctx.from.id);
  const sanitized = sanitizeFilename(company);
  const researchPath = `Resource/inbox/${sanitized}_기업분석.md`;

  // Phase 0: check for existing research
  try {
    const existing = await fetchFile(researchPath, gitConfig);
    if (existing) {
      const dateStr = parseFrontmatterDate(existing);
      if (dateStr && !isStale(dateStr)) {
        console.log(`[company] using cached research for ${company} (${dateStr})`);
        awaitingRequirements.set(ctx.from.id, {
          company, job,
          researchContent: existing,
          usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
          gitConfig,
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

// --- Research helper ---
async function runResearch(ctx: any, company: string, job: string) {
  const gitConfig = getGitConfig(ctx.from.id);
  const taskKey = `research-${company.toLowerCase()}`;

  if (activeTasks.has(taskKey)) {
    await ctx.reply(`Already researching "${company}", please wait.`);
    return;
  }
  activeTasks.add(taskKey);

  const statusMsg = await ctx.reply(`"${company}" × "${job}" — starting research...`);
  const heartbeat = startHeartbeat(
    ctx, ctx.chat.id, statusMsg.message_id,
    `"${company}" × "${job}" — Researching...`,
  );

  try {
    const { report, usage: researchUsage } = await research(company, job, async (msg) => {
      const label = `"${company}" × "${job}" — ${msg}`;
      heartbeat.updateLabel(label);
      try {
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          statusMsg.message_id,
          undefined,
          label,
        );
      } catch { /* ignore edit errors */ }
    });

    const filename = report.filename.replace(/[?/\\:*"<>|]/g, '').replace(/\s+/g, '_');

    // Commit to GitHub vault
    const filepath = await commitToGitHub(filename, report.content, gitConfig);
    console.log(`[research] committed to ${filepath}`);

    const safeName = filepath.split('/').pop()!;
    await ctx.replyWithDocument({
      source: Buffer.from(report.content, 'utf-8'),
      filename: safeName,
    });

    heartbeat.stop();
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

    // Phase 2 transition: store state and prompt for requirements
    awaitingRequirements.set(ctx.from.id, {
      company, job,
      researchContent: report.content,
      usage: {
        inputTokens: researchUsage?.input_tokens ?? 0,
        outputTokens: researchUsage?.output_tokens ?? 0,
        costUsd: researchUsage?.cost_usd ?? 0,
      },
      gitConfig,
    });
    await ctx.reply('What are the application requirements?\n\n(예: 자기소개서 3문항, 포트폴리오, 면접 준비 등)');
  } catch (err) {
    console.error('Research failed:', err);
    await ctx.reply(`Failed: ${(err as Error).message}`);
  } finally {
    heartbeat.stop();
    activeTasks.delete(taskKey);
  }
}

// --- Portfolio fetching ---
const PORTFOLIO_PATH = 'Project/Resume';
const MAX_PORTFOLIO_FILES = 20;
const MAX_PORTFOLIO_BYTES = 200 * 1024;
const MAX_FILE_BYTES = 50 * 1024;

async function fetchPortfolio(gitConfig: GitConfig): Promise<{ files: Array<{ path: string; content: string }>; warnings: string[] }> {
  const warnings: string[] = [];
  const filePaths = await listFolder(PORTFOLIO_PATH, gitConfig);

  if (filePaths.length === 0) {
    // Auto-scaffold portfolio folder with templates
    console.log('[portfolio] Project/Resume/ not found, creating templates...');
    try {
      await commitFile('Project/Resume/experience.md', `# 경력 및 경험\n\n<!-- 여기에 경력, 인턴십, 프로젝트 경험을 작성하세요 -->\n`, 'scaffold: create Project/Resume/experience.md', gitConfig);
      await commitFile('Project/Resume/skills.md', `# 기술 스택 및 역량\n\n<!-- 여기에 기술 스택, 자격증, 역량을 작성하세요 -->\n`, 'scaffold: create Project/Resume/skills.md', gitConfig);
      await commitFile('Project/Resume/projects.md', `# 프로젝트\n\n<!-- 여기에 프로젝트 설명, 기술 스택, 성과를 작성하세요 -->\n`, 'scaffold: create Project/Resume/projects.md', gitConfig);
      await commitFile('Project/Resume/stories.md', `# 자기소개서 소재\n\n<!-- 여기에 팀워크, 도전, 동기부여 등의 이야기 소재를 작성하세요 -->\n`, 'scaffold: create Project/Resume/stories.md', gitConfig);
      warnings.push('Created Project/Resume/ templates in your vault. Fill them in for better results!\nFiles: experience.md, skills.md, projects.md, stories.md');
    } catch (err) {
      console.error('[portfolio] Failed to scaffold:', err);
    }
    warnings.push('No portfolio content yet. Generating with research only.');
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
      const content = await fetchFile(fp, gitConfig);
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

// --- Generation helper ---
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
    const { files: portfolioFiles, warnings } = await fetchPortfolio(state.gitConfig);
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
        const filepath = await commitToGitHub(filename, file.content, state.gitConfig);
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

// --- Text handler ---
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
        const filepath = await commitToGitHub(filename, newFile.content, redoState.gitConfig);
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

// Forwarded media with captions (photos, videos, documents, etc.)
bot.on('message', async (ctx) => {
  const caption = 'caption' in ctx.message ? (ctx.message as any).caption : undefined;
  if (!caption) return;
  if (/https?:\/\/[^\s]+/.test(caption)) {
    await runClip(ctx, caption);
  }
});

bot.catch((err) => console.error('Bot error:', err));

bot.launch({ dropPendingUpdates: true });
console.log('Clip bot is running');

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
