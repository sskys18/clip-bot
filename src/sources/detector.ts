export type SourceType = 'youtube' | 'twitter' | 'pdf' | 'substack' | 'blog' | 'article' | 'note';

export function detect(input: string | undefined): SourceType {
  if (!input?.startsWith('http')) return 'note';

  try {
    const url = new URL(input);
    const host = url.hostname.replace('www.', '');
    const path = url.pathname;

    if (['youtube.com', 'youtu.be', 'm.youtube.com'].includes(host)) return 'youtube';
    if (['x.com', 'twitter.com'].includes(host)) return 'twitter';
    if (path.endsWith('.pdf')) return 'pdf';
    if (host.includes('substack.com')) return 'substack';
    if (path.match(/\/(blog|insights|research|news)\//)) return 'blog';

    return 'article';
  } catch {
    return 'note';
  }
}
