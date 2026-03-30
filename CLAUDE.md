# Obsidian Clip Bot

## Package Manager
- Always use `bun` instead of `npm`

## Project
- TypeScript project, runs via bun (no build step)
- ESM project (`"type": "module"` in package.json)
- Entry point: `src/index.ts`
- Uses GitHub Contents API to commit directly to `Resource/inbox/` — no local vault clone

## Conventions
- Use `execFileSync` over `execSync` to avoid shell injection
- Claude CLI invoked with `--json-schema` for structured output
- Notes must match existing vault frontmatter/format (see `clip-prompt.md`)

## PDF Support
- PDFs are extracted via PyMuPDF (Python venv: `.venv/`)
- `scripts/extract_pdf.py` handles both URLs and local file paths
- Bot accepts PDF file uploads (Telegram documents) and PDF URLs
- Python deps listed in `requirements.txt`

## Telegraf Patch
- Bun has a readonly `Error.message` bug that crashes Telegraf's `redactToken`
- `scripts/postinstall.js` patches this via Python (Bun template literals also buggy with `$1`)
- On server: if `bun install` corrupts the patch, manually run the Python patch
- Server Bun cache can retain corrupted files — clear with `rm -rf ~/.bun/install/cache/telegraf*`

## Deploy
- **Server:** Oracle Cloud — `ubuntu@152.67.210.188`
- **SSH:** `ssh -i ~/Mine/oracle-cloud/ssh/oci_instance_key ubuntu@152.67.210.188`
- **Process manager:** pm2 (process name: `clip-bot`)
- **Deploy steps:** `cd ~/obsidian-clip-bot && git pull && pm2 restart clip-bot`
- **First-time/deps changed:** Also run `bun install` and `.venv/bin/pip install -r requirements.txt`
- After making changes: commit, push to main, then SSH and run deploy steps
- Check logs: `pm2 logs clip-bot`
