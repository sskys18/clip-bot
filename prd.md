# Obsidian Clip Bot — Final Design

> Telegram Bot + Claude Code OAuth + Personal Linux Server
> Monthly cost: **$0** (powered by Claude Max subscription)

---

## Architecture Overview

```
┌──────────────────────────┐
│  iPhone / Mac / Anywhere │
│                          │
│  Any App → Share →       │
│  Send URL to Telegram    │
└────────────┬─────────────┘
             │ Telegram Bot API (free)
             ▼
┌───────────────────────────────────────┐
│  Personal Linux Server                │
│                                       │
│  ┌─────────────────────────────────┐  │
│  │  Telegram Bot (Node.js)         │  │
│  │                                 │  │
│  │  1. Receive message (URL/text)  │  │
│  │  2. Detect source (X/YT/Web/…) │  │
│  │  3. Pre-extract content         │  │
│  │  4. Call claude -p (OAuth)      │  │
│  │  5. Generate .md file           │  │
│  │  6. git commit & push           │  │
│  │  7. Reply with confirmation     │  │
│  └─────────────────────────────────┘  │
│                                       │
│  CLAUDE_CODE_OAUTH_TOKEN (1yr valid)  │
│  Git clone of Obsidian vault          │
└───────────────┬───────────────────────┘
                │ git push
                ▼
┌───────────────────────────────────────┐
│  GitHub / GitLab Remote               │
│  → Mac auto-pulls (launchd)           │
│  → Notes appear in Obsidian           │
└───────────────────────────────────────┘
```

---

## Step 1: Claude Code OAuth Setup (Server)

### 1-1. Generate a Long-Lived Token (on local Mac)

```bash
# Install Claude Code (skip if already installed)
npm install -g @anthropic-ai/claude-code

# Generate a 1-year OAuth token
claude setup-token
```

A browser window opens for OAuth authentication. After completion:

```
✓ Long-lived authentication token created successfully!

Your OAuth token (valid for 1 year):
  sk-ant-oat01-xxxxx...xxxxx

Store this token securely. You won't be able to see it again.
```

Extract account info:

```bash
cat ~/.claude.json | python3 -c "
import json, sys
d = json.load(sys.stdin)
print(json.dumps(d.get('oauthAccount'), indent=2))"
```

Output:

```json
{
  "accountUuid": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  "emailAddress": "your@email.com",
  "organizationUuid": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
}
```

### 1-2. Configure the Linux Server

```bash
# Install Claude Code
npm install -g @anthropic-ai/claude-code

# Set environment variable (add to ~/.bashrc or .env)
export CLAUDE_CODE_OAUTH_TOKEN="sk-ant-oat01-xxxxx..."

# Create ~/.claude.json (bypasses onboarding)
cat > ~/.claude.json << 'EOF'
{
  "hasCompletedOnboarding": true,
  "lastOnboardingVersion": "2.1.29",
  "oauthAccount": {
    "accountUuid": "your-account-uuid",
    "emailAddress": "your@email.com",
    "organizationUuid": "your-org-uuid"
  }
}
EOF

# Verify
claude -p "Hello, respond with just 'OK'" --output-format text
# → OK
```

---

## Step 2: Create the Telegram Bot

### 2-1. Register via BotFather

1. Open Telegram, search for `@BotFather`
2. Send `/newbot`, choose a name and username
3. Copy the **Bot Token**: `7123456789:AAH...`

### 2-2. Get Your Telegram User ID

Send any message to `@userinfobot` → it replies with your numeric ID.

---

## Step 3: Project Structure

```
obsidian-clip-bot/
├── package.json
├── .env                    # Secrets
├── clip-prompt.md          # System prompt for Claude
├── src/
│   ├── index.js            # Entry point, Telegram bot
│   ├── sources/
│   │   ├── detector.js     # URL → source type mapping
│   │   ├── twitter.js      # fxtwitter API
│   │   ├── youtube.js      # yt-dlp transcript extraction
│   │   └── web.js          # Readability extraction
│   ├── clipper.js          # claude -p invocation
│   └── git.js              # Git commit & push
└── vault/                  # Obsidian vault (git clone)
```

