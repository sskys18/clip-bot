import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { Telegraf } from 'telegraf';
import { detect } from './sources/detector.ts';
import { extractTwitter } from './sources/twitter.ts';
import { extractYouTube } from './sources/youtube.ts';
import { extractWeb } from './sources/web.ts';
import { clip } from './clipper.ts';
import { commitToGitHub } from './git.ts';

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
  'Obsidian Clip Bot\n\nSend a URL or text to save it as an Obsidian note.'
));

let processing = false;

bot.on('text', async (ctx) => {
  const text = ctx.message.text;
  if (text.startsWith('/')) return;

  const urlMatch = text.match(/https?:\/\/[^\s]+/);
  const url = urlMatch?.[0];

  // Ignore short messages without URLs (e.g. "Stop" button presses)
  if (!url && text.length < 50) return;

  if (processing) {
    await ctx.reply('Already clipping, please wait.');
    return;
  }
  processing = true;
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
      case 'web':
      case 'substack':
      case 'article':
      case 'pdf':
        extracted = await extractWeb(url!);
        break;
      case 'plaintext':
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

bot.catch((err) => console.error('Bot error:', err));

bot.launch({ dropPendingUpdates: true });
console.log('Clip bot is running');

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
