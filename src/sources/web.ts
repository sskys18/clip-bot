import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { Readability } from '@mozilla/readability';
import { JSDOM } from 'jsdom';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PROJECT_ROOT = resolve(import.meta.dirname, '../..');
const EXTRACT_SCRIPT = resolve(PROJECT_ROOT, 'scripts/extract.py');
const VENV_PYTHON = resolve(PROJECT_ROOT, '.venv/bin/python3');
const PYTHON = existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3';
const LIGHTPANDA = resolve(PROJECT_ROOT, 'bin/lightpanda');

/** Domains that require JS rendering (skip Tier 1+2, go straight to Lightpanda) */
const JS_REQUIRED_HOSTS = ['linkedin.com', 'www.linkedin.com', 'kr.linkedin.com', 'toss.im'];

interface PyResult {
  title?: string;
  author?: string;
  text: string;
}

/** Tier 1: Python sidecar (Scrapling + Trafilatura) */
async function extractWithPython(url: string): Promise<PyResult | null> {
  try {
    const { stdout } = await execFileAsync(PYTHON, [EXTRACT_SCRIPT, url], {
      encoding: 'utf-8',
      timeout: 60_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    const result: PyResult = JSON.parse(stdout);
    if (result.text && result.text.trim().length >= 200) {
      return result;
    }
    return null;
  } catch {
    return null;
  }
}

/** Tier 2: JS fallback (JSDOM + Readability) with improved DOM cleaning */
async function extractWithJS(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
        'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) throw new Error(`Fetch failed: ${res.status}`);

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('text/html')) {
    const text = await res.text();
    return text.substring(0, 5000);
  }

  const html = await res.text();
  const dom = new JSDOM(html, { url });
  const doc = dom.window.document;

  // Clean DOM before Readability
  for (const sel of ['nav', 'footer', 'header', 'script', 'style', 'noscript', '.sidebar', '.comments']) {
    doc.querySelectorAll(sel).forEach((el: Element) => el.remove());
  }

  const reader = new Readability(doc);
  const article = reader.parse();

  if (article && article.textContent.trim().length >= 100) {
    let content = '';
    if (article.title) content += `# ${article.title}\n\n`;
    if (article.byline) content += `**Author:** ${article.byline}\n`;
    content += `\n${article.textContent}`;
    return content;
  }

  // Targeted selector fallback
  const freshDom = new JSDOM(html, { url });
  const freshDoc = freshDom.window.document;
  for (const sel of ['article', 'main', '[role="main"]', '.post-content', '.article-body']) {
    const el = freshDoc.querySelector(sel);
    if (el && el.textContent && el.textContent.trim().length >= 200) {
      return el.textContent.trim().substring(0, 10_000);
    }
  }

  // Last resort: body text
  const text = freshDoc.body?.textContent || html;
  return text.substring(0, 10_000);
}

function formatPyResult(result: PyResult): string {
  let content = '';
  if (result.title) content += `# ${result.title}\n\n`;
  if (result.author) content += `**Author:** ${result.author}\n`;
  content += `\n${result.text}`;
  return content;
}

/** Tier 3: Lightpanda headless browser (for JS-rendered pages) */
async function extractWithLightpanda(url: string): Promise<string | null> {
  if (!existsSync(LIGHTPANDA)) return null;
  try {
    const { stdout } = await execFileAsync(LIGHTPANDA, [
      'fetch', '--dump', 'markdown',
      '--http-timeout', '30000',
      '--wait-until', 'networkidle',
      url,
    ], {
      encoding: 'utf-8',
      timeout: 45_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    const text = stdout.trim();
    if (text.length >= 200) return text;
    return null;
  } catch {
    return null;
  }
}

function needsJsRendering(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace('www.', '');
    return JS_REQUIRED_HOSTS.some(h => h.replace('www.', '') === host || host.endsWith('.' + h.replace('www.', '')));
  } catch {
    return false;
  }
}

export async function extractWeb(url: string): Promise<string> {
  // JS-heavy domains: skip straight to Lightpanda
  if (needsJsRendering(url)) {
    const lpResult = await extractWithLightpanda(url);
    if (lpResult) return lpResult;
  }

  // Tier 1: Python sidecar
  const pyResult = await extractWithPython(url);
  if (pyResult) {
    return formatPyResult(pyResult);
  }

  // Tier 2: JS fallback
  const jsResult = await extractWithJS(url);
  if (jsResult.trim().length >= 200) {
    return jsResult;
  }

  // Tier 3: Lightpanda fallback for JS-rendered pages
  const lpResult = await extractWithLightpanda(url);
  if (lpResult) return lpResult;

  return jsResult;
}
