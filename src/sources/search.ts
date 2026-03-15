import { JSDOM } from 'jsdom';

/**
 * Scrapes DuckDuckGo HTML search results to discover URLs.
 * No API key required.
 */
export async function searchWeb(query: string, maxResults = 5): Promise<string[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
        'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) throw new Error(`DuckDuckGo search failed: ${res.status}`);

  const html = await res.text();
  const dom = new JSDOM(html);
  const doc = dom.window.document;

  const links = doc.querySelectorAll('a.result__a');
  const urls: string[] = [];

  for (const link of links) {
    if (urls.length >= maxResults) break;

    const href = link.getAttribute('href');
    if (!href) continue;

    // DDG wraps URLs in a redirect — extract the actual URL
    let actual: string;
    try {
      const parsed = new URL(href, 'https://duckduckgo.com');
      const uddg = parsed.searchParams.get('uddg');
      actual = uddg ? decodeURIComponent(uddg) : href;
    } catch {
      actual = href;
    }

    // Filter out DDG internal links and duplicates
    if (actual.startsWith('https://duckduckgo.com')) continue;
    if (!actual.startsWith('http')) continue;
    if (urls.includes(actual)) continue;

    urls.push(actual);
  }

  return urls;
}
