import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { Markup, Telegraf } from 'telegraf';
import { detect } from './sources/detector.ts';
import { extractTwitter } from './sources/twitter.ts';
import { extractYouTube } from './sources/youtube.ts';
import { extractWeb } from './sources/web.ts';
import { clip } from './clipper.ts';
import { commitToGitHub } from './git.ts';
import { research, parseCompanyInput } from './researcher.ts';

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
  'Obsidian Clip Bot\n\nSend a URL to auto-clip.\n/company — Company research report',
  Markup.keyboard([['/company']]).resize(),
));

// --- State ---
const activeTasks = new Set<string>();
const awaitingJob = new Map<number, string>(); // userId → company name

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
    const note = await clip(url || 'plain text', extracted, sourceType);
    console.log(`[clip] got note: ${note.filename}`);

    // 4. Commit to GitHub
    const filepath = await commitToGitHub(note.filename, note.content);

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

// --- /company command ---
bot.command('company', async (ctx) => {
  const input = ctx.message.text.replace(/^\/company\s*/, '').trim();
  if (!input) {
    const running = [...activeTasks]
      .filter(k => k.startsWith('research-'))
      .map(k => `• ${k.replace('research-', '')}`);
    const status = running.length
      ? `Running research:\n${running.join('\n')}\n\n`
      : '';
    await ctx.reply(`${status}Usage: /company <company name or company + position>`);
    return;
  }

  await ctx.reply('Parsing input...');
  try {
    const parsed = await parseCompanyInput(input);
    console.log(`[research] parsed: company="${parsed.company}" job="${parsed.job}" has_job=${parsed.has_job}`);

    if (parsed.has_job && parsed.job) {
      await runResearch(ctx, parsed.company, parsed.job);
    } else {
      awaitingJob.set(ctx.from.id, parsed.company);
      await ctx.reply(`"${parsed.company}" — what position are you applying for?`);
    }
  } catch (err) {
    console.error('Parse failed:', err);
    await ctx.reply(`Failed to parse input: ${(err as Error).message}`);
  }
});

// --- Research helper ---
async function runResearch(ctx: any, company: string, job: string) {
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
    const filepath = await commitToGitHub(filename, report.content);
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
  } catch (err) {
    console.error('Research failed:', err);
    await ctx.reply(`Failed: ${(err as Error).message}`);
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

  // If awaiting job title for company research
  const company = awaitingJob.get(userId);
  if (company) {
    awaitingJob.delete(userId);
    const job = text.trim();
    if (!job) {
      await ctx.reply('Please enter a job title.');
      return;
    }
    await runResearch(ctx, company, job);
    return;
  }

  // Auto-clip if message contains a URL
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
