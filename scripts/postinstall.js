// Patch Telegraf's redactToken to handle Bun's readonly Error.message
// Uses Python to avoid Bun template literal issues with $1/$2
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const file = 'node_modules/telegraf/lib/core/network/client.js';
if (!existsSync(file)) process.exit(0);

const script = `
import sys
with open("${file}") as f:
    lines = f.readlines()
for i, line in enumerate(lines):
    if "function redactToken(error)" in line:
        next_line = lines[i + 1]
        if "try {" not in next_line:
            d = chr(36)
            lines[i + 1] = f"    try {{ error.message = error.message.replace(/\\\\/(bot|user)(\\\\d+):[^/]+\\\\//, \\"/{d}1{d}2:[REDACTED]/\\"); }} catch {{}}" + chr(10)
            with open("${file}", "w") as f:
                f.writelines(lines)
            print("Patched telegraf redactToken for Bun compatibility")
        break
`;

try {
  const result = execFileSync('python3', ['-c', script], { encoding: 'utf-8' });
  if (result.trim()) console.log(result.trim());
} catch {
  // Python not available, skip patch
}
