import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { Telegraf } from 'telegraf';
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
));

// --- State ---
let processing = false;

const awaitingJob = new Map<number, string>(); // userId → company name

// --- Clip helper ---
async function runClip(ctx: any, text: string) {
  if (processing) {
    await ctx.reply('Already processing, please wait.');
    return;
  }
  processing = true;

  const urlMatch = text.match(/https?:\/\/[^\s]+/);
  const url = urlMatch?.[0];

  try {
    console.log(`[clip] received: ${url || text.substring(0, 50)}`);
    const statusMsg = await ctx.reply('Clipping...');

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
    processing = false;
  }
}

// --- /company command ---
bot.command('company', async (ctx) => {
  const input = ctx.message.text.replace(/^\/company\s*/, '').trim();
  if (!input) {
    await ctx.reply('Usage: /company <company name or company + position>');
    return;
  }

  if (processing) {
    await ctx.reply('Already processing, please wait.');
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
  if (processing) {
    await ctx.reply('Already processing, please wait.');
    return;
  }
  processing = true;

  const statusMsg = await ctx.reply(`"${company}" × "${job}" — starting research...`);

  try {
    const report = await research(company, job, async (msg) => {
      try {
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          statusMsg.message_id,
          undefined,
          `"${company}" × "${job}" — ${msg}`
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

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      `"${company}" research complete!\n${filepath}`
    );
  } catch (err) {
    console.error('Research failed:', err);
    await ctx.reply(`Failed: ${(err as Error).message}`);
  } finally {
    processing = false;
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

bot.catch((err) => console.error('Bot error:', err));

bot.launch({ dropPendingUpdates: true });
console.log('Clip bot is running');

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
