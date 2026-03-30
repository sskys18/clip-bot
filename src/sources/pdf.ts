import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';

const PROJECT_ROOT = resolve(import.meta.dirname, '../..');
const EXTRACT_SCRIPT = resolve(PROJECT_ROOT, 'scripts/extract_pdf.py');
const VENV_PYTHON = resolve(PROJECT_ROOT, '.venv/bin/python3');
const PYTHON = existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3';

interface PdfResult {
  title?: string;
  text: string;
}

/** Extract text from a PDF URL */
export async function extractPdf(url: string): Promise<string> {
  const raw = execFileSync(PYTHON, [EXTRACT_SCRIPT, url], {
    encoding: 'utf-8',
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });

  return formatResult(JSON.parse(raw));
}

/** Extract text from a PDF buffer (e.g. Telegram file download) */
export async function extractPdfBuffer(buffer: Buffer, filename?: string): Promise<string> {
  const tmpPath = join(tmpdir(), `clip-${Date.now()}-${filename || 'upload.pdf'}`);
  try {
    writeFileSync(tmpPath, buffer);
    const raw = execFileSync(PYTHON, [EXTRACT_SCRIPT, tmpPath], {
      encoding: 'utf-8',
      timeout: 60_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return formatResult(JSON.parse(raw));
  } finally {
    try { unlinkSync(tmpPath); } catch {}
  }
}

function formatResult(result: PdfResult): string {
  let content = '';
  if (result.title) content += `# ${result.title}\n\n`;
  content += result.text;
  return content;
}
