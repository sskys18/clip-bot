# Folder Restructure & Hybrid Phase 2

## Problem

All bot-generated content goes to `Resource/inbox/`, then Phase 2 blanket-excludes that entire folder. This means:
- Career research and applications are mixed with web clips
- Phase 2 can't leverage past research or applications as context
- Doesn't follow PARA method — career content is an Area, not a Resource

## Design

### New Folder Structure

| Content Type | Old Path | New Path |
|---|---|---|
| Web clips | `Resource/inbox/{name}.md` | `Resource/inbox/{name}.md` (unchanged) |
| Company research | `Resource/inbox/{Company}_기업분석.md` | `Area/Transition/research/{Company}_기업분석.md` |
| Application materials | `Resource/inbox/{Company}_이력서.md` etc. | `Area/Transition/applications/{Company}_{type}.md` |

### Code Changes

#### 1. `src/git.ts` — `commitToGitHub`

Add a `folder` parameter (default: `Resource/inbox`):

```ts
export async function commitToGitHub(
  filename: string,
  content: string,
  config: GitConfig,
  folder: string = 'Resource/inbox',
): Promise<string>
```

Replace hardcoded `Resource/inbox/` with `${folder}/`.

#### 2. `src/index.ts` — Path constants and call sites

- Clips: `commitToGitHub(name, content, config)` — uses default `Resource/inbox`
- Research: `commitToGitHub(name, content, config, 'Area/Transition/research')`
- Applications: `commitToGitHub(name, content, config, 'Area/Transition/applications')`
- Research cache path: `Area/Transition/research/${sanitized}_기업분석.md`

#### 3. `src/index.ts` — Phase 2 filter removal

Remove:
```ts
const filteredEntries = entries.filter(e => !e.path.startsWith('Resource/inbox/'));
```

Use `entries` directly in `selectFiles()` — let Claude decide what's relevant from the entire vault.

#### 4. Migration script

A one-time script (`scripts/migrate-folders.ts`) that:
1. Lists files in `Resource/inbox/` via GitHub API
2. Identifies `*_기업분석.md` → move to `Area/Transition/research/`
3. Identifies application files (source/application tag) → move to `Area/Transition/applications/`
4. GitHub API doesn't have "move" — so: fetch content, create at new path, delete old path

## Non-changes

- Vault index (`src/vault-index.ts`) — no changes needed, it indexes the whole repo tree
- `selectFiles()` — no changes needed, it already works on any entries passed to it
- Tags in frontmatter — keep existing `source/research`, `source/application`, `area/transition` tags
