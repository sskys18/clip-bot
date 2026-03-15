import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { Telegraf } from 'telegraf';
import { detect } from './sources/detector.ts';
import { extractTwitter } from './sources/twitter.ts';
import { extractYouTube } from './sources/youtube.ts';
import { extractWeb } from './sources/web.ts';
import { clip } from './clipper.ts';
import { commitToGitHub } from './git.ts';
import { research } from './researcher.ts';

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
const ALLOWED = Number(process.env.ALLOWED_USER_ID);

// Auth middleware
bot.use((ctx, next) => {
  if (ctx.from?.id !== ALLOWED) return;
  return next();
});

bot.start((ctx) => ctx.reply(
  'Obsidian Clip Bot\n\n/clip <URL or text> — Save as Obsidian note\n/company <company name> — Company research report'
));

// --- State ---
let processing = false;
const companyState = new Map<number, { company: string; step: 'awaiting_job' }>();

// --- /clip command ---
bot.command('clip', async (ctx) => {
  const text = ctx.message.text.replace(/^\/clip\s*/, '').trim();
  if (!text) {
    await ctx.reply('Usage: /clip <URL or text>');
    return;
  }

  if (processing) {
    await ctx.reply('Already processing, please wait.');
    return;
  }
  processing = true;

  try {
    const urlMatch = text.match(/https?:\/\/[^\s]+/);
    const url = urlMatch?.[0];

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
});

// --- /company command ---
bot.command('company', async (ctx) => {
  const company = ctx.message.text.replace(/^\/company\s*/, '').trim();
  if (!company) {
    await ctx.reply('Usage: /company <company name>');
    return;
  }

  if (processing) {
    await ctx.reply('Already processing, please wait.');
    return;
  }

  companyState.set(ctx.from.id, { company, step: 'awaiting_job' });
  await ctx.reply(`Research on "${company}" — please enter the job title you're applying for.`);
});

// --- Text handler (for /company multi-step + backward compat) ---
bot.on('text', async (ctx) => {
  const text = ctx.message.text;
  if (text.startsWith('/')) return;

  const userId = ctx.from.id;
  const state = companyState.get(userId);

  // Multi-step: /company awaiting job title
  if (state?.step === 'awaiting_job') {
    companyState.delete(userId);
    const job = text.trim();

    if (!job) {
      await ctx.reply('Please enter a job title.');
      return;
    }

    if (processing) {
      await ctx.reply('Already processing, please wait.');
      return;
    }
    processing = true;

    const statusMsg = await ctx.reply(`"${state.company}" × "${job}" — starting research...`);

    try {
      const report = await research(state.company, job, async (msg) => {
        try {
          await ctx.telegram.editMessageText(
            ctx.chat.id,
            statusMsg.message_id,
            undefined,
            `"${state.company}" × "${job}" — ${msg}`
          );
        } catch { /* ignore edit errors */ }
      });

      // Send .md file
      const filename = report.filename.replace(/[?/\\:*"<>|]/g, '').replace(/\s+/g, '_');
      await ctx.replyWithDocument({
        source: Buffer.from(report.content, 'utf-8'),
        filename: `${filename}.md`,
      });

      await ctx.telegram.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        undefined,
        `"${state.company}" research complete!`
      );
    } catch (err) {
      console.error('Research failed:', err);
      await ctx.reply(`Failed: ${(err as Error).message}`);
    } finally {
      processing = false;
    }

    return;
  }

  // No active state and not a command — ignore
});

bot.catch((err) => console.error('Bot error:', err));

bot.launch({ dropPendingUpdates: true });
console.log('Clip bot is running');

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
