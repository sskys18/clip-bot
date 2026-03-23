// --- Types ---

export interface ResearchReport {
  filename: string;
  content: string;
}

export interface ClaudeUsage {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

export interface ClaudeResult {
  data: any;
  usage: ClaudeUsage | null;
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

async function callClaude(
  prompt: string,
  schema: string,
  allowedTools?: string[],
  maxTurns: number = 50,
): Promise<ClaudeResult> {
  const args = ['claude', '-p', '--output-format', 'json', '--json-schema', schema];
  if (allowedTools?.length) {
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

  const outer = JSON.parse(stdout);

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

  // Extract structured data (same logic as before)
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

  const result = await callClaude(prompt, PARSE_SCHEMA);
  return result.data;
}

// --- Research ---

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

export async function research(
  company: string,
  job: string,
  onProgress?: ProgressCallback,
): Promise<{ report: ResearchReport; usage: ClaudeUsage | null }> {
  await onProgress?.('Researching...');

  const today = new Date().toISOString().split('T')[0];
  const year = new Date().getFullYear();

  const prompt = `당신은 기업 분석 전문가입니다. WebSearch와 WebFetch 도구를 활용하여 "${company}" 기업에 대한 심층 분석 보고서를 작성하세요.
지원 직무: ${job}
분석 날짜: ${today}

## 리서치 방법

WebSearch로 다양한 검색어를 사용하여 정보를 수집하고, 유망한 페이지는 WebFetch로 상세 내용을 확인하세요.

### 검색 전략 (최소 8-10개 검색 수행)
1. **기업 개요**: "${company}" 회사 소개, "${company}" revenue employees
2. **미션/비전**: "${company}" 미션 비전 핵심가치, "${company}" mission vision
3. **최근 뉴스**: "${company}" ${year} 뉴스 전략, "${company}" ${year} news
4. **조직문화**: "${company}" 잡플래닛 리뷰, "${company}" 블라인드 후기, "${company}" 근무환경 복리후생
5. **채용 정보**: "${company}" ${year} 채용 면접 후기, "${company}" 인재상
6. **직무 관련**: "${company}" "${job}" 채용, "${company}" "${job}" 기술 스택

### 타겟 소스
- 공식 웹사이트, 채용 페이지
- 잡플래닛 (jobplanet.co.kr) — 직원 리뷰, 연봉
- 블라인드 (blind) — 익명 직원 후기
- DART (dart.fss.or.kr) — 재무 정보
- 사람인/잡코리아 — 채용 공고
- 뉴스 기사

### 중요 지침
- 검색어에 연도(${year}, ${year - 1})를 포함하여 최신 정보 확보
- 한국어 + 영어 검색 혼합
- 검색 결과에서 유용한 URL은 반드시 WebFetch로 상세 내용 확인
- 각 카테고리에서 최소 1-2개 검색 수행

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
- filename은 "${company}_기업분석" 형태 (Underscore_Separated, .md 제외)`;

  console.log('[research] starting agentic research with WebSearch + WebFetch');
  const result = await callClaude(
    prompt,
    REPORT_SCHEMA,
    ['WebSearch', 'WebFetch'],
  );
  const report: ResearchReport = result.data;

  if (!report.filename || !report.content) {
    throw new Error('Research report missing filename or content');
  }

  if (!report.filename.trim()) {
    report.filename = `${company}_기업분석`;
  }

  return { report, usage: result.usage };
}

// --- Application Generation ---

const HUMANIZER_KO_RULES = `## 한국어 AI 글쓰기 패턴 제거 가이드

### 반드시 피해야 할 AI 패턴:
1. 과도한 중요성 부여: "핵심적인", "획기적인", "전환점", "이정표" 등 과장 금지
2. 홍보성 언어: "수려한", "빼어난", "매혹적인", "숨막히는" 등 광고 카피 금지
3. ~하며/~하고 피상적 분석: "기여하며", "상징하고" 연속 연결 금지
4. 모호한 출처: "전문가들은", "업계 관계자에 따르면" 등 구체적 출처 없는 인용 금지
5. ~적(的) 접미사 남발: "혁신적", "체계적", "효과적" 한 문장에 여러 개 금지
6. ~고 있다 진행형 남발: 모든 문장을 진행형으로 쓰지 말 것
7. AI 특유 어휘: "아울러", "나아가", "이를 통해", "도모하다", "촉진하다" 등 고빈도 AI 어휘 금지
8. 과도한 연결 표현: "이러한 점에서", "이러한 맥락에서", "한편" 매 문장 시작 금지
9. 과도한 한자어: "도모하다", "기하다", "수립하다", "강구하다" 등 관료적 한자어 금지
10. 부정 병렬구조: "~에 그치지 않고", "~뿐만 아니라" 과도 사용 금지
11. 3의 법칙 남발: 아이디어를 무조건 3개씩 묶지 말 것
12. 채움 표현: "이 목표를 달성하기 위해서는" → "이루려면", "현 시점에서 볼 때" → "지금"
13. 과도한 헤징: "~일 수도 있다는 점에서 일정 부분 긍정적" 같은 약화 금지
14. 막연한 긍정적 결론: "밝은 미래가 기대된다", "흥미진진한 여정" 금지
15. 볼드체 남발: 키워드를 기계적으로 볼드 처리 금지
16. 이모지 금지
17. 챗봇 표현: "도움이 되셨으면", "궁금한 점이 있으시면" 금지
18. 유의어 순환: 같은 대상을 계속 다른 말로 바꿔 부르지 말 것

### 글쓰기 원칙:
- 의견을 가져라: 중립적 나열 대신 판단을 담아라
- 리듬을 바꿔라: 짧은 문장과 긴 문장을 섞어라
- "나"를 써라: 1인칭이 비전문적인 게 아니다
- 구체적 사실을 써라: 막연한 주장 대신 숫자와 사례
- 감정을 구체적으로: "우려된다"가 아니라 구체적 상황 묘사
- 사용자의 기존 자기소개서가 있다면 그 문체와 톤을 따라라`;

export interface ApplicationFile {
  filename: string;
  content: string;
  type: string;
}

export interface ApplicationOutput {
  files: ApplicationFile[];
  summary: string;
}

const APPLICATION_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          filename: { type: 'string' },
          content: { type: 'string' },
          type: { type: 'string' },
        },
        required: ['filename', 'content', 'type'],
      },
    },
    summary: { type: 'string' },
  },
  required: ['files', 'summary'],
});

export async function generateApplication(
  company: string,
  job: string,
  requirements: string,
  researchContent: string,
  portfolioFiles: Array<{ path: string; content: string }>,
  onProgress?: ProgressCallback,
): Promise<{ output: ApplicationOutput; usage: ClaudeUsage | null }> {
  await onProgress?.('Generating application materials...');

  const today = new Date().toISOString().split('T')[0];

  const portfolioSection = portfolioFiles.length > 0
    ? portfolioFiles.map(f => `### ${f.path}\n\n${f.content}`).join('\n\n---\n\n')
    : '(포트폴리오 파일 없음)';

  const prompt = `당신은 취업 지원서 작성 전문가입니다. 아래 자료를 바탕으로 맞춤형 지원 서류를 작성하세요.

## 지원 정보
- 기업: ${company}
- 직무: ${job}
- 지원 요건: ${requirements}
- 작성 날짜: ${today}

## 기업 분석 보고서

${researchContent}

## 포트폴리오 자료

${portfolioSection}

## 작성 지침

1. 지원 요건을 분석하여 필요한 서류를 각각 별도 파일로 작성하세요.
2. 각 서류는 포트폴리오의 실제 경험과 기업 분석을 교차 참조하여 작성하세요.
3. 포트폴리오에 관련 경험이 없는 항목은 솔직하게 다른 강점으로 연결하세요.
4. 글자 수 제한이 명시된 경우 반드시 지키세요.
5. 갭 분석: 기업이 원하는 역량 vs 포트폴리오에서 드러나는 역량을 비교하여, 강조할 점과 보완할 점을 summary에 포함하세요.

## 반드시 지킬 것: AI 글쓰기 패턴 제거

${HUMANIZER_KO_RULES}

## 출력 형식

각 파일의 frontmatter:
\`\`\`
---
date: ${today}
source: company-application
tags:
  - source/application
  - status/draft
  - company/${company.replace(/\s+/g, '_')}
---
\`\`\`

filename은 "${company}_<항목명>" 형태 (Underscore_Separated, .md 제외).
summary에는 갭 분석 요약 + 각 파일 설명을 포함하세요.`;

  const result = await callClaude(prompt, APPLICATION_SCHEMA, undefined, 10);
  const output: ApplicationOutput = result.data;

  if (!output.files || !Array.isArray(output.files) || output.files.length === 0) {
    throw new Error('Application generation returned no files');
  }

  for (const file of output.files) {
    if (!file.filename?.trim()) {
      file.filename = `${company}_지원서류_${output.files.indexOf(file) + 1}`;
    }
  }

  return { output, usage: result.usage };
}

const SINGLE_FILE_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    filename: { type: 'string' },
    content: { type: 'string' },
    type: { type: 'string' },
  },
  required: ['filename', 'content', 'type'],
});

export async function redoSingleFile(
  company: string,
  job: string,
  requirements: string,
  researchContent: string,
  portfolioFiles: Array<{ path: string; content: string }>,
  fileToRedo: ApplicationFile,
): Promise<{ file: ApplicationFile; usage: ClaudeUsage | null }> {
  const today = new Date().toISOString().split('T')[0];

  const portfolioSection = portfolioFiles.length > 0
    ? portfolioFiles.map(f => `### ${f.path}\n\n${f.content}`).join('\n\n---\n\n')
    : '(포트폴리오 파일 없음)';

  const prompt = `당신은 취업 지원서 작성 전문가입니다. 아래 자료를 바탕으로 하나의 지원 서류를 다시 작성하세요.

## 지원 정보
- 기업: ${company}
- 직무: ${job}
- 지원 요건: ${requirements}
- 작성 날짜: ${today}

## 기업 분석 보고서

${researchContent}

## 포트폴리오 자료

${portfolioSection}

## 다시 작성할 항목
- 파일명: ${fileToRedo.filename}
- 유형: ${fileToRedo.type}

### 이전 버전:
${fileToRedo.content}

## 지침
이전 버전과 다른 접근으로 더 나은 버전을 작성하세요. 같은 내용을 반복하지 마세요.

## 반드시 지킬 것: AI 글쓰기 패턴 제거

${HUMANIZER_KO_RULES}

## 출력 형식
frontmatter:
\`\`\`
---
date: ${today}
source: company-application
tags:
  - source/application
  - status/draft
  - company/${company.replace(/\s+/g, '_')}
---
\`\`\`

filename은 "${fileToRedo.filename}" 그대로 사용.`;

  const result = await callClaude(prompt, SINGLE_FILE_SCHEMA, undefined, 10);
  const file: ApplicationFile = result.data;

  if (!file.filename?.trim()) {
    file.filename = fileToRedo.filename;
  }

  return { file, usage: result.usage };
}
