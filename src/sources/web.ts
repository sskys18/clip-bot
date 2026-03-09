import { Readability } from '@mozilla/readability';
import { JSDOM } from 'jsdom';

export async function extractWeb(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
        'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) throw new Error(`Fetch failed: ${res.status}`);

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('text/html')) {
    const text = await res.text();
    return text.substring(0, 5000);
  }

  const html = await res.text();
  const dom = new JSDOM(html, { url });
  const reader = new Readability(dom.window.document);
  const article = reader.parse();

  if (!article || article.textContent.trim().length < 100) {
    // Readability got nothing useful — send raw text for JS-rendered SPAs
    const text = dom.window.document.body?.textContent || html;
    return text.substring(0, 10000);
  }

  let content = '';
  if (article.title) content += `# ${article.title}\n\n`;
  if (article.byline) content += `**Author:** ${article.byline}\n`;
  content += `\n${article.textContent}`;

  return content;
}
