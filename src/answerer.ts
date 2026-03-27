import { callClaude } from './claude.ts';
import { fetchFile } from './git.ts';
import { getIndex, selectFiles } from './vault-index.ts';
import type { GitConfig } from './git.ts';

const MAX_FILE_BYTES = 50 * 1024;    // 50KB per file
const MAX_TOTAL_BYTES = 200 * 1024;  // 200KB total

const ANSWER_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    answer: { type: 'string' },
  },
  required: ['answer'],
});

export async function answerQuestion(
  question: string,
  config: GitConfig,
): Promise<string> {
  // Step 1: Get index and select relevant files
  const entries = await getIndex(config);
  const paths = await selectFiles(question, entries);

  if (paths.length === 0) {
    return '관련 노트를 찾지 못했습니다.';
  }

  // Step 2: Fetch selected files (with size guardrails)
  const files: Array<{ path: string; content: string }> = [];
  let totalBytes = 0;
  for (const path of paths) {
    try {
      const content = await fetchFile(path, config);
      if (!content) continue;
      const bytes = new TextEncoder().encode(content).length;
      if (bytes > MAX_FILE_BYTES) continue;
      if (totalBytes + bytes > MAX_TOTAL_BYTES) break;
      totalBytes += bytes;
      files.push({ path, content });
    } catch { /* skip unreadable files */ }
  }

  if (files.length === 0) {
    return '관련 노트를 찾지 못했습니다.';
  }

  // Step 3: Claude answers grounded in the notes
  const notesSection = files
    .map(f => `### ${f.path}\n\n${f.content}`)
    .join('\n\n---\n\n');

  const prompt = `You are a personal knowledge assistant. Answer the user's question based ONLY on the notes provided below. Cite notes using [[Note_Name]] wiki-link format (use the filename without extension and path).

Reply in the same language the user used (Korean or English).

## Notes

${notesSection}

## Question

${question}`;

  const result = await callClaude(prompt, ANSWER_SCHEMA, undefined, 3);
  return result.data.answer;
}
