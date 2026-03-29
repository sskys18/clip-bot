/**
 * One-time migration: move career files from Resource/inbox/ to new PARA folders.
 *
 * - *_기업분석.md → Area/transition/research/
 * - Files with source/application tag → Area/transition/applications/
 *
 * Usage: bun scripts/migrate-folders.ts
 */

// Support both USER_CONFIG (server) and standalone env vars
interface RepoConfig { token: string; repo: string }
const configs: RepoConfig[] = [];

const userConfig = process.env.USER_CONFIG;
if (userConfig) {
  const parsed: Record<string, RepoConfig> = JSON.parse(userConfig);
  const seen = new Set<string>();
  for (const cfg of Object.values(parsed)) {
    if (!seen.has(cfg.repo)) {
      seen.add(cfg.repo);
      configs.push(cfg);
    }
  }
} else if (process.env.GITHUB_TOKEN && process.env.GITHUB_REPO) {
  configs.push({ token: process.env.GITHUB_TOKEN, repo: process.env.GITHUB_REPO });
} else {
  console.error('Set USER_CONFIG or GITHUB_TOKEN + GITHUB_REPO env vars');
  process.exit(1);
}

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

async function listFolder(folder: string, cfg: RepoConfig): Promise<Array<{ path: string; sha: string }>> {
  const url = `https://api.github.com/repos/${cfg.repo}/contents/${encodePath(folder)}`;
  const res = await fetch(url, {
    headers: { Authorization: `token ${cfg.token}` },
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`list ${folder}: ${res.status}`);
  const items: Array<{ path: string; sha: string; type: string }> = await res.json();
  return items.filter(i => i.type === 'file').map(i => ({ path: i.path, sha: i.sha }));
}

async function fetchContent(path: string, cfg: RepoConfig): Promise<string> {
  const url = `https://api.github.com/repos/${cfg.repo}/contents/${encodePath(path)}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `token ${cfg.token}`,
      Accept: 'application/vnd.github.raw',
    },
  });
  if (!res.ok) throw new Error(`fetch ${path}: ${res.status}`);
  return res.text();
}

async function createFile(path: string, content: string, message: string, cfg: RepoConfig): Promise<void> {
  const url = `https://api.github.com/repos/${cfg.repo}/contents/${encodePath(path)}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `token ${cfg.token}`,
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
    throw new Error(`create ${path}: ${res.status} — ${err.message}`);
  }
}

async function deleteFile(path: string, sha: string, message: string, cfg: RepoConfig): Promise<void> {
  const url = `https://api.github.com/repos/${cfg.repo}/contents/${encodePath(path)}`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: {
      Authorization: `token ${cfg.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message, sha, branch: 'main' }),
  });
  if (!res.ok) {
    const err: any = await res.json().catch(() => ({}));
    throw new Error(`delete ${path}: ${res.status} — ${err.message}`);
  }
}

function isResearch(filename: string): boolean {
  return filename.endsWith('_기업분석.md');
}

function isApplication(content: string): boolean {
  return /^\s*-\s+source\/application/m.test(content);
}

async function migrateRepo(cfg: RepoConfig) {
  console.log(`\n=== Scanning Resource/inbox/ in ${cfg.repo} ===`);
  const files = await listFolder('Resource/inbox', cfg);
  console.log(`Found ${files.length} files`);

  let moved = 0;

  for (const file of files) {
    const filename = file.path.split('/').pop()!;

    if (isResearch(filename)) {
      const newPath = `Area/transition/research/${filename}`;
      console.log(`[research] ${file.path} → ${newPath}`);
      const content = await fetchContent(file.path, cfg);
      await createFile(newPath, content, `migrate: ${filename} → Area/transition/research/`, cfg);
      await deleteFile(file.path, file.sha, `migrate: remove ${filename} from Resource/inbox/`, cfg);
      moved++;
      continue;
    }

    const content = await fetchContent(file.path, cfg);
    if (isApplication(content)) {
      const newPath = `Area/transition/applications/${filename}`;
      console.log(`[application] ${file.path} → ${newPath}`);
      await createFile(newPath, content, `migrate: ${filename} → Area/transition/applications/`, cfg);
      await deleteFile(file.path, file.sha, `migrate: remove ${filename} from Resource/inbox/`, cfg);
      moved++;
      continue;
    }
  }

  console.log(`Done. Moved ${moved} files in ${cfg.repo}.`);
}

async function main() {
  for (const cfg of configs) {
    await migrateRepo(cfg);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
