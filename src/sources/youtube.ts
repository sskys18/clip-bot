import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, unlinkSync } from 'node:fs';

export async function extractYouTube(url: string): Promise<string> {
  try {
    const meta = execFileSync('yt-dlp', ['--dump-json', '--no-download', url], {
      encoding: 'utf-8',
      timeout: 30000,
    });
    const info = JSON.parse(meta);

    const duration = info.duration != null ? `${Math.round(info.duration / 60)} min` : 'unknown';

    let content = `**Channel:** ${info.channel || info.uploader}\n`;
    content += `**Published:** ${info.upload_date}\n`;
    content += `**Duration:** ${duration}\n\n`;
    content += `## Description\n${info.description || '(none)'}\n`;

    // Attempt subtitle extraction
    try {
      execFileSync('yt-dlp', [
        '--write-auto-sub', '--sub-lang', 'ko,en',
        '--skip-download', '--convert-subs', 'srt',
        '-o', `/tmp/yt-%(id)s`, url,
      ], { encoding: 'utf-8', timeout: 60000 });

      const files = readdirSync('/tmp').filter(f => f.startsWith(`yt-${info.id}`) && f.endsWith('.srt'));
      if (files.length > 0) {
        const srtContent = readFileSync(`/tmp/${files[0]}`, 'utf-8');
        const lines = srtContent.split('\n').slice(0, 2000).join('\n');
        if (lines.trim()) {
          content += `\n## Transcript\n${lines}`;
        }
        // Clean up temp files
        for (const f of files) {
          try { unlinkSync(`/tmp/${f}`); } catch {}
        }
      }
    } catch {
      content += '\n(No subtitles available)';
    }

    return content;
  } catch (err) {
    return `YouTube video: ${url}\n(yt-dlp not available: ${(err as Error).message})`;
  }
}
