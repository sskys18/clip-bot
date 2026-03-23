import type { GitConfig } from './git.ts';

const FORMAT_SPEC_PATH = '.claude/skills/clip/references/note-format.md';

const cachedFormatSpecs = new Map<string, string>();

async function getFormatSpec(config: GitConfig): Promise<string> {
  const cacheKey = `${config.repo}`;
  const cached = cachedFormatSpecs.get(cacheKey);
  if (cached) return cached;
  const res = await fetch(
    `https://api.github.com/repos/${config.repo}/contents/${FORMAT_SPEC_PATH}`,
    { headers: { Authorization: `token ${config.token}`, Accept: 'application/vnd.github.raw' } }
  );
  if (!res.ok) throw new Error(`Failed to fetch format spec: ${res.status}`);
  const text = await res.text();
  cachedFormatSpecs.set(cacheKey, text);
  return text;
}

const SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    filename: { type: 'string' },
    content: { type: 'string' },
  },
  required: ['filename', 'content'],
});

export interface ClipNote {
  filename: string;
  content: string;
}

export async function clip(source: string, extracted: string, sourceType: string, gitConfig: GitConfig): Promise<ClipNote> {
  const today = new Date().toISOString().split('T')[0];

  const formatSpec = await getFormatSpec(gitConfig);

  const botInstruction = `## Output
Respond with ONLY a valid JSON object. No markdown fences, no preamble.
Two fields:
- "filename": Underscore_Separated_Title (no .md extension)
- "content": Full markdown note starting with YAML frontmatter`;

  const userMessage = [
    'Clip this content into an Obsidian note.',
    `URL: ${source}`,
    `Source type: ${sourceType}`,
    `Date: ${today}`,
    '',
    '--- Extracted content below ---',
    extracted.substring(0, 80000),
  ].join('\n');

  const prompt = `${formatSpec}\n\n${botInstruction}\n\n${userMessage}`;

  // Strip CLAUDECODE env vars to prevent nested session detection/hooks
  const cleanEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('CLAUDECODE') && value !== undefined) {
      cleanEnv[key] = value;
    }
  }

  const proc = Bun.spawn(
    ['claude', '-p', '--output-format', 'json', '--json-schema', SCHEMA],
    {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: cleanEnv,
    }
  );

  proc.stdin.write(prompt);
  await proc.stdin.end();

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`claude exited ${exitCode}: ${stderr}`);
  }

  const outer = JSON.parse(stdout);

  // Handle multiple possible output shapes
  let note: ClipNote;
  if (outer.structured_output?.filename && outer.structured_output?.content) {
    note = outer.structured_output;
  } else if (typeof outer.result === 'string' && outer.result.length > 0) {
    note = JSON.parse(outer.result);
  } else if (outer.result && typeof outer.result === 'object') {
    note = outer.result;
  } else if (outer.filename && outer.content) {
    note = outer;
  } else {
    throw new Error(`Unexpected claude output structure: ${stdout.substring(0, 500)}`);
  }

  if (!note.filename || !note.content) {
    throw new Error(`Parsed note missing fields — filename: ${!!note.filename}, content: ${!!note.content}`);
  }

  // Fallback filename if empty
  if (!note.filename.trim()) {
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
    note.filename = `clip_${ts}`;
  }

  return note;
}
