import { callClaude } from './claude.ts';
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
    korean_summary: { type: 'string' },
  },
  required: ['filename', 'content', 'korean_summary'],
});

export interface ClipNote {
  filename: string;
  content: string;
  koreanSummary: string;
}

export async function clip(source: string, extracted: string, sourceType: string, gitConfig: GitConfig): Promise<ClipNote> {
  const today = new Date().toISOString().split('T')[0];

  const formatSpec = await getFormatSpec(gitConfig);

  const botInstruction = `## Output
Respond with ONLY a valid JSON object. No markdown fences, no preamble.
Three fields:
- "filename": Underscore_Separated_Title (no .md extension)
- "content": Full markdown note starting with YAML frontmatter (English only, no Korean section)
- "korean_summary": A concise Korean summary of the content (2-4 sentences). Write naturally in Korean, not a literal translation — capture the key points.`;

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

  const result = await callClaude(prompt, SCHEMA, undefined, 5);
  const raw = result.data;
  const note: ClipNote = {
    filename: raw.filename,
    content: raw.content,
    koreanSummary: raw.korean_summary,
  };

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

export function appendRelatedNotes(content: string, relatedPaths: string[]): string {
  if (relatedPaths.length === 0) return content;

  const links = relatedPaths
    .map(p => {
      const name = p.split('/').pop()!.replace(/\.md$/, '');
      return `- [[${name}]]`;
    })
    .join('\n');

  return `${content}\n\n## Related\n\n${links}\n`;
}
