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

const JOB_KEYWORDS = /채용|이력서|경력직|지원|자소서|접수|포트폴리오|공채|인턴|신입사원|resume|hiring|apply|job posting|경력기술서/i;

export async function classifyIntent(text: string, userId: number): Promise<Intent> {
  const urlMatch = text.match(/https?:\/\/[^\s]+/);
  if (urlMatch) {
    const textWithoutUrl = text.replace(/https?:\/\/[^\s]+/g, '').trim();
    // If there's substantial text with job-related keywords, let Claude classify
    if (textWithoutUrl.length > 5 && JOB_KEYWORDS.test(textWithoutUrl)) {
      // Fall through to Claude classification, but preserve the URL
    } else {
      return { type: 'clip', url: urlMatch[0], confidence: 'high' };
    }
  }

  const prompt = `Classify this Telegram message into one of these categories:

1. "research" — The user wants to prepare a job application. The message mentions a company name AND/OR a job position AND/OR application requirements (이력서, 자기소개서, 포트폴리오, 채용, 지원, etc). Extract company, job, and requirements. The message may include a URL to a job posting — this is still "research", not "clip".
2. "question" — The user is asking a question about their personal notes/knowledge vault.
3. "clip" — The user wants to save/clip a URL as a reference note (no job application intent).

Examples of "research":
- "토스 Server Developer (블록체인)\n이력서 및 경력기술서\n포트폴리오" → company="토스", job="Server Developer (블록체인)", requirements="이력서 및 경력기술서, 포트폴리오"
- "삼성전자 반도체 공정 엔지니어" → company="삼성전자", job="반도체 공정 엔지니어"
- "한화시스템 ICT 부문 신입사원 채용" → company="한화시스템", job="ICT 부문 신입사원"
- "카카오" → company="카카오" (confidence: low)

Examples of "question":
- "내 크립토 전략 요약해줘"
- "프로젝트 목록 보여줘"
- "TypeScript 관련 노트 있어?"

Set confidence to "high" if clear, "low" if ambiguous.

Message:
${text}`;

  try {
    const result = await callClaude(prompt, INTENT_SCHEMA, undefined, 5);
    let intent: Intent = result.data;

    // Preserve URL for clip fallback
    if (urlMatch && intent.type === 'clip') {
      intent.url = urlMatch[0];
    }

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
