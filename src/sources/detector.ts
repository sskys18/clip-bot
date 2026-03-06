export type SourceType = 'youtube' | 'twitter' | 'pdf' | 'substack' | 'article' | 'web' | 'plaintext';

export function detect(input: string | undefined): SourceType {
  if (!input?.startsWith('http')) return 'plaintext';

  try {
    const url = new URL(input);
    const host = url.hostname.replace('www.', '');
    const path = url.pathname;

    if (['youtube.com', 'youtu.be', 'm.youtube.com'].includes(host)) return 'youtube';
    if (['x.com', 'twitter.com'].includes(host)) return 'twitter';
    if (path.endsWith('.pdf')) return 'pdf';
    if (host.includes('substack.com') || path.match(/\/p\/[\w-]+/)) return 'substack';
    if (path.match(/\/(blog|insights|research|news|article)\//)) return 'article';

    return 'web';
  } catch {
    return 'plaintext';
  }
}
