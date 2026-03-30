import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fetchFile, getRepoTree } from './git.ts';
import { callClaude } from './claude.ts';
import type { GitConfig } from './git.ts';

function getIndexPath(repo: string): string {
  return `vault-index-${repo.replace(/\//g, '-')}.json`;
}

const INDEX_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface VaultEntry {
  path: string;
  tags: string[];
  date: string | null;
  firstLines: string;
}

interface IndexCache {
  timestamp: number;
  entries: VaultEntry[];
}

// In-memory index per repo
const indexes = new Map<string, VaultEntry[]>();

function parseFrontmatter(content: string): { tags: string[]; date: string | null; body: string } {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  if (!match) return { tags: [], date: null, body: content };

  const fm = match[1];
  const body = match[2];

  const tags: string[] = [];
  const tagSection = fm.match(/tags:\s*\n((?:\s+-\s+.*\n?)*)/);
  if (tagSection) {
    const tagLines = tagSection[1].matchAll(/^\s+-\s+(.+)$/gm);
    for (const m of tagLines) tags.push(m[1].trim());
  }

  const dateMatch = fm.match(/^date:\s*(\d{4}-\d{2}-\d{2})/m);
  const date = dateMatch?.[1] ?? null;

  return { tags, date, body };
}

function getFirstLines(body: string, n: number = 3): string {
  return body
    .split('\n')
    .filter(line => line.trim().length > 0)
    .slice(0, n)
    .join('\n');
}

const EXCLUDED_PREFIXES = ['Daily/', '.claude/', 'docs/', 'Area/Transition/'];

export async function buildIndex(config: GitConfig, onProgress?: (msg: string) => void): Promise<VaultEntry[]> {
  onProgress?.('Fetching file tree...');
  const allPaths = await getRepoTree(config);
  const paths = allPaths.filter(p => !EXCLUDED_PREFIXES.some(prefix => p.startsWith(prefix)));
  onProgress?.(`Found ${paths.length} markdown files (${allPaths.length - paths.length} excluded)`);

  const entries: VaultEntry[] = [];
  const BATCH_SIZE = 20;

  for (let i = 0; i < paths.length; i += BATCH_SIZE) {
    const batch = paths.slice(i, i + BATCH_SIZE);
    onProgress?.(`Indexing ${i + 1}-${Math.min(i + BATCH_SIZE, paths.length)} of ${paths.length}...`);

    const results = await Promise.all(
      batch.map(async (path) => {
        try {
          const content = await fetchFile(path, config);
          if (!content) return null;
          const { tags, date, body } = parseFrontmatter(content);
          return { path, tags, date, firstLines: getFirstLines(body) };
        } catch {
          return null;
        }
      })
    );

    for (const entry of results) {
      if (entry) entries.push(entry);
    }
  }

  const cache: IndexCache = { timestamp: Date.now(), entries };
  writeFileSync(getIndexPath(config.repo), JSON.stringify(cache));

  indexes.set(config.repo, entries);
  onProgress?.(`Index complete: ${entries.length} files`);

  return entries;
}

export async function getIndex(config: GitConfig): Promise<VaultEntry[]> {
  const cached = indexes.get(config.repo);
  if (cached) return cached;

  const indexPath = getIndexPath(config.repo);
  if (existsSync(indexPath)) {
    try {
      const raw = readFileSync(indexPath, 'utf-8');
      const cache: IndexCache = JSON.parse(raw);
      if (Date.now() - cache.timestamp < INDEX_MAX_AGE_MS) {
        indexes.set(config.repo, cache.entries);
        return cache.entries;
      }
    } catch { /* ignore corrupt cache */ }
  }

  return buildIndex(config);
}

export function addToIndex(config: GitConfig, entry: VaultEntry): void {
  const entries = indexes.get(config.repo);
  if (!entries) return;
  entries.push(entry);

  const cache: IndexCache = { timestamp: Date.now(), entries };
  writeFileSync(getIndexPath(config.repo), JSON.stringify(cache));
}

export function parseAndAddToIndex(config: GitConfig, path: string, content: string): void {
  const { tags, date, body } = parseFrontmatter(content);
  addToIndex(config, { path, tags, date, firstLines: getFirstLines(body) });
}

export function serializeIndex(entries: VaultEntry[]): string {
  return entries
    .map(e => {
      const tags = e.tags.length > 0 ? ` [${e.tags.join(', ')}]` : '';
      const date = e.date ? ` (${e.date})` : '';
      return `${e.path}${date}${tags}\n  ${e.firstLines.replace(/\n/g, '\n  ')}`;
    })
    .join('\n\n');
}

const FILE_SELECTION_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    paths: { type: 'array', items: { type: 'string' } },
  },
  required: ['paths'],
});

export async function selectFiles(
  query: string,
  entries: VaultEntry[],
  maxFiles: number = 10,
): Promise<string[]> {
  const indexText = serializeIndex(entries);

  const prompt = `You are a file selector for an Obsidian vault. Given a query and a list of all files in the vault, pick the ${maxFiles} most relevant files.

## Vault Index

${indexText}

## Query

${query}

Return ONLY the file paths that are relevant. If fewer than ${maxFiles} are relevant, return fewer. Return an empty array if nothing matches.`;

  const result = await callClaude(prompt, FILE_SELECTION_SCHEMA, undefined, 5);
  return result.data.paths;
}
