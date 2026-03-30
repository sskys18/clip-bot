// Patch Telegraf's redactToken to handle Bun's readonly Error.message
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const file = 'node_modules/telegraf/lib/core/network/client.js';
if (!existsSync(file)) process.exit(0);

let code = readFileSync(file, 'utf-8');

const original = `function redactToken(error) {
    error.message = error.message.replace`;

const replacement = `function redactToken(error) {
    try { error.message = error.message.replace`;

if (code.includes(original) && !code.includes(replacement)) {
  // Simple string replace — no regex, no $1/$2 issues
  code = code.replace(
    '    error.message = error.message.replace(/\\/(bot|user)(\\d+):[^/]+\\//, \'/$1$2:[REDACTED]/\');\n    throw error;',
    '    try { error.message = error.message.replace(/\\/(bot|user)(\\d+):[^/]+\\//, \'/$1$2:[REDACTED]/\'); } catch {}\n    throw error;',
  );
  writeFileSync(file, code);
  console.log('Patched telegraf redactToken for Bun compatibility');
}
