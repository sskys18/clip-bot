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
    type: { type: 'string', enum: ['research', 'clip', 'question'] },
    company: { type: 'string' },
    job: { type: 'string' },
    requirements: { type: 'string' },
    query: { type: 'string' },
    confidence: { type: 'string', enum: ['high', 'low'] },
  },
  required: ['type', 'confidence'],
});

const lastIntents = new Map<number, { intent: Intent; timestamp: number }>();
const FOLLOW_UP_WINDOW_MS = 5 * 60 * 1000;

export async function classifyIntent(text: string, userId: number): Promise<Intent> {
  const urlMatch = text.match(/https?:\/\/[^\s]+/);

  const prompt = `Classify this Telegram message. Check in this order:

1. "research" — Is this a job posting or job application request? Look for: job board URLs (linkedin.com/jobs, toss.im/career, wanted.co.kr, saramin, etc.), company names with positions, 채용/이력서/지원/접수 keywords. Extract company, job, requirements if found.
2. "clip" — Is this a URL or content to save as a reference note?
3. "question" — Is this a question about the user's notes/vault?

Examples:
- "https://toss.im/career/apply/..." → research, company="토스"
- "https://linkedin.com/jobs/view/미래에셋증권-블록체인-..." → research, company="미래에셋증권"
- "[미래에셋증권] 블록체인 개발자 경력직 채용\nhttps://linkedin.com/jobs/...\n접수방법: 이력서" → research, company="미래에셋증권", job="블록체인 개발자", requirements="이력서(자유양식)"
- "삼성전자 반도체 공정 엔지니어" → research, company="삼성전자", job="반도체 공정 엔지니어"
- "https://blog.example.com/article" → clip
- "https://github.com/some/repo" → clip
- "내 크립토 전략 요약해줘" → question
- "프로젝트 목록 보여줘" → question

Message:
${text}`;

  try {
    const result = await callClaude(prompt, INTENT_SCHEMA, undefined, 5);
    let intent: Intent = result.data;

    if (urlMatch && intent.type === 'clip') {
      intent.url = urlMatch[0];
    }

    // Follow-up: merge with recent research intent if ambiguous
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
    return { type: 'clip', url: urlMatch?.[0], confidence: 'low' };
  }
}

export function clearLastIntent(userId: number): void {
  lastIntents.delete(userId);
}
