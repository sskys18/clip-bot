// Patch Telegraf's redactToken to handle Bun's readonly Error.message
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const file = 'node_modules/telegraf/lib/core/network/client.js';
if (!existsSync(file)) process.exit(0);

let code = readFileSync(file, 'utf-8');
const unpatched = '    error.message = error.message.replace';
const patched = '    try { error.message = error.message.replace';

if (code.includes(unpatched) && !code.includes(patched)) {
  code = code.replace(
    /^(function redactToken\(error\) \{\n)    error\.message = error\.message\.replace\(.*?\);\n    throw error;/m,
    '$1    try { error.message = error.message.replace(/\\/(bot|user)(\\d+):[^/]+\\//, \'/$1$2:[REDACTED]/\'); } catch {}\n    throw error;'
  );
  writeFileSync(file, code);
  console.log('Patched telegraf redactToken for Bun compatibility');
}
