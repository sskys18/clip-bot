import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const PROJECT_ROOT = resolve(import.meta.dirname, '../..');
const EXTRACT_SCRIPT = resolve(PROJECT_ROOT, 'scripts/extract_pdf.py');
const VENV_PYTHON = resolve(PROJECT_ROOT, '.venv/bin/python3');
const PYTHON = existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3';

interface PdfResult {
  title?: string;
  text: string;
}

export async function extractPdf(url: string): Promise<string> {
  const raw = execFileSync(PYTHON, [EXTRACT_SCRIPT, url], {
    encoding: 'utf-8',
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });

  const result: PdfResult = JSON.parse(raw);

  let content = '';
  if (result.title) content += `# ${result.title}\n\n`;
  content += result.text;
  return content;
}
