const GITHUB_TOKEN = process.env.GITHUB_TOKEN!;
const GITHUB_REPO = process.env.GITHUB_REPO!;

export async function commitToGitHub(filename: string, content: string): Promise<string> {
  let safeName = filename
    .replace(/[?/\\:*"<>|]/g, '')
    .replace(/\s+/g, '_')
    .substring(0, 80);

  if (!safeName.endsWith('.md')) safeName += '.md';

  let finalName = safeName;
  let counter = 1;

  // Try until we find a name that doesn't collide
  while (true) {
    const filePath = `Resource/inbox/${finalName}`;
    const apiUrl = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodeURIComponent(filePath)}`;

    // Check if file exists
    const check = await fetch(apiUrl, {
      headers: { Authorization: `token ${GITHUB_TOKEN}` },
    });

    if (check.status === 404) {
      // File doesn't exist — create it
      const res = await fetch(apiUrl, {
        method: 'PUT',
        headers: {
          Authorization: `token ${GITHUB_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: `clip: ${finalName.replace(/\.md$/, '')}`,
          content: Buffer.from(content, 'utf-8').toString('base64'),
          branch: 'main',
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(`GitHub API error: ${res.status} — ${err.message}`);
      }

      return filePath;
    }

    if (check.ok) {
      // File exists — try next name
      const base = safeName.replace(/\.md$/, '');
      finalName = `${base}_${++counter}.md`;
      continue;
    }

    // Unexpected status
    const err: any = await check.json().catch(() => ({}));
    throw new Error(`GitHub API error: ${check.status} — ${err.message || 'unknown'}`);
  }
}
