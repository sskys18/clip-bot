// --- Per-user GitHub config ---

export interface GitConfig {
  token: string;
  repo: string;
}

const userConfigs: Record<string, GitConfig> = JSON.parse(process.env.USER_CONFIG || '{}');

export function getGitConfig(userId: number): GitConfig {
  const config = userConfigs[String(userId)];
  if (!config) {
    throw new Error(`No GitHub config found for user ${userId}. Add them to USER_CONFIG.`);
  }
  return config;
}

// --- Helpers ---

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

// --- Read operations ---

export async function fetchFile(path: string, config: GitConfig): Promise<string | null> {
  const apiUrl = `https://api.github.com/repos/${config.repo}/contents/${encodePath(path)}`;
  const res = await fetch(apiUrl, {
    headers: {
      Authorization: `token ${config.token}`,
      Accept: 'application/vnd.github.raw',
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const err: any = await res.json().catch(() => ({}));
    throw new Error(`GitHub API error: ${res.status} — ${err.message || 'unknown'}`);
  }
  return await res.text();
}

export async function listFolder(path: string, config: GitConfig): Promise<string[]> {
  const apiUrl = `https://api.github.com/repos/${config.repo}/contents/${encodePath(path)}`;
  const res = await fetch(apiUrl, {
    headers: { Authorization: `token ${config.token}` },
  });
  if (res.status === 404) return [];
  if (!res.ok) {
    const err: any = await res.json().catch(() => ({}));
    throw new Error(`GitHub API error: ${res.status} — ${err.message || 'unknown'}`);
  }
  const items: Array<{ path: string; type: string }> = await res.json();
  const files: string[] = [];
  for (const item of items) {
    if (item.type === 'file') {
      files.push(item.path);
    } else if (item.type === 'dir') {
      const nested = await listFolder(item.path, config);
      files.push(...nested);
    }
  }
  return files;
}

// --- Tree operations ---

export async function getRepoTree(config: GitConfig): Promise<string[]> {
  const apiUrl = `https://api.github.com/repos/${config.repo}/git/trees/main?recursive=1`;
  const res = await fetch(apiUrl, {
    headers: { Authorization: `token ${config.token}` },
  });
  if (!res.ok) {
    const err: any = await res.json().catch(() => ({}));
    throw new Error(`GitHub Trees API error: ${res.status} — ${err.message || 'unknown'}`);
  }
  const data: { tree: Array<{ path: string; type: string }> } = await res.json();
  return data.tree
    .filter(item => item.type === 'blob' && item.path.endsWith('.md'))
    .map(item => item.path);
}

// --- Write operations ---

export async function commitFile(path: string, content: string, message: string, config: GitConfig): Promise<void> {
  const apiUrl = `https://api.github.com/repos/${config.repo}/contents/${encodePath(path)}`;
  const res = await fetch(apiUrl, {
    method: 'PUT',
    headers: {
      Authorization: `token ${config.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message,
      content: Buffer.from(content, 'utf-8').toString('base64'),
      branch: 'main',
    }),
  });
  if (!res.ok) {
    const err: any = await res.json().catch(() => ({}));
    throw new Error(`GitHub API error: ${res.status} — ${err.message || 'unknown'}`);
  }
}

export async function commitToGitHub(filename: string, content: string, config: GitConfig, folder: string = 'Resource/inbox'): Promise<string> {
  let safeName = filename
    .replace(/[?/\\:*"<>|]/g, '')
    .replace(/\s+/g, '_')
    .substring(0, 80);

  if (!safeName.endsWith('.md')) safeName += '.md';

  let finalName = safeName;
  let counter = 1;

  // Try until we find a name that doesn't collide
  while (true) {
    const filePath = `${folder}/${finalName}`;
    const apiUrl = `https://api.github.com/repos/${config.repo}/contents/${encodePath(filePath)}`;

    // Check if file exists
    const check = await fetch(apiUrl, {
      headers: { Authorization: `token ${config.token}` },
    });

    if (check.status === 404) {
      // File doesn't exist — create it
      const res = await fetch(apiUrl, {
        method: 'PUT',
        headers: {
          Authorization: `token ${config.token}`,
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
