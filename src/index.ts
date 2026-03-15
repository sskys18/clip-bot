import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { Telegraf, Markup } from 'telegraf';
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

const mainKeyboard = Markup.keyboard([
  ['Clip', 'Company Research'],
]).resize().persistent();

bot.start((ctx) => ctx.reply(
  'Obsidian Clip Bot\n\nClip — Save URL/text as Obsidian note\nCompany Research — Company analysis report',
  mainKeyboard,
));

// --- State ---
let processing = false;

type UserState =
  | { step: 'awaiting_clip_input' }
  | { step: 'awaiting_company_name' }
  | { step: 'awaiting_job'; company: string };

const userState = new Map<number, UserState>();

// --- Keyboard button handlers ---
bot.hears('Clip', (ctx) => {
  userState.set(ctx.from.id, { step: 'awaiting_clip_input' });
  return ctx.reply('Send a URL or text to clip.', Markup.inlineKeyboard([
    [Markup.button.callback('Cancel', 'cancel')],
  ]));
});

bot.hears('Company Research', (ctx) => {
  userState.set(ctx.from.id, { step: 'awaiting_company_name' });
  return ctx.reply('Enter the company name.', Markup.inlineKeyboard([
    [Markup.button.callback('Cancel', 'cancel')],
  ]));
});

bot.action('cancel', async (ctx) => {
  userState.delete(ctx.from!.id);
  await ctx.answerCbQuery('Cancelled');
  await ctx.editMessageText('Cancelled.');
});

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
      userState.set(ctx.from.id, { step: 'awaiting_job', company: parsed.company });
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

// --- Text handler (state machine for multi-step flows) ---
bot.on('text', async (ctx) => {
  const text = ctx.message.text;
  if (text.startsWith('/')) return;

  const userId = ctx.from.id;
  const state = userState.get(userId);
  if (!state) return;

  // --- Clip flow (from keyboard button) ---
  if (state.step === 'awaiting_clip_input') {
    userState.delete(userId);

    const urlMatch = text.match(/https?:\/\/[^\s]+/);
    const url = urlMatch?.[0];
    if (!url && text.length < 50) {
      await ctx.reply('Please send a URL or longer text to clip.');
      return;
    }

    if (processing) {
      await ctx.reply('Already processing, please wait.');
      return;
    }
    processing = true;

    try {
      console.log(`[clip] received: ${url || text.substring(0, 50)}`);
      const statusMsg = await ctx.reply('Clipping...');

      const sourceType = detect(url || text);
      console.log(`[clip] source type: ${sourceType}`);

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
      console.log('[clip] calling claude...');
      const note = await clip(url || 'plain text', extracted, sourceType);
      console.log(`[clip] got note: ${note.filename}`);

      const filepath = await commitToGitHub(note.filename, note.content);
      const safeName = filepath.split('/').pop()!;
      await ctx.replyWithDocument({
        source: Buffer.from(note.content, 'utf-8'),
        filename: safeName,
      });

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
    return;
  }

  // --- Company: awaiting company name (from keyboard button) ---
  if (state.step === 'awaiting_company_name') {
    const input = text.trim();
    if (!input) {
      await ctx.reply('Please enter a company name.');
      return;
    }

    userState.delete(userId);
    await ctx.reply('Parsing input...');

    try {
      const parsed = await parseCompanyInput(input);
      console.log(`[research] parsed: company="${parsed.company}" job="${parsed.job}" has_job=${parsed.has_job}`);

      if (parsed.has_job && parsed.job) {
        // Has both company + job → run directly
        await runResearch(ctx, parsed.company, parsed.job);
      } else {
        // Only company → ask for job
        userState.set(userId, { step: 'awaiting_job', company: parsed.company });
        await ctx.reply(
          `"${parsed.company}" — what position are you applying for?`,
          Markup.inlineKeyboard([[Markup.button.callback('Cancel', 'cancel')]]),
        );
      }
    } catch (err) {
      console.error('Parse failed:', err);
      await ctx.reply(`Failed to parse input: ${(err as Error).message}`);
    }
    return;
  }

  // --- Company: awaiting job title ---
  if (state.step === 'awaiting_job') {
    userState.delete(userId);
    const job = text.trim();

    if (!job) {
      await ctx.reply('Please enter a job title.');
      return;
    }

    await runResearch(ctx, state.company, job);
    return;
  }
});

bot.catch((err) => console.error('Bot error:', err));

bot.launch({ dropPendingUpdates: true });
console.log('Clip bot is running');

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
