// --- Types ---

export interface ClaudeUsage {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

export interface ClaudeResult {
  data: any;
  usage: ClaudeUsage | null;
}

// --- Claude CLI helpers ---

export function getCleanEnv(): Record<string, string> {
  const cleanEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('CLAUDECODE') && value !== undefined) {
      cleanEnv[key] = value;
    }
  }
  return cleanEnv;
}

export async function callClaude(
  prompt: string,
  schema: string,
  allowedTools?: string[],
  maxTurns: number = 50,
): Promise<ClaudeResult> {
  const args = ['claude', '-p', '--output-format', 'json', '--json-schema', schema];
  // Only pass --allowedTools when there are specific tools to allow
  // Empty array or undefined = don't pass flag (let Claude decide, controlled by maxTurns)
  if (allowedTools && allowedTools.length > 0) {
    args.push('--allowedTools', allowedTools.join(','));
  }
  args.push('--max-turns', String(maxTurns));

  const proc = Bun.spawn(args, {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    env: getCleanEnv(),
  });

  proc.stdin.write(prompt);
  await proc.stdin.end();

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`claude exited ${exitCode}: ${stderr}`);
  }

  if (!stdout.trim()) {
    throw new Error('Claude CLI returned empty output');
  }

  const outer = JSON.parse(stdout);

  // Handle error subtypes (e.g. error_max_turns)
  if (outer.subtype?.startsWith('error_')) {
    // Try to extract structured output even from error responses
    if (outer.structured_output) {
      // Got partial data, use it
    } else {
      throw new Error(`Claude ${outer.subtype}: ${outer.result?.substring?.(0, 200) || 'no output'}`);
    }
  }

  // Extract usage from Claude CLI JSON output
  let usage: ClaudeUsage | null = null;
  if (outer.usage) {
    const inputTokens = (outer.usage.input_tokens ?? 0)
      + (outer.usage.cache_creation_input_tokens ?? 0)
      + (outer.usage.cache_read_input_tokens ?? 0);
    const outputTokens = outer.usage.output_tokens ?? 0;
    usage = {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cost_usd: outer.total_cost_usd ?? 0,
    };
  }

  // Extract structured data
  let data: any;
  if (outer.structured_output) {
    data = outer.structured_output;
  } else if (typeof outer.result === 'string' && outer.result.length > 0) {
    data = JSON.parse(outer.result);
  } else if (outer.result && typeof outer.result === 'object') {
    data = outer.result;
  } else if (outer.queries || outer.filename) {
    data = outer;
  } else {
    throw new Error(`Unexpected claude output: ${stdout.substring(0, 500)}`);
  }

  return { data, usage };
}
