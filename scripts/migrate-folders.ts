/**
 * One-time migration: move career files from Resource/inbox/ to new PARA folders.
 *
 * - *_기업분석.md → Area/transition/research/
 * - Files with source/application tag → Area/transition/applications/
 *
 * Usage: bun scripts/migrate-folders.ts
 */

const GITHUB_TOKEN = process.env.GITHUB_TOKEN!;
const GITHUB_REPO = process.env.GITHUB_REPO!;

if (!GITHUB_TOKEN || !GITHUB_REPO) {
  console.error('Set GITHUB_TOKEN and GITHUB_REPO env vars');
  process.exit(1);
}

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

async function listFolder(folder: string): Promise<Array<{ path: string; sha: string }>> {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodePath(folder)}`;
  const res = await fetch(url, {
    headers: { Authorization: `token ${GITHUB_TOKEN}` },
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`list ${folder}: ${res.status}`);
  const items: Array<{ path: string; sha: string; type: string }> = await res.json();
  return items.filter(i => i.type === 'file').map(i => ({ path: i.path, sha: i.sha }));
}

async function fetchContent(path: string): Promise<string> {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodePath(path)}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `token ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github.raw',
    },
  });
  if (!res.ok) throw new Error(`fetch ${path}: ${res.status}`);
  return res.text();
}

async function createFile(path: string, content: string, message: string): Promise<void> {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodePath(path)}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `token ${GITHUB_TOKEN}`,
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

async function deleteFile(path: string, sha: string, message: string): Promise<void> {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${encodePath(path)}`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: {
      Authorization: `token ${GITHUB_TOKEN}`,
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

async function main() {
  console.log(`Scanning Resource/inbox/ in ${GITHUB_REPO}...`);
  const files = await listFolder('Resource/inbox');
  console.log(`Found ${files.length} files`);

  let moved = 0;

  for (const file of files) {
    const filename = file.path.split('/').pop()!;

    if (isResearch(filename)) {
      const newPath = `Area/transition/research/${filename}`;
      console.log(`[research] ${file.path} → ${newPath}`);
      const content = await fetchContent(file.path);
      await createFile(newPath, content, `migrate: ${filename} → Area/transition/research/`);
      await deleteFile(file.path, file.sha, `migrate: remove ${filename} from Resource/inbox/`);
      moved++;
      continue;
    }

    // Check content for application tag
    const content = await fetchContent(file.path);
    if (isApplication(content)) {
      const newPath = `Area/transition/applications/${filename}`;
      console.log(`[application] ${file.path} → ${newPath}`);
      await createFile(newPath, content, `migrate: ${filename} → Area/transition/applications/`);
      await deleteFile(file.path, file.sha, `migrate: remove ${filename} from Resource/inbox/`);
      moved++;
      continue;
    }
  }

  console.log(`\nDone. Moved ${moved} files.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
