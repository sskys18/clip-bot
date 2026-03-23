// Usage: bun run src/test-clip.ts [--extract-only] <url>
import 'dotenv/config';
import { detect } from './sources/detector.ts';
import { extractTwitter } from './sources/twitter.ts';
import { extractYouTube } from './sources/youtube.ts';
import { extractWeb } from './sources/web.ts';
import { clip } from './clipper.ts';
import { getGitConfig } from './git.ts';

const extractOnly = process.argv.includes('--extract-only');
const url = process.argv.filter(a => !a.startsWith('--')).at(-1);
if (!url || url.endsWith('test-clip.ts')) {
  console.error('Usage: bun run src/test-clip.ts [--extract-only] <url>');
  process.exit(1);
}

const sourceType = detect(url);
console.log(`Source type: ${sourceType}`);

// Extract
let extracted = '';
switch (sourceType) {
  case 'twitter':
    extracted = await extractTwitter(url);
    break;
  case 'youtube':
    extracted = await extractYouTube(url);
    break;
  default:
    extracted = await extractWeb(url);
    break;
}
console.log(`Extracted ${extracted.length} chars`);
console.log(extracted);
console.log('---');

if (extractOnly) {
  console.log('(--extract-only: skipping Claude API call)');
  process.exit(0);
}

// Clip via Claude
const gitConfig = getGitConfig(7934984018);
const note = await clip(url, extracted, sourceType, gitConfig);
console.log(`Filename: ${note.filename}`);
console.log(note.content.substring(0, 1000));
