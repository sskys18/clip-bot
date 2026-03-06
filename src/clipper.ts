import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const __dirname = path.dirname(new URL(import.meta.url).pathname);
const PROMPT_TEMPLATE = readFileSync(
  path.join(__dirname, '..', 'clip-prompt.md'), 'utf-8'
);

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

export async function clip(source: string, extracted: string, sourceType: string): Promise<ClipNote> {
  const today = new Date().toISOString().split('T')[0];

  const userMessage = [
    'Clip this content into an Obsidian note.',
    `URL: ${source}`,
    `Source type: ${sourceType}`,
    `Date: ${today}`,
    '',
    '--- Extracted content below ---',
    extracted.substring(0, 80000),
  ].join('\n');

  const result = execFileSync('claude', [
    '-p', '--output-format', 'json',
    '--json-schema', SCHEMA,
  ], {
    input: `${PROMPT_TEMPLATE}\n\n${userMessage}`,
    encoding: 'utf-8',
    timeout: 120000,
  });

  const outer = JSON.parse(result);
  const note: ClipNote = JSON.parse(outer.result);

  // Fallback filename if empty
  if (!note.filename || !note.filename.trim()) {
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
    note.filename = `clip_${ts}`;
  }

  return note;
}
