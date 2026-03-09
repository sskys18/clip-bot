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
  content += tweet.text || '';

  // Include Twitter Article content (long-form posts)
  if (tweet.article?.content?.blocks?.length) {
    if (tweet.article.title) {
      content += `\n\n# ${tweet.article.title}\n\n`;
    }
    for (const block of tweet.article.content.blocks) {
      if (block.type === 'header-two') {
        content += `\n## ${block.text}\n\n`;
      } else if (block.type === 'atomic') {
        // skip atomic blocks (embedded media placeholders)
      } else {
        content += `${block.text}\n\n`;
      }
    }
  }

  // Include media (images, videos)
  if (tweet.media?.photos?.length) {
    content += '\n\n**Images:**\n';
    for (const photo of tweet.media.photos) {
      content += `- ${photo.url}`;
      if (photo.altText) content += ` (${photo.altText})`;
      content += '\n';
    }
  }
  if (tweet.media?.videos?.length) {
    content += '\n\n**Videos:**\n';
    for (const video of tweet.media.videos) {
      content += `- ${video.url || video.thumbnail_url}\n`;
    }
  }

  // Include quoted tweet
  if (tweet.quote) {
    content += `\n\n**Quoted tweet** (@${tweet.quote.author?.screen_name}):\n`;
    content += tweet.quote.text || '';
  }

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
