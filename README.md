# Obsidian Clip Bot

Obsidian Clip Bot is a Telegram bot for saving web pages, videos, PDFs, and text as Markdown in a GitHub-backed Obsidian vault. It can also answer questions using indexed vault notes and prepare job research and application-document drafts.

The bot requires a trusted, owner-operated Telegram setup. It commits generated files directly to the configured repository's `main` branch, so use a private vault and review the output in Git before relying on it.

## What it does

- Clips URLs and text into notes under `Resource/inbox/`.
- Extracts content from Twitter/X, YouTube, Substack, general web pages, and PDF sources when those sources are reachable.
- Accepts Telegram PDF documents and can answer questions using Markdown files indexed from the configured vault.
- Produces job research reports under `Area/Transition/research/` and application-document drafts under `Area/Transition/applications/`.
- Returns generated Markdown files to Telegram after writing them to GitHub.

Source extraction depends on the source website and available tools. A page may be blocked, incomplete, or changed, and an AI-generated note or report can omit or misread details. Check source links and verify important claims.

## Requirements

- Bun, which is required by the runtime used in this project.
- Claude Code CLI installed and available as `claude` on `PATH`.
- A Claude Code OAuth token for the CLI.
- A Telegram bot token and your Telegram numeric user ID.
- A fine-grained GitHub token with Contents read and write access to the target vault repository.

## Setup

```sh
bun install
cp .env.example .env
```

Add the required settings to `.env`:

```dotenv
TELEGRAM_BOT_TOKEN=replace-with-your-bot-token
ALLOWED_USER_ID=123456789
CLAUDE_CODE_OAUTH_TOKEN=replace-with-your-claude-code-oauth-token
USER_CONFIG='{"123456789":{"token":"github_pat_...","repo":"owner/Obsidian"}}'
```

`USER_CONFIG` is a JSON object keyed by Telegram user ID. Each value contains the GitHub `token` and `repo` (`owner/name`) for that user's vault. Keep the token scoped to the intended private repository and keep `.env` out of version control. The current `.env.example` does not include `CLAUDE_CODE_OAUTH_TOKEN` or `USER_CONFIG`, both of which startup requires; the code reads GitHub access from `USER_CONFIG` rather than the separate `GITHUB_TOKEN` and `GITHUB_REPO` variables shown there.

The Claude Code CLI must also be installed and usable by the service account. The project checks `claude --version` at startup and invokes `claude -p` for structured responses. Generate a token with `claude setup-token` and set it as `CLAUDE_CODE_OAUTH_TOKEN`, then start the bot:

```sh
bun run start
```

## Using the bot

Send a supported URL or a piece of text to save a reference note. Ask a question about material in the configured vault to search the indexed Markdown files. Send a job posting or describe a role to request research or draft application documents.

For better application drafts, keep relevant Markdown career materials in the vault, for example:

```text
Project/Resume/
  projects.md
  experience.md
  skills.md
  stories.md
```

The bot selects relevant indexed vault files as context. Generated job documents are drafts saved to the configured GitHub repository. The bot does not submit applications to employer websites, fill out application forms, or verify that a submission succeeded. Review and edit each draft, then submit it yourself.

## Data flow and boundaries

1. A Telegram message or document reaches the bot. `ALLOWED_USER_ID` restricts which Telegram user IDs the bot processes.
2. The bot classifies the message, extracts available source content, and sends prompts and relevant content to the Claude Code CLI.
3. For vault questions and application drafting, relevant Markdown files are read from the configured GitHub repository.
4. Generated notes and reports are committed directly to `main` using the GitHub Contents API. Clipped files are placed under `Resource/inbox/`; research and application drafts use the paths above.
5. The bot sends the resulting Markdown file or link to Telegram.

Treat Telegram messages, web content, PDF content, and vault career materials as data leaving the machine: they may be processed by Telegram, the configured Claude account, and GitHub. Use a private GitHub repository for personal or career material. The Claude CLI subprocess inherits the bot process environment except for variables beginning with `CLAUDECODE`, so run the bot under an account and environment trusted with the configured credentials. Do not place unrelated secrets in that environment.

The GitHub token can write to the target repository, and this bot commits directly to its `main` branch rather than opening a review request. Keep the repository private, review new commits, and use a narrowly scoped token. The Telegram allowlist does not make generated content authoritative or protect against a compromised bot token or host.

## Maintenance

- Keep Bun, Claude Code CLI, and the system dependencies used for source extraction current.
- Review generated commits and protect the GitHub token and Telegram bot token.
- If a source extractor stops working, check the source site's access rules and the extractor implementation before relying on output.

## License

MIT