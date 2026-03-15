import { searchWeb } from './sources/search.ts';
import { extractWeb } from './sources/web.ts';

// --- Types ---

interface SearchPlan {
  queries: Array<{
    category: string;
    queries: string[];
  }>;
}

export interface ResearchReport {
  filename: string;
  content: string;
}

// --- Claude CLI helpers (same pattern as clipper.ts) ---

function getCleanEnv(): Record<string, string> {
  const cleanEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('CLAUDECODE') && value !== undefined) {
      cleanEnv[key] = value;
    }
  }
  return cleanEnv;
}

async function callClaude(prompt: string, schema: string): Promise<any> {
  const proc = Bun.spawn(
    ['claude', '-p', '--output-format', 'json', '--json-schema', schema],
    {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: getCleanEnv(),
    }
  );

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

  const outer = JSON.parse(stdout);

  // Handle multiple possible output shapes (same as clipper.ts)
  if (outer.structured_output) return outer.structured_output;
  if (typeof outer.result === 'string' && outer.result.length > 0) return JSON.parse(outer.result);
  if (outer.result && typeof outer.result === 'object') return outer.result;
  if (outer.queries || outer.filename) return outer;

  throw new Error(`Unexpected claude output: ${stdout.substring(0, 500)}`);
}

// --- Phase 0: Parse company input ---

const PARSE_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    company: { type: 'string' },
    job: { type: 'string' },
    has_job: { type: 'boolean' },
  },
  required: ['company', 'job', 'has_job'],
});

export interface ParsedInput {
  company: string;
  job: string;
  has_job: boolean;
}

export async function parseCompanyInput(input: string): Promise<ParsedInput> {
  const prompt = `Parse this Korean/English text into company name and job position.
If the text contains BOTH a company name AND a job/position/role, extract both and set has_job=true.
If the text is ONLY a company name (no job info), set has_job=false and job="".

Examples:
- "한화시스템 ICT 부문 신입사원 채용" → company="한화시스템", job="ICT 부문 신입사원", has_job=true
- "삼성전자 반도체 공정 엔지니어" → company="삼성전자", job="반도체 공정 엔지니어", has_job=true
- "한화시스템" → company="한화시스템", job="", has_job=false
- "Netflix backend engineer" → company="Netflix", job="backend engineer", has_job=true
- "카카오" → company="카카오", job="", has_job=false

Input: "${input}"`;

  return await callClaude(prompt, PARSE_SCHEMA);
}

// --- Phase 1: Generate search queries ---

const QUERY_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    queries: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          category: { type: 'string' },
          queries: { type: 'array', items: { type: 'string' } },
        },
        required: ['category', 'queries'],
      },
    },
  },
  required: ['queries'],
});

async function generateQueries(company: string, job: string): Promise<SearchPlan> {
  const year = new Date().getFullYear();
  const prompt = `You are a company research assistant. Generate targeted Korean/English web search queries to research "${company}" for someone applying to a "${job}" position.

Generate queries for these 6 categories:
1. 기업 개요 (Company Overview) — what the company does, size, revenue, key products
2. 미션/비전/핵심가치 (Mission/Vision/Core Values)
3. 최근 전략/뉴스 (Recent Strategy & News) — within last 1-2 years
4. 조직문화 (Corporate Culture) — work environment, reviews, benefits
5. 채용 정보 (Recruitment) — hiring trends, interview process, what they look for
6. 직무 관련 (Job-specific) — how "${job}" fits in the company, relevant tech/skills

For each category, generate 3-4 search queries. Mix Korean and English queries as appropriate.

IMPORTANT rules for generating effective queries:
- Include the year "${year}" or "${year - 1}" in time-sensitive queries (news, strategy, recruitment) to get the latest information
- Use site-specific queries to target high-value sources:
  • site:jobplanet.co.kr "${company}" — employee reviews, salary, culture
  • site:blind.teamblind.com "${company}" — anonymous employee discussions
  • "${company}" 채용 site:saramin.co.kr OR site:jobkorea.co.kr — job postings
  • "${company}" IR site:dart.fss.or.kr — financial filings
  • "${company}" 비전 미션 site:${company.replace(/\s+/g, '').toLowerCase()}.com OR site:${company.replace(/\s+/g, '').toLowerCase()}.co.kr — official site
- For news queries, try both "${company} ${year} 뉴스" and English equivalents
- For culture queries, include "잡플래닛", "블라인드", "근무환경", "복리후생" keywords
- For recruitment, include "면접 후기", "합격 후기", "채용 공고 ${year}" keywords
- Generate queries that will find DIFFERENT pages — avoid overlapping queries`;

  return await callClaude(prompt, QUERY_SCHEMA);
}

// --- Phase 2: Search, scrape, analyze ---

const REPORT_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    filename: { type: 'string' },
    content: { type: 'string' },
  },
  required: ['filename', 'content'],
});

export interface ProgressCallback {
  (message: string): Promise<void>;
}

/** Scrape URLs in parallel with concurrency limit */
async function scrapeParallel(
  urls: string[],
  concurrency: number,
  maxContentLen: number,
): Promise<Array<{ url: string; content: string }>> {
  const results: Array<{ url: string; content: string }> = [];
  const queue = [...urls];

  async function worker() {
    while (queue.length > 0) {
      const url = queue.shift()!;
      try {
        const content = await extractWeb(url);
        if (content && content.trim().length >= 100) {
          results.push({ url, content: content.substring(0, maxContentLen) });
        }
      } catch (err) {
        console.warn(`[research] scrape failed for ${url}:`, err);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

export async function research(
  company: string,
  job: string,
  onProgress?: ProgressCallback,
): Promise<ResearchReport> {
  // Phase 1: Generate search queries
  await onProgress?.('Generating search queries...');
  const plan = await generateQueries(company, job);
  console.log(`[research] generated ${plan.queries.length} categories`);

  // Phase 2: Search for URLs (all categories, 5 results per query)
  await onProgress?.(`Searching ${plan.queries.length} categories...`);
  const allUrls = new Set<string>();

  // Run searches with concurrency limit to avoid rate-limiting
  const allQueries = plan.queries.flatMap(c => c.queries);
  const searchQueue = [...allQueries];

  async function searchWorker() {
    const found: string[] = [];
    while (searchQueue.length > 0) {
      const query = searchQueue.shift()!;
      try {
        const urls = await searchWeb(query, 5);
        found.push(...urls);
      } catch (err) {
        console.warn(`[research] search failed for "${query}":`, err);
      }
    }
    return found;
  }

  // 3 concurrent search workers
  const searchResults = await Promise.all(
    Array.from({ length: 3 }, () => searchWorker())
  );
  for (const urls of searchResults) {
    urls.forEach(u => allUrls.add(u));
  }

  const urls = [...allUrls].slice(0, 35);
  console.log(`[research] discovered ${urls.length} unique URLs`);

  // Phase 3: Scrape content in parallel (5 concurrent)
  await onProgress?.(`Scraping ${urls.length} pages...`);
  const scraped = await scrapeParallel(urls, 5, 12_000);

  console.log(`[research] scraped ${scraped.length} pages`);

  // Phase 4: Analyze with Claude
  await onProgress?.('Analyzing with Claude...');

  const today = new Date().toISOString().split('T')[0];

  const scrapedContent = scraped
    .map((s, i) => `--- Source ${i + 1}: ${s.url} ---\n${s.content}`)
    .join('\n\n');

  const analysisPrompt = `당신은 기업 분석 전문가입니다. 아래 수집된 자료를 바탕으로 "${company}" 기업에 대한 심층 분석 보고서를 작성하세요.
지원 직무: ${job}
분석 날짜: ${today}

## 보고서 형식

다음 형식으로 마크다운 보고서를 작성하세요:

\`\`\`
---
date: ${today}
source: company-research
tags:
  - source/research
  - status/reference
  - company/${company.replace(/\s+/g, '_')}
---

# ${company} 기업분석

> [!info] 기업 연구 보고서
> 지원 직무: ${job}
> 분석 날짜: ${today}

---

## 1. 기업 개요
(회사 소개, 설립연도, 규모, 주요 사업/제품, 매출 등)

## 2. 미션 · 비전 · 핵심가치
(공식 미션/비전, 핵심 가치, 경영 철학)

## 3. 최근 전략 및 뉴스
(최근 1-2년 주요 전략, 신사업, M&A, 뉴스)

## 4. 조직문화
(근무 환경, 복리후생, 직원 리뷰 요약, 문화 특징)

## 5. 채용 정보
(채용 트렌드, 면접 프로세스, 인재상)

## 6. ${job} 직무 분석
(해당 직무의 역할, 필요 기술, 팀 구조)

## 7. 핵심 역량 추출

### 하드스킬 (Hard Skills)
- ...

### 소프트스킬 (Soft Skills)
- ...

### 조직 적합성 (Organizational Fit)
- ...

## 8. 자기소개서 키포인트
(이 기업/직무에 맞는 자기소개서 작성 시 강조할 포인트)
\`\`\`

## 작성 지침
- 한국어로 작성
- 수집된 자료에서 직접적으로 언급되지 않더라도, 문맥에서 합리적으로 유추할 수 있는 정보는 "추정" 또는 "유추"로 표기하되 포함할 것
- 정말로 어떤 단서도 없는 경우에만 "정보 미확인"으로 표기하되, 해당 정보를 찾을 수 있는 구체적인 URL이나 방법도 함께 안내
- 각 섹션에서 출처 URL을 인라인으로 언급
- 여러 소스에서 동일한 내용이 언급되면 신뢰도가 높은 것으로 판단하고 확정적으로 서술
- 최신 정보(최근 1년 이내)를 우선적으로 반영하고, 오래된 정보는 날짜를 명시
- filename은 "${company}_기업분석" 형태 (Underscore_Separated, .md 제외)

## 수집된 자료

${scrapedContent}`;

  const report: ResearchReport = await callClaude(analysisPrompt, REPORT_SCHEMA);

  if (!report.filename || !report.content) {
    throw new Error('Research report missing filename or content');
  }

  if (!report.filename.trim()) {
    report.filename = `${company}_기업분석`;
  }

  return report;
}