### package.json

```json
{
  "name": "obsidian-clip-bot",
  "type": "module",
  "scripts": {
    "start": "node src/index.js",
    "dev": "node --watch src/index.js"
  },
  "dependencies": {
    "telegraf": "^4.16.0",
    "@mozilla/readability": "^0.5.0",
    "jsdom": "^25.0.0"
  }
}
```

### .env

```bash
TELEGRAM_BOT_TOKEN=7123456789:AAH...
ALLOWED_USER_ID=123456789
CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-xxxxx...
VAULT_DIR=/home/you/obsidian-clip-bot/vault
GIT_REPO=github.com/you/obsidian-vault.git
GIT_TOKEN=ghp_xxxxx
```

---

## Step 4: Core Code

### src/index.js — Main Bot

```javascript
import { Telegraf } from 'telegraf';
import { detect } from './sources/detector.js';
import { extractTwitter } from './sources/twitter.js';
import { extractYouTube } from './sources/youtube.js';
import { extractWeb } from './sources/web.js';
import { clip } from './clipper.js';
import { saveAndPush } from './git.js';
import 'dotenv/config';

const bot = new Telegraf(process.env.TELEGRAM_BOT_TOKEN);
const ALLOWED = Number(process.env.ALLOWED_USER_ID);

// Auth: only allow yourself
bot.use((ctx, next) => {
  if (ctx.from?.id !== ALLOWED) return ctx.reply('⛔');
  return next();
});

// /start command
bot.start((ctx) => ctx.reply(
  '📎 Obsidian Clip Bot\n\nSend a URL or text to save it as an Obsidian note.'
));

// Message handler
bot.on('text', async (ctx) => {
  const text = ctx.message.text;
  if (text.startsWith('/')) return; // Ignore other commands

  const urlMatch = text.match(/https?:\/\/[^\s]+/);
  const url = urlMatch?.[0];

  try {
    const statusMsg = await ctx.reply('📎 Clipping...');

    // 1. Detect source type
    const sourceType = detect(url || text);

    // 2. Extract content by source type
    let extracted = '';
    switch (sourceType) {
      case 'twitter':
        extracted = await extractTwitter(url);
        break;
      case 'youtube':
        extracted = await extractYouTube(url);
        break;
      case 'web':
      case 'substack':
      case 'article':
        extracted = await extractWeb(url);
        break;
      case 'plaintext':
      default:
        extracted = text;
        break;
    }

    // 3. Generate markdown via Claude Code
    const note = await clip(url || 'plain text', extracted, sourceType);

    // 4. Save to vault & git push
    const filepath = await saveAndPush(note.filename, note.content);

    // 5. Send confirmation
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      `✅ Clipped!\n📄 [[${note.filename}]]\n📁 ${filepath}`
    );
  } catch (err) {
    console.error('Clip failed:', err);
    await ctx.reply(`❌ Failed: ${err.message}`);
  }
});

bot.catch((err) => console.error('Bot error:', err));

bot.launch();
console.log('🤖 Clip bot is running');

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
```

### src/sources/detector.js — Source Detection

```javascript
export function detect(input) {
  if (!input?.startsWith('http')) return 'plaintext';

  try {
    const url = new URL(input);
    const host = url.hostname.replace('www.', '');
    const path = url.pathname;

    if (['youtube.com', 'youtu.be', 'm.youtube.com'].includes(host)) return 'youtube';
    if (['x.com', 'twitter.com'].includes(host)) return 'twitter';
    if (path.endsWith('.pdf')) return 'pdf';
    if (host.includes('substack.com') || path.match(/\/p\/[\w-]+/)) return 'substack';
    if (path.match(/\/(blog|insights|research|news|article)\//)) return 'article';

    return 'web';
  } catch {
    return 'plaintext';
  }
}
```

### src/sources/twitter.js — X/Twitter Extraction

