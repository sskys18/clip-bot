import { callClaude } from './claude.ts';

export interface Intent {
  type: 'clip' | 'question' | 'research';
  url?: string;
  company?: string;
  job?: string;
  requirements?: string;
  query?: string;
  confidence: 'high' | 'low';
}

const INTENT_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['clip', 'question', 'research'] },
    url: { type: 'string' },
    company: { type: 'string' },
    job: { type: 'string' },
    requirements: { type: 'string' },
    query: { type: 'string' },
    confidence: { type: 'string', enum: ['high', 'low'] },
  },
  required: ['type', 'confidence'],
});

const lastIntents = new Map<number, { intent: Intent; timestamp: number }>();
const FOLLOW_UP_WINDOW_MS = 5 * 60 * 1000; // 5 minutes

export async function classifyIntent(text: string, userId: number): Promise<Intent> {
  // Shortcut: URL present → clip
  const urlMatch = text.match(/https?:\/\/[^\s]+/);
  if (urlMatch) {
    return { type: 'clip', url: urlMatch[0], confidence: 'high' };
  }

  const prompt = `Classify this Telegram message. The user is either:
1. Asking a question about their notes/knowledge ("question")
2. Preparing a job application — mentions a company name + position and/or application requirements ("research")

If it's "research", extract company, job title, and requirements from the message.
If it's "question", extract the query.

Set confidence to "high" if you're sure, "low" if the message is ambiguous (e.g. just a company name with no context, or a short phrase).

Message:
${text}`;

  try {
    const result = await callClaude(prompt, INTENT_SCHEMA, undefined, 1);
    let intent: Intent = result.data;

    // Follow-up detection: if confidence is low and we have a recent intent, merge
    if (intent.confidence === 'low') {
      const last = lastIntents.get(userId);
      if (last && Date.now() - last.timestamp < FOLLOW_UP_WINDOW_MS) {
        const prev = last.intent;
        if (prev.type === 'research') {
          intent = {
            ...prev,
            job: intent.job || intent.query || text.trim() || prev.job,
            requirements: intent.requirements || prev.requirements,
            confidence: 'high',
          };
        }
      }
    }

    lastIntents.set(userId, { intent, timestamp: Date.now() });
    return intent;
  } catch (err) {
    console.error('Intent classification failed:', err);
    return { type: 'question', query: text, confidence: 'low' };
  }
}

export function clearLastIntent(userId: number): void {
  lastIntents.delete(userId);
}
