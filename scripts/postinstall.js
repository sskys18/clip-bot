// Patch Telegraf's redactToken to handle Bun's readonly Error.message
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const file = 'node_modules/telegraf/lib/core/network/client.js';
if (!existsSync(file)) process.exit(0);

const lines = readFileSync(file, 'utf-8').split('\n');
let patched = false;

for (let i = 0; i < lines.length; i++) {
  if (lines[i].includes('function redactToken(error)') &&
      i + 1 < lines.length &&
      lines[i + 1].includes('error.message = error.message.replace') &&
      !lines[i + 1].includes('try {')) {
    // Wrap the assignment in try/catch, preserving the original line otherwise
    lines[i + 1] = lines[i + 1]
      .replace('    error.message', '    try { error.message')
      .replace(/;\s*$/, '; } catch {}');
    patched = true;
    break;
  }
}

if (patched) {
  writeFileSync(file, lines.join('\n'));
  console.log('Patched telegraf redactToken for Bun compatibility');
}