```javascript
export async function extractTwitter(url) {
  const match = url.match(/\/(\w+)\/status\/(\d+)/);
  if (!match) throw new Error('Invalid Twitter/X URL');

  const [, handle, id] = match;
  const res = await fetch(`https://api.fxtwitter.com/${handle}/status/${id}`);

  if (!res.ok) throw new Error(`fxtwitter API error: ${res.status}`);

  const data = await res.json();
  const tweet = data.tweet;

  let content = `**${tweet.author.name}** (@${tweet.author.screen_name})\n`;
  content += `${tweet.created_at}\n\n`;
  content += tweet.text;

  // Follow links embedded in the tweet
  const links = tweet.text?.match(/https?:\/\/[^\s]+/g) || [];
  for (const link of links) {
    if (link.includes('t.co')) {
      try {
        const { extractWeb } = await import('./web.js');
        const linkedContent = await extractWeb(link);
        content += `\n\n---\n## Linked Article\n${linkedContent}`;
      } catch {
        // Ignore link extraction failures
      }
    }
  }

  return content;
}
```

### src/sources/youtube.js — YouTube Extraction

```javascript
import { execSync } from 'child_process';

export async function extractYouTube(url) {
  try {
    // Extract metadata via yt-dlp
    const meta = execSync(
      `yt-dlp --dump-json --no-download "${url}" 2>/dev/null`,
      { encoding: 'utf-8', timeout: 30000 }
    );
    const info = JSON.parse(meta);

    let content = `**Channel:** ${info.channel || info.uploader}\n`;
    content += `**Published:** ${info.upload_date}\n`;
    content += `**Duration:** ${Math.round(info.duration / 60)} min\n\n`;
    content += `## Description\n${info.description || '(none)'}\n`;

    // Attempt subtitle extraction (Korean → English → auto-generated)
    try {
      const subtitles = execSync(
        `yt-dlp --write-auto-sub --sub-lang "ko,en" --skip-download ` +
        `--convert-subs srt -o "/tmp/yt-%(id)s" "${url}" 2>/dev/null && ` +
        `cat /tmp/yt-${info.id}.*.srt 2>/dev/null | head -2000`,
        { encoding: 'utf-8', timeout: 60000 }
      );
      if (subtitles.trim()) {
        content += `\n## Transcript\n${subtitles}`;
      }
    } catch {
      content += '\n(No subtitles available)';
    }

    return content;
  } catch (err) {
    return `YouTube video: ${url}\n(yt-dlp not available: ${err.message})`;
  }
}
```

### src/sources/web.js — General Web Extraction

```javascript
import { Readability } from '@mozilla/readability';
import { JSDOM } from 'jsdom';

export async function extractWeb(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
        'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) throw new Error(`Fetch failed: ${res.status}`);

  const html = await res.text();
  const dom = new JSDOM(html, { url });
  const reader = new Readability(dom.window.document);
  const article = reader.parse();

  if (!article) throw new Error('Readability parsing failed');

  let content = '';
  if (article.title) content += `# ${article.title}\n\n`;
  if (article.byline) content += `**Author:** ${article.byline}\n`;
  content += `\n${article.textContent}`;

  return content;
}
```

### src/clipper.js — Claude Code Invocation

```javascript
import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPT_TEMPLATE = readFileSync(
  path.join(__dirname, '..', 'clip-prompt.md'), 'utf-8'
);

