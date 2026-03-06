export async function extractTwitter(url: string): Promise<string> {
  const match = url.match(/\/(\w+)\/status\/(\d+)/);
  if (!match) throw new Error('Invalid Twitter/X URL');

  const [, handle, id] = match;
  const res = await fetch(`https://api.fxtwitter.com/${handle}/status/${id}`);

  if (!res.ok) throw new Error(`fxtwitter API error: ${res.status}`);

  const data = await res.json();
  const tweet = data.tweet;

  let content = `**${tweet.author.name}** (@${tweet.author.screen_name})\n`;
  content += `${tweet.created_at}\n\n`;
  content += tweet.text;

  // Follow t.co links embedded in the tweet (cap at 2)
  const links: string[] = tweet.text?.match(/https?:\/\/[^\s]+/g) || [];
  const tcoLinks = links.filter((l) => l.includes('t.co')).slice(0, 2);

  for (const link of tcoLinks) {
    try {
      const { extractWeb } = await import('./web.ts');
      const linkedContent = await extractWeb(link);
      content += `\n\n---\n## Linked Article\n${linkedContent}`;
    } catch {
      // Ignore link extraction failures
    }
  }

  return content;
}