export async function clip(source, extracted, sourceType) {
  const today = new Date().toISOString().split('T')[0];

  const userMessage = [
    `Clip this content into an Obsidian note.`,
    `URL: ${source}`,
    `Source type: ${sourceType}`,
    `Date: ${today}`,
    ``,
    `--- Extracted content below ---`,
    extracted.substring(0, 80000), // Stay within context limits
  ].join('\n');

  // Run claude in headless mode
  const result = execSync(
    `claude -p --output-format json --max-turns 1`,
    {
      input: `${PROMPT_TEMPLATE}\n\n${userMessage}`,
      encoding: 'utf-8',
      timeout: 120000, // 2 minute timeout
      env: {
        ...process.env,
        CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      },
    }
  );

  // Parse JSON response
  const parsed = JSON.parse(result);
  const text = parsed.result || parsed.content || result;

  // Extract inner JSON (strip ```json fences if present)
  const jsonMatch = text.match(/\{[\s\S]*"filename"[\s\S]*"content"[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error('Could not find JSON in Claude response');
  }

  return JSON.parse(jsonMatch[0]);
}
```

### src/git.js — Git Save & Push

```javascript
import { execSync } from 'child_process';
import { writeFileSync, mkdirSync, existsSync } from 'fs';
import path from 'path';

const VAULT_DIR = process.env.VAULT_DIR;
const INBOX = path.join(VAULT_DIR, 'references', 'inbox');

export async function saveAndPush(filename, content) {
  // Pull latest first
  try {
    execSync(`cd "${VAULT_DIR}" && git pull --rebase origin main`, {
      stdio: 'pipe', timeout: 30000,
    });
  } catch {
    // Ignore pull failures (offline, etc.)
  }

  // Ensure inbox folder exists
  if (!existsSync(INBOX)) mkdirSync(INBOX, { recursive: true });

  // Sanitize filename
  let safeName = filename
    .replace(/[?\/\\:*"<>|]/g, '')
    .replace(/\s+/g, '_')
    .substring(0, 80);

  if (!safeName.endsWith('.md')) safeName += '.md';

  // Handle collisions
  let finalName = safeName;
  let counter = 1;
  while (existsSync(path.join(INBOX, finalName))) {
    const base = safeName.replace(/\.md$/, '');
    finalName = `${base}_${++counter}.md`;
  }

  const filepath = path.join(INBOX, finalName);
  writeFileSync(filepath, content, 'utf-8');

  // Commit & push
  execSync(
    `cd "${VAULT_DIR}" && git add -A && ` +
    `git commit -m "clip: ${finalName.replace(/\.md$/, '')}" && ` +
    `git push origin main`,
    { stdio: 'pipe', timeout: 30000 }
  );

  return `references/inbox/${finalName}`;
}
```

### clip-prompt.md — System Prompt for Claude

```markdown
You are an Obsidian clipper. Given a URL and extracted content, produce a
comprehensive markdown note.

## Source type tags
- youtube.com, youtu.be → source/youtube
- x.com, twitter.com → source/x
- *.substack.com → source/substack
- .pdf → source/pdf
- Other URLs → source/article
- No URL → source/note

## Output format
Respond with ONLY a JSON object (no markdown fences, no preamble):
{
  "filename": "Sanitized_Title_Max_80_Chars",
  "content": "---\ndate: YYYY-MM-DD\nsource: <url>\ntags:\n  - source/<type>\n  - status/reference\n---\n\n# Title\n\n> [!info] Source\n> <URL>\n\n<comprehensive extracted content in markdown>"
}

## Rules
1. filename: spaces→underscores, no special chars (?/\:*"<>|), max 80 chars, NO .md extension
2. content: YAML frontmatter + full markdown body
3. Capture COMPREHENSIVELY — every argument, example, detail
4. Structure with markdown headings, lists, code blocks as appropriate
5. A reader should understand the full content without visiting the source
6. For tweets: include author, date, full text. Omit engagement metrics
7. For YouTube: structure the transcript into logical sections with headings
8. Write in the SAME LANGUAGE as the source content
```

---

## Step 5: Server Deployment

### 5-1. Initial Setup

```bash
# On the server
cd ~
git clone https://github.com/you/obsidian-clip-bot.git
cd obsidian-clip-bot

# Install dependencies
npm install

# Clone the vault repo
git clone https://${GIT_TOKEN}@github.com/you/obsidian-vault.git vault

# Install yt-dlp (for YouTube transcript extraction)
sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
  -o /usr/local/bin/yt-dlp
sudo chmod a+rx /usr/local/bin/yt-dlp

# Create .env file
cat > .env << 'EOF'
TELEGRAM_BOT_TOKEN=your-bot-token
ALLOWED_USER_ID=your-telegram-id
CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-xxxxx...
VAULT_DIR=/home/you/obsidian-clip-bot/vault
EOF

# Test run
npm start
```

### 5-2. Register as a systemd Service (auto-start + crash recovery)

```bash
sudo cat > /etc/systemd/system/clip-bot.service << 'EOF'
[Unit]
Description=Obsidian Clip Bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=you
WorkingDirectory=/home/you/obsidian-clip-bot
ExecStart=/usr/bin/node src/index.js
Restart=always
RestartSec=10
EnvironmentFile=/home/you/obsidian-clip-bot/.env

# Security hardening
NoNewPrivileges=true
ProtectHome=read-only
ReadWritePaths=/home/you/obsidian-clip-bot/vault

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable clip-bot
sudo systemctl start clip-bot

# Check logs
journalctl -u clip-bot -f
```

### 5-3. Mac-side Auto Pull (for Obsidian)

Keep the vault up to date on your Mac:

`~/scripts/vault-pull.sh`:

```bash
#!/bin/bash
cd "$HOME/your-obsidian-vault" || exit 1
git pull --rebase origin main 2>/dev/null
```

`~/Library/LaunchAgents/com.vault.pull.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.vault.pull</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>/Users/YOU/scripts/vault-pull.sh</string>
    </array>
    <key>StartInterval</key>
    <integer>300</integer>
    <key>RunAtLoad</key>
    <true/>
</dict>
</plist>
```

```bash
launchctl load ~/Library/LaunchAgents/com.vault.pull.plist
```

---

## Usage Flows

### Clipping a web article from iPhone

```
1. Reading an article in Safari
2. Share → Telegram → select bot chat → Send
3. Bot: "📎 Clipping..."
4. Bot: "✅ Clipped! 📄 [[How_LLMs_Actually_Work]] 📁 references/inbox/..."
5. Note appears in Obsidian on Mac within 5 minutes
```

### Clipping a tweet from iPhone

```
1. X app → Share → Copy Link
2. Paste into Telegram bot chat
3. Bot extracts tweet via fxtwitter API + follows linked articles
4. Saved as Obsidian note
```

### Clipping a YouTube video from iPhone

```
1. YouTube app → Share → Telegram bot
2. Bot extracts transcript + metadata via yt-dlp
3. Claude structures transcript into organized note
4. Saved to Obsidian
```

### Clipping a link from KakaoTalk

```
1. Long-press link in KakaoTalk → Copy
2. Paste into Telegram bot chat
3. Done
```

---

## Cost Summary

| Item | Cost |
|------|------|
| Telegram Bot API | Free |
| Claude Code (Max OAuth) | Free (included in subscription) |
| Server hosting | Free (personal server) |
| yt-dlp | Free (open source) |
| Git hosting | Free (GitHub free tier) |
| **Total** | **$0/month** |

---

## Maintenance Checklist

| Frequency | Task |
|-----------|------|
| Yearly | Re-run `claude setup-token` → update .env → `systemctl restart clip-bot` |
| Occasionally | `yt-dlp -U` (update YouTube extractor) |
| Occasionally | `npm update` (update bot dependencies) |
| Occasionally | Resolve vault git conflicts manually on server |

---

## Future Extensions

- **/list** command: view recent clips
- **/search keyword**: search vault contents (via ripgrep)
- **Image/screenshot**: send image to Telegram → OCR → note
- **Voice memo**: Telegram voice message → Whisper transcription → note
- **Auto-tagging**: Claude assigns additional tags based on content
- **Folder routing**: auto-classify into topic folders instead of inbox
- **iOS Shortcut bridge**: share sheet → Telegram bot without app switching

---

## Next Steps

1. **Right now**: Set up `claude setup-token` on server + create Telegram bot via BotFather
2. **~1 hour**: Write bot code + test
3. **~10 min**: Register systemd service
4. **Done**: Test first clip from iPhone
