/**
 * commands.mjs — 텔레그램 명령 파싱/라우팅(부작용은 deps 로 주입).
 *
 * 이 파일은 "명령을 받았다는 응답만 보내고 실제로 중단하지 않는" 동작을 구조적으로 막는다.
 * 라우터는 반드시 deps.stop / deps.status / deps.resume 을 호출하고, 그 반환값(실제 /proc 검증)을
 * 응답 문구에 그대로 넣는다. 검증 결과가 없으면 성공 문구를 만들 수 없다.
 */

export const COMMANDS_CONTRACT = 'goose-gateway-control-commands/v1';

const COMMAND_ALIASES = new Map([
  ['/stop', 'stop'], ['stop', 'stop'], ['/정지', 'stop'], ['정지', 'stop'], ['/중단', 'stop'], ['중단', 'stop'],
  ['/status', 'status'], ['status', 'status'], ['/상태', 'status'], ['상태', 'status'],
  ['/resume', 'resume'], ['resume', 'resume'], ['/재개', 'resume'], ['재개', 'resume'],
  ['/help', 'help'], ['/start', 'help'], ['help', 'help'], ['도움말', 'help'],
  ['/tasks', 'tasks'], ['/작업', 'tasks'],
  ['/new', 'newgoal'], ['/goal', 'newgoal'], ['/새작업', 'newgoal'],
  ['/ask', 'chat'], ['/질문', 'chat'],
]);

/** 인자(목표 문장/질문)를 받는 명령. 나머지는 "정확히 그 명령"일 때만 실행한다. */
const ARG_COMMAND_KINDS = new Set(['newgoal', 'chat']);
/** 명령 뒤에 붙어도 뜻이 변하지 않는 강조어(1개). 그 외 꼬리 문장은 명령이 아니다. */
const TRAILING_FILLER = /^(?:now|please|pls|asap|지금|즉시|바로|당장|제발|좀|해|해줘|해주세요|주세요|다|전부|모두|싹)[\s!.,~]*$/iu;

/** 일반 문장이 "작업 변경 지시"인지 판별한다(질문/잡담은 작업을 건드리지 않는다). */
const CHANGE_DIRECTIVE = /^(새\s*작업|작업\s*(변경|전환|교체)|방향\s*변경|우선순위\s*(변경|조정)|다음\s*작업|goal\s*:|new\s*:)/iu;
/**
 * 의문문 판정 — 질문은 작업을 시작/전환하지 않는다.
 *
 * 실제 사고(2026-12-06): 사용자가 "다음작업뭐야?"(질문)를 보냈더니 `다음\s*작업` 패턴에 걸려
 * **새 작업(newgoal)** 으로 분류되고 워커가 스폰됐다. 사용자 입장에서는 "멈춰도 계속 새 작업이 생기는"
 * 것으로 보였다. 질문형은 반드시 대화(chat)로 보낸다.
 */
function isQuestionLine(line) {
  const text = String(line ?? '').trim();
  if (!text) return false;
  if (/[?？]\s*$/u.test(text)) return true;
  // 종결 어미로 끝나는 의문문("…뭐야", "…있어", "…되나", "…알려줘")
  return /(?:뭐|무엇|뭔|뭘|어때|어떻게|어떤|왜|언제|어디|누가|누구|있어|있나|있냐|없어|없나|되나|되냐|될까|인가|일까|가능해|가능한가|알려줘|보여줘|궁금)(?:야|지|임|이야|인가|일까|냐|니|죠|요|까|나|가)?\s*[.!~]*$/u.test(text);
}

/** 지시 키워드 뒤에 남은 문장이 질문인가("다음 작업 뭐가 남았어" → 질문). */
function restIsQuestion(rest) {
  const text = String(rest ?? '').trim();
  if (!text) return false;
  return /^(?:뭐|무엇|뭔|뭘|어때|어떻게|어떤|왜|언제|어디|누가|누구)/u.test(text) || isQuestionLine(text);
}

/* ── 요구 1: 명령과 인용문 분리 ───────────────────────────────────────────
 *
 * 실제 사고(2026-12-06): 사용자가 보낸 1668자 장문 지시문(코드블록·인용 포함)이
 * "이전 작업 재개" + "작업 전환" 으로 오탐되어 워커 프로세스가 실제로 실행됐다.
 * 원인은 문자열 포함 검사(`/재개/` 가 문서 어디에 있어도 true)였다.
 *
 * 이제 명령 판정은 다음 세 형태에서만 성립한다.
 *   (a) 단독 명령행   : `/stop`, `/status`, `/stop@BotName`
 *   (b) 맨 단어 명령  : 메시지 전체가 `stop`/`중단`/`상태` 같은 한 단어일 때만
 *   (c) 엄격한 실행 형식: 한 줄 + 길이 상한 이내 + 코드블록/표/인용문 없음
 * 코드블록·표·인용문 안의 명령 표현은 전부 비실행 텍스트다. 불확실하면 일반 메시지로 보낸다.
 */
export const MAX_COMMAND_LINE_CHARS = 400;
/** 새 작업 goal 로 허용하는 최대 길이(장문 메시지 전체를 goal 로 넘기지 않는다). */
export const MAX_GOAL_CHARS = 120;
/** 자연어 재개/전환 판정에 허용하는 최대 문장 길이. */
export const MAX_INTENT_CHARS = 120;

const NON_EXECUTABLE_PATTERNS = Object.freeze([
  /```[\s\S]*?(?:```|$)/gu,        // 펜스 코드블록
  /`[^`\n]{1,200}`/gu,             // 인라인 코드
  /^[ \t]*\|.*\|[ \t]*$/gmu,       // 표 행
  /^[ \t]*>.*$/gmu,                // 인용문(blockquote)
]);
const QUOTED_SPAN = /["'“”‘’「」『』][^\n]{1,300}?["'“”‘’」』]/gu;

/** 코드블록/인라인코드/표/인용문/따옴표 인용을 비실행 텍스트로 제거한다. */
export function stripNonExecutable(text) {
  let out = String(text ?? '');
  for (const pattern of NON_EXECUTABLE_PATTERNS) out = out.replace(pattern, ' ');
  out = out.replace(QUOTED_SPAN, ' ');
  return out;
}

const compact = (value) => String(value ?? '').replace(/\s+/gu, '');

/**
 * 메시지가 "실행 가능한 단일 명령행" 인지 판정한다.
 * 반환: 정규화된 한 줄 또는 null(비실행 텍스트).
 */
export function executableLine(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const stripped = stripNonExecutable(raw).trim();
  if (!stripped) return null;                       // 전부 코드/인용 → 실행 금지
  const lines = stripped.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1) return null;              // 여러 줄 = 설명문/본문 → 실행 금지
  const line = lines[0];
  if (line.length > MAX_COMMAND_LINE_CHARS) return null; // 긴 설명문 → 실행 금지
  // 인용/코드/표가 섞인 메시지는 "명령 예시를 언급한 대화" 로 본다(불확실 → 실행 금지).
  if (compact(stripped) !== compact(raw)) return null;
  return line;
}

/** 자연어 재개/전환 판정용 문장 형태 검사(짧은 단일 문장만 인정). */
function intentShapeOk(value, maxChars = MAX_INTENT_CHARS) {
  if (!value) return false;
  if (value.length > maxChars) return false;
  if (/[\r\n]/u.test(value)) return false;
  if (value.includes('`') || value.includes('```')) return false;
  if (/^[ \t]*[>|]/mu.test(value)) return false;
  if (/[?？]\s*$/u.test(value)) return false;       // 질문은 실행 지시가 아니다
  return true;
}

/* ── 요구 2: 새 작업 전환 검증 ──────────────────────────────────────────── */

const GOAL_ACTION = /(구현|수정|고쳐|고치|추가|개선|보완|분석|조사|테스트|작성|정리|연결|복구|만들|배포|확인|검증|리팩터|리팩토링|최적화|제거|삭제|업데이트|설치|설정|전환|이관|리뷰|점검|설계|문서화|자동화|연동|통합|고도화|재연결|마이그레이션|진행|개발|처리|적용|반영|시작|실행|구축|보강|정비|fix|implement|add|update|refactor|migrate|test|build|deploy)/iu;
const TASK_ID_LIKE = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+){2,}/u;

/**
 * 새 작업 goal 검증. 통과하지 못하면 작업을 만들지 않는다(요구 2).
 *   explicit=true  : 사용자가 `/new`/`새 작업:` 으로 명시한 경우 → 형태(길이·한 줄·코드없음)만 검사
 *   explicit=false : 자연어 문장에서 추론한 경우 → 형태 + "작업 지시 형태" + "질문 아님" 까지 검사
 */
export function validateGoal(goal, { explicit = false } = {}) {
  const text = String(goal ?? '').trim();
  if (!text) return { ok: false, reason: 'GOAL_EMPTY' };
  if (text.length > MAX_GOAL_CHARS) return { ok: false, reason: 'GOAL_TOO_LONG', length: text.length, max: MAX_GOAL_CHARS };
  if (/[\r\n]/u.test(text)) return { ok: false, reason: 'GOAL_MULTILINE' };
  if (text.includes('`')) return { ok: false, reason: 'GOAL_CONTAINS_CODE' };
  if (/^[ \t]*[>|]/u.test(text)) return { ok: false, reason: 'GOAL_CONTAINS_QUOTE_OR_TABLE' };
  if (explicit) return { ok: true, reason: 'EXPLICIT_GOAL', goal: text };
  if (/[?？]\s*$/u.test(text)) return { ok: false, reason: 'GOAL_IS_QUESTION' };
  if (!GOAL_ACTION.test(text) && !TASK_ID_LIKE.test(text)) return { ok: false, reason: 'GOAL_NOT_DIRECTIVE' };
  return { ok: true, reason: 'GOAL_VALID', goal: text };
}

const GOAL_REJECT_LABEL = {
  GOAL_EMPTY: '목표 문장이 비어 있습니다.',
  GOAL_TOO_LONG: `목표가 너무 깁니다(최대 ${MAX_GOAL_CHARS}자). 짧고 명확한 단일 작업으로 다시 보내주세요.`,
  GOAL_MULTILINE: '목표가 여러 줄입니다. 한 줄짜리 단일 작업 지시만 새 작업으로 시작합니다.',
  GOAL_CONTAINS_CODE: '코드/명령 예시가 포함된 메시지는 새 작업 목표로 쓰지 않습니다.',
  GOAL_CONTAINS_QUOTE_OR_TABLE: '인용문/표가 포함된 메시지는 새 작업 목표로 쓰지 않습니다.',
  GOAL_IS_QUESTION: '질문은 새 작업으로 변환하지 않습니다.',
  GOAL_NOT_DIRECTIVE: '작업 지시 형태가 아니어서 새 작업을 만들지 않았습니다(예: "차트 오류 수정 구현").',
};

/** goal 검증 실패 응답 — 작업을 만들지 않았다는 사실을 정직하게 알린다. */
export function formatGoalRejected(reason, { goal = null, length = null } = {}) {
  const lines = [`⚠️ 새 작업을 시작하지 않았습니다: ${GOAL_REJECT_LABEL[reason] ?? reason}`];
  if (goal) lines.push(`• 받은 문장: ${String(goal).replace(/\s+/gu, ' ').slice(0, 80)}${String(goal).length > 80 ? '…' : ''}`);
  if (length) lines.push(`• 길이: ${length}자 / 허용 ${MAX_GOAL_CHARS}자`);
  lines.push('• 현재 작업은 그대로 둡니다(중단·전환 없음).');
  lines.push('• 예: /new 차트 재연결 오류 수정');
  return lines.join('\n');
}

/**
 * 자연어 우선순위 변경 감지(요구 3).
 *
 * 금지: 문장 앞에 "우선순위 변경:" 같은 접두 키워드가 있어야만 동작하는 방식.
 * 실제 사용자 문장을 그대로 인식해야 한다:
 *   "2번 작업을 먼저 해."
 *   "지금 작업 중단하고 AI 연구센터부터 만들어."
 *   "이건 나중에 하고 차트 오류부터 고쳐."
 *   "현재 작업 보류하고 이걸 우선해."
 *   "다른 작업보다 이걸 먼저 처리해."
 *
 * 반환: { isSwitch, goal, ordinal, reason, signal }
 *   - goal   : 새 작업으로 실행할 문장(없으면 ordinal 로 대기 지시에서 찾는다)
 *   - ordinal: "2번" 처럼 순번만 말한 경우
 */
const SWITCH_SIGNALS = Object.freeze([
  // "2번 작업을 먼저 해" — 순번 지시
  { name: 'ORDINAL_FIRST', re: /(\d+)\s*번\s*(?:작업|태스크|일)?\s*(?:을|를|은|는)?\s*(?:먼저|우선|부터)/u },
  // "지금 작업 중단하고 …" / "현재 작업 보류하고 …" / "작업 멈추고 …"
  { name: 'SUSPEND_THEN', re: /(?:지금|현재|당장|일단)?\s*(?:작업|것|거|일)\s*(?:을|를|은|는)?\s*(?:중단|멈추|멈춰|보류|잠시\s*멈)[^\n]{0,12}?(?:하고|고|후|뒤|시키고|시키고서)/u },
  // "이건 나중에 하고 …" / "이거는 뒤로 미루고 …"
  { name: 'LATER_FIRST', re: /(?:이건|이거|이\s*작업|그건|그거)[^\n]{0,8}?(?:나중|뒤|이따|다음)[^\n]{0,8}?(?:하고|하고서|미루고|처리하고|로\s*미루)/u },
  // "다른 작업보다 이걸 먼저 처리해"
  { name: 'BEFORE_OTHER', re: /(?:다른\s*작업|그거|그것|기존\s*작업)[^\n]{0,6}?보다[^\n]{0,10}?(?:이걸|이거|이\s*작업|그걸)[^\n]{0,6}?(?:먼저|우선)/u },
  // "이걸 우선해" / "이 작업을 먼저 처리해"
  { name: 'THIS_FIRST', re: /(?:이걸|이거|이\s*작업|그걸)[^\n]{0,6}?(?:먼저|우선)\s*(?:처리|진행|해|시작|하자)/u },
  // "우선순위를 바꿔" / "순서 조정해"
  { name: 'PRIORITY_CHANGE', re: /(?:우선순위|순서|작업\s*순서)[^\n]{0,8}?(?:바꿔|변경|조정|올려|내려|바꾸)/u },
  // "AI 연구센터부터 만들어" / "차트 오류부터 고쳐" — '부터' + 실행 동사
  { name: 'FROM_FIRST', re: /[^\n]{1,40}?부터\s*(?:만들|고쳐|고치|해|시작|진행|처리|구현|수정|개발|추가|보완|정리|점검|분석)/u },
]);

/**
 * "이전 작업 이어서 해" / "보류한 작업 재개해" — 보류된 체크포인트에서 재개(요구 4).
 * /resume 명령과 같은 경로를 쓰되, 자연어로도 도달할 수 있어야 한다.
 */
/**
 * 자연어 중단("멈춰", "그만", "중단해", "스톱") 감지 — /stop 과 같은 경로로 보낸다.
 *   실사용 결함(2026-12-06): 사용자가 "멈춰"라고 말하면 일반 지시로 분류되어 대기열에만 쌓이고
 *   실제 작업은 계속 돌았다(중단 명령이 실행되지 않음).
 *   안전 규칙: 짧은 단독 표현만 인정한다("중단하고 …" 처럼 이어지는 전환 문장은 제외).
 */
export function detectStopIntent(text) {
  const value = String(text ?? '').trim();
  if (!value) return { isStop: false, reason: 'EMPTY' };
  if (!intentShapeOk(value, 40)) return { isStop: false, reason: 'NOT_EXECUTABLE_SHAPE' };
  // "중단하고/멈추고/후/뒤" + 뒤에 할 일이 있으면 전환(SUSPEND_THEN) 문장이므로 중단 단독 명령이 아니다.
  if (/(?:중단|멈추|멈춰|멈춤|보류|미루|그만)[^\n]{0,12}?(?:하고|고|후|뒤|시켜)\s+\S/u.test(value)) return { isStop: false, reason: 'SWITCH_PHRASE' };
  // 실사용 결함(2026-12-06): "지금 하던거 멈춰" 처럼 자연스러운 변형이 전부 놓쳤다.
  //   → "하던/하던 거/진행 중인/작업/일" 같은 대상어를 허용하고, 동사 변형도 넓힌다.
  const re = /^(?:지금|좀|일단|당장|빨리|즉시|잠깐)?\s*(?:하던|하고\s*있던|진행\s*중인|현재|지금)?\s*(?:작업|일|거|것)?\s*(?:을|를|은|는|좀)?\s*(?:전부|모두|다|싹)?\s*(?:멈춰|멈춰\s*줘|멈춰\s*주세요|멈춰라|멈춤|중단해|중단해\s*줘|중단|중지해|중지|그만해|그만|스톱|정지해|정지|stop|중단시켜|멈춰버려|멈춰\s*버려)(?:\s*(?:줘|주세요|해|하자|요|합니다|시켜|버려))?[.!~]*$/iu;
  return re.test(value) ? { isStop: true, reason: 'STOP_SIGNAL' } : { isStop: false, reason: 'NONE' };
}

/**
 * 작업 "순서 변경" 감지 — 중단/전환과 구분한다.
 *
 * 사용자 요구: "다른 작업을 먼저 해달라", "작업 순서 바꿔달라" 가 가능해야 한다.
 *   - "2번 먼저 해"        → 대기 2번을 맨 앞으로 올린다(promote).
 *   - "이건 나중에 해"      → 그 항목을 뒤로 내린다(demote).
 *   - "순서 바꿔줘"        → 현재 대기 순서를 보여주고 번호로 지정하게 한다.
 *
 * 반환: {isReorder, signal, ordinal, goal}
 */
export function detectReorderIntent(text) {
  const value = String(text ?? '').trim();
  if (!value) return { isReorder: false, reason: 'EMPTY' };
  if (!intentShapeOk(value, MAX_INTENT_CHARS)) return { isReorder: false, reason: 'NOT_EXECUTABLE_SHAPE' };
  const target = stripNonExecutable(value).trim();
  if (!target) return { isReorder: false, reason: 'NOT_EXECUTABLE_SHAPE' };

  const ordinal = /(?:대기\s*)?(\d+)\s*(?:번|번째)\s*(?:작업|지시|태스크)?\s*(?:을|를|은|는)?\s*(?:먼저|우선|부터|앞으로|맨\s*앞)/u.exec(target)
    ?? /(?:맨\s*앞|먼저)\s*(?:로|으로)?\s*(?:대기\s*)?(\d+)\s*(?:번|번째)/u.exec(target);
  if (ordinal) return { isReorder: true, signal: 'ORDINAL', ordinal: Number(ordinal[1]), goal: null, reason: 'ORDINAL_FIRST' };

  if (/(?:이건|이거|이\s*작업|그건|그거)[^\n]{0,10}?(?:나중|뒤|이따|다음)[^\n]{0,10}?(?:해|하고|미뤄|미루|처리)/u.test(target)) {
    return { isReorder: true, signal: 'DEMOTE', ordinal: null, goal: null, reason: 'DEFER_THIS' };
  }
  // "3번 취소해" / "2번 지워" — 대기 중인 지시를 실행하지 않고 제거한다(cancelInstruction).
  //   실제 결함: 이 표현이 문서(도움말)에는 있었지만 감지되지 않아 질문으로 답변되고 큐는 그대로였다.
  const cancel = /(?:대기\s*)?(\d+)\s*(?:번|번째)\s*(?:작업|지시|태스크)?\s*(?:을|를|은|는)?\s*(?:취소|삭제|제거|빼|없애)/u.exec(target)
    ?? /(?:취소|삭제|제거|빼|없애)\s*(?:대기\s*)?(\d+)\s*(?:번|번째)/u.exec(target);
  if (cancel) return { isReorder: true, signal: 'CANCEL', ordinal: Number(cancel[1]), goal: null, reason: 'CANCEL_ORDINAL' };

  if (/(?:순서|우선순위|대기열|대기\s*순서)[^\n]{0,12}?(?:바꿔|변경|조정|올려|내려|앞으로|뒤로|보여)/u.test(target)) {
    return { isReorder: true, signal: 'ORDER', ordinal: null, goal: null, reason: 'ORDER_CHANGE' };
  }
  return { isReorder: false, reason: 'NONE' };
}

export function detectResumeIntent(text) {
  const value = String(text ?? '').trim();
  if (!value) return { isResume: false, reason: 'EMPTY' };
  // 장문/여러 줄/인용·코드 포함 메시지는 재개 지시가 아니다(실제 사고 재발 방지).
  if (!intentShapeOk(value, MAX_INTENT_CHARS)) return { isResume: false, reason: 'NOT_EXECUTABLE_SHAPE' };
  const target = stripNonExecutable(value).trim();
  const re = /(?:(?:이전|아까|보류|중단|멈춘|멈췄던|하던)\s*(?:작업|일|것|거)[^\n]{0,12}(?:이어|계속|재개|다시|복귀))|(?:이어서\s*(?:해|진행|시작))|(?:작업\s*재개)|(?:resume\s+previous)/iu;
  return re.test(target) ? { isResume: true, reason: 'RESUME_SIGNAL' } : { isResume: false, reason: 'NONE' };
}

export function detectSwitchIntent(text) {
  const value = String(text ?? '').trim();
  if (!value) return { isSwitch: false, goal: null, ordinal: null, reason: 'EMPTY' };
  if (!intentShapeOk(value, MAX_INTENT_CHARS)) return { isSwitch: false, goal: null, ordinal: null, reason: 'NOT_EXECUTABLE_SHAPE' };
  const target = stripNonExecutable(value).trim();
  if (!target) return { isSwitch: false, goal: null, ordinal: null, reason: 'NOT_EXECUTABLE_SHAPE' };
  for (const signal of SWITCH_SIGNALS) {
    const match = signal.re.exec(target);
    if (!match) continue;
    const ordinalMatch = /(\d+)\s*번/u.exec(target) ?? /(?:작업|태스크)\s*(\d+)/u.exec(target);
    const goal = extractSwitchGoal(target, signal.name);
    return {
      isSwitch: true,
      goal,
      ordinal: ordinalMatch ? Number(ordinalMatch[1]) : null,
      reason: signal.name,
      signal: signal.name,
    };
  }
  return { isSwitch: false, goal: null, ordinal: null, reason: 'NONE' };
}

/** 전환 문장에서 "새로 실행할 목표"만 뽑는다. 확실하지 않으면 null(호출자가 되묻는다). */
function extractSwitchGoal(text, signalName) {
  // 꼬리 요청어("…해줘/…진행해")는 떼어내지만, 그 때문에 동사가 사라져 명사구만 남는 경우를 대비해
  // 원문 꼬리(동사 포함)를 함께 보관한다(실측 결함: "차트 기능 먼저 진행해" → "차트 기능 먼저" → 지시 아님).
  const rawText = String(text).replace(/^(?:음|그럼|자|이제|일단)[,\s]+/u, '').trim();
  const cleaned = rawText
    .replace(/\s*(?:해\s*줘|해\s*주세요|해|하자|진행해|진행해줘|시작해|시작해줘)[.!?。]*\s*$/u, '')
    .trim();
  if (signalName === 'ORDINAL_FIRST') {
    // "2번 작업을 먼저 해" → 문장 자체가 목표가 아니다(대기 지시에서 찾아야 한다).
    return null;
  }
  if (signalName === 'PRIORITY_CHANGE') {
    // "우선순위를 차트로 바꿔줘" → 목표는 "차트"
    const match = /(?:우선순위|순서|작업\s*순서)\s*(?:를|을|은|는)?\s*(.+?)\s*(?:로|으로)?\s*(?:바꿔|변경|조정|올려|내려|바꾸)/u.exec(cleaned);
    const target = (match?.[1] ?? '').trim();
    return target.length >= 1 ? target : null;
  }
  const splitRe = /(?:중단|멈추|멈춰|보류|미루)[^\n]{0,12}?(?:하고|고|후|뒤|시키고서?)\s*/u;
  let candidate = cleaned;
  let withVerb = rawText;
  if (signalName === 'SUSPEND_THEN' || signalName === 'LATER_FIRST') {
    const tailClean = (cleaned.split(splitRe)[1] ?? '').trim();
    const tailRaw = (rawText.split(splitRe)[1] ?? '').trim();
    candidate = tailClean.length >= 2 ? tailClean : cleaned;
    withVerb = tailRaw.length >= 2 ? tailRaw : rawText;
  }
  // 꼬리 요청어를 떼어낸 결과가 "지시 동사/작업 ID"를 잃으면, 동사가 살아있는 원문 꼬리를 목표로 쓴다.
  if (!GOAL_ACTION.test(candidate) && !TASK_ID_LIKE.test(candidate)) {
    if (GOAL_ACTION.test(withVerb) || TASK_ID_LIKE.test(withVerb)) candidate = withVerb;
  }
  // "작업 2를 먼저" 처럼 순번만 가리키는 표현은 목표 문장이 아니다 → 대기 지시에서 찾는다.
  if (isOrdinalReference(candidate)) return null;
  return candidate.length >= 2 ? candidate : null;
}

/** "작업 2", "2번" 처럼 대기 지시의 순번만 가리키는 문장인가. */
function isOrdinalReference(value) {
  // "작업 2를 먼저 진행해" 처럼 동사가 붙은 순번 표현도 목표 문장이 아니다(대기 지시에서 찾는다).
  //   결함: 동사 보존 수정 이후 "작업 2를 먼저 진행해" 가 goal 로 새어 들어가 순번 조회가 깨졌다.
  return /^(?:작업\s*)?\d+\s*(?:번)?\s*(?:작업|태스크)?\s*(?:을|를|은|는)?\s*(?:먼저|우선|부터)?\s*(?:(?:진행|처리|시작|개발|수행)\s*)?(?:해|하자|해줘|줘|하세요)?[.!~]*$/u.test(String(value ?? '').trim());
}


/**
 * 일반 문장을 "질문"과 "작업 지시"로 나눈다.
 *
 * 왜 필요한가: 텔레그램에서 온 모든 문장을 대기열에 넣으면 사용자가 "지금 뭐 해?"라고 물어도
 * 답을 받지 못한다(이전 구현의 실제 버그). 반대로 모든 문장을 즉시 답변하면 "차트 먼저 해줘"
 * 같은 지시가 작업 순서에 반영되지 않는다. 그래서 문장형 지시만 대기열로 보낸다.
 *
 * 규칙(우선순위):
 *   1) 정보 요청(알려줘/보여줘/설명해/뭐야/왜/됐어 …)은 질문 → 즉시 답변.
 *   2) 요청/제안(해줘/하자/하는 게 어때/추가해/수정해/고쳐/올려 …)은 지시 → 대기열.
 *   3) 애매하면 질문으로 본다(답변은 누락되지 않고, 답변 내용은 작업 흐름의 지시함에도 기록된다).
 */
const ASK_SIGNAL = /(알려\s*줘|알려\s*주세요|보여\s*줘|보여\s*주세요|설명\s*(?:해|해줘|해\s*주세요)|뭐야|뭐지|뭐예요|뭐에요|무엇|왜|어디|언제|얼마|가능해|가능한가|가능한지|될까|됐어|됐나|했어|했나|있어|없어|인가요|입니까|나요|까\s*\?|\?\s*$|？\s*$)/u;
const DO_SIGNAL = /(해\s*줘|해\s*주세요|해\s*줘요|하자|하는\s*게\s*(?:어때|좋겠|낫)|하면\s*(?:어때|좋겠|낫)|추가해|추가하|수정해|수정하|변경해|변경하|구현해|구현하|고쳐|고치|만들어|삭제해|제거해|적용해|적용하|반영해|반영하|올려|내려|빼줘|빼\s*줘|넣어|시작해|시작하|중단해|멈춰|재개해|재개하|돌려|실행해|실행하|배포해|배포하|커밋해|커밋하|푸시해|테스트해|테스트하|바꿔|바꿔줘|먼저\s*(?:해|해줘|진행|처리|시작|개발)|부터\s*(?:해|개발|진행|처리|시작))/u;

/**
 * 질문 신호가 '명확한' 경우(물음표·의문사). 동작 동사가 섞여 있어도 질문으로 답한다.
 *   실사용 결함(2026-12-06): "…멈춰야 되는데 … 안 해. 뭐가 문제일까?" 가 '멈춰' 때문에
 *   지시(instruction)로 분류되어 접수 ACK 만 가고 답변이 오지 않았다(사용자 신고).
 */
const WH_ASK = /(뭐가|무엇이|무슨\s*(?:문제|이유|뜻)|왜\s|어떻게|어디(?:서|에|가)?\s|언제\s|얼마|일까|인가요|가능(?:해|한지|한가|합니까)|문제(?:야|인가|일까))/u;
// 요청·제안 표현은 물음표가 붙어도 '지시'다("차트 먼저 하는 게 어때?").
const REQUEST_SIGNAL = /(해\s*줘|해\s*주세요|해\s*줄래|해\s*주실|하자|하는\s*게\s*(?:어때|좋겠|낫)|하면\s*(?:어때|좋겠|낫))/u;

export function classifyIntent(text) {
  const value = String(text ?? '').trim();
  if (!value) return 'question';
  const request = REQUEST_SIGNAL.test(value);
  // 1) 질문이 명확하면 답한다(작업 중 대화 응답 보장). 단 요청·제안 표현이면 지시로 본다.
  if (!request && (WH_ASK.test(value) || /\?\s*$|？\s*$/u.test(value))) return 'question';
  const asks = ASK_SIGNAL.test(value);
  const does = DO_SIGNAL.test(value);
  if (does && !/(알려|보여|설명)/u.test(value)) return 'instruction';
  if (asks && !request) return 'question';
  return request ? 'instruction' : 'question';
}

/**
 * 메시지 → 명령. 명령이 아니면 goal(새 작업 지시)로 본다.
 * 반환: {kind:'stop'|'status'|'resume'|'help'|'tasks'|'goal'|'empty', arg, raw}
 */
export function parseCommand(text) {
  const raw = String(text ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return { contract: COMMANDS_CONTRACT, kind: 'empty', arg: null, raw };
  const notExecutable = {
    contract: COMMANDS_CONTRACT, kind: 'chat', arg: trimmed, raw, executable: false,
    switchIntent: { isSwitch: false, goal: null, ordinal: null, reason: 'NOT_EXECUTABLE_SHAPE' },
  };
  // 요구 1: 단독 명령행/엄격한 실행 형식이 아니면 명령이 아니다(장문·코드·표·인용문 → 비실행).
  const line = executableLine(trimmed);
  if (!line) return notExecutable;
  const [headRaw, ...rest] = line.split(/\s+/u);
  // 그룹 채팅에서는 명령이 "/stop@봇이름" 으로 온다. 예전 구현은 정확히 '/stop' 만 인식해서
  // 그룹에서 보낸 /stop 이 '대화' 로 분류되고 아무것도 중단되지 않았다(실제 버그).
  const head = headRaw.toLowerCase().replace(/^(\/[^\s@]+)@[^\s]+$/u, '$1');
  const kind = COMMAND_ALIASES.get(head) ?? null;
  if (kind) {
    // 맨 단어 명령('stop', '상태')은 메시지 전체가 그 한 단어일 때만 인정한다.
    // ("stop" 이라는 단어가 문장에 섞여 있어도 실행하지 않는다 — 불확실하면 일반 메시지)
    if (!headRaw.startsWith('/') && (rest.length > 0 || !/^[\p{L}\p{N}_]+[.!~]*$/u.test(headRaw))) return notExecutable;
    // 슬래시 제어명령은 "정확히 그 명령"일 때만 실행한다(인자를 받는 명령 제외).
    //   실측 결함(2026-12-06): `/stop 이라고 보내면 멈춰?` 가 kind:'stop' 으로 실행되어
    //   사용자의 질문만으로 진행 중 작업이 실제로 중단됐다. /resume·/status 도 같은 오탐이 가능했다.
    if (headRaw.startsWith('/') && rest.length > 0 && !ARG_COMMAND_KINDS.has(kind)) {
      const tail = rest.join(' ').trim();
      // 강조어 한 개("/stop now", "/stop 지금")는 허용한다. 그 밖의 꼬리 문장은 명령이 아니다.
      //   예: "/stop 이라고 보내면 멈춰?" → 실행 금지(질문으로 답변).
      if (!TRAILING_FILLER.test(tail)) return { ...notExecutable, reason: 'TRAILING_PROSE_AFTER_COMMAND' };
      return { contract: COMMANDS_CONTRACT, kind, arg: tail, raw, executable: true, emphasis: true, addressedAs: head === headRaw.toLowerCase() ? null : headRaw };
    }
    const arg = rest.join(' ').trim();
    return { contract: COMMANDS_CONTRACT, kind, arg: arg || null, raw, executable: true, addressedAs: head === headRaw.toLowerCase() ? null : headRaw };
  }
  // 질문형은 새 작업이 아니다("다음작업뭐야?" / "다음 작업 뭐가 남았어" → 대화).
  //   실제 사고: 질문이 newgoal 로 분류되어 워커가 스폰됐다(사용자에게는 "멈춰도 새 작업이 계속 생김").
  if (!isQuestionLine(trimmed) && CHANGE_DIRECTIVE.test(line)) {
    const directiveRest = /^(?:새\s*작업|작업\s*(?:변경|전환|교체)|방향\s*변경|우선순위\s*(?:변경|조정)|다음\s*작업|goal\s*:|new\s*:)\s*[:：\-–]?\s*(.*)$/iu.exec(line)?.[1] ?? '';
    if (!restIsQuestion(directiveRest)) return { contract: COMMANDS_CONTRACT, kind: 'newgoal', arg: line, raw, executable: true, explicit: true };
  }
  return { contract: COMMANDS_CONTRACT, kind: 'chat', arg: trimmed, raw, executable: true, switchIntent: detectSwitchIntent(trimmed) };
}

/**
 * 신원 확인.
 *
 * 실제 결함(2026-12-06): 자동매매방(-1004468062565)이 allowedChats 에 들어 있어(api-server/.env
 * TELEGRAM_CHAT_ID) 그 방의 **누구나** /stop 을 실행할 수 있었다(CHAT_ALLOWED). 채팅방은
 * "누가 말했는지"를 증명하지 못한다 → 상태를 바꾸는 명령은 반드시 userId 허용목록으로만 통과시킨다.
 *
 * @param {{userId?:string, chatId?:string}} identity
 * @param {{allowedUserIds?:string[], allowedChatIds?:string[], requireUser?:boolean}} policy
 *        requireUser=true 이면 채팅방 허용만으로는 부족하고 userId 가 허용목록에 있어야 한다.
 */
export function isAllowedIdentity({ userId, chatId } = {}, { allowedUserIds = [], allowedChatIds = [], requireUser = false } = {}) {
  const u = String(userId ?? '').trim();
  const c = String(chatId ?? '').trim();
  const users = allowedUserIds.map((value) => String(value).trim()).filter(Boolean);
  const chats = allowedChatIds.map((value) => String(value).trim()).filter(Boolean);
  if (users.length === 0 && chats.length === 0) return { allowed: false, reason: 'NO_ALLOWLIST_CONFIGURED' };
  if (u && users.includes(u)) return { allowed: true, reason: 'USER_ALLOWED' };
  if (requireUser) return { allowed: false, reason: users.length === 0 ? 'NO_USER_ALLOWLIST' : 'USER_NOT_ALLOWED' };
  if (c && chats.includes(c)) return { allowed: true, reason: 'CHAT_ALLOWED' };
  return { allowed: false, reason: 'NOT_ALLOWED' };
}

/** 상태를 바꾸는(또는 작업을 중단시키는) 발화인가 — 채팅방 허용만으로는 실행 금지. */
/**
 * 제어 발화의 종류('stop'|'resume'|'reorder'|null).
 * 슬래시 명령과 자연어를 **같은 규칙**으로 판정한다(중단/재개/순서변경만).
 * 긴급 제어 레인(telegram-peek)이 이 함수로 "가로챌 문장"을 고른다.
 */
export function classifyControlKind(parsed, text = '') {
  if (!parsed || parsed.executable === false) return null;
  if (parsed.kind === 'stop') return 'stop';
  if (parsed.kind === 'resume') return 'resume';
  if (parsed.kind === 'reorder') return 'reorder';
  if (parsed.kind !== 'chat') return null;
  const body = parsed.arg ?? text;
  if (detectStopIntent(body).isStop) return 'stop';
  if (detectResumeIntent(body).isResume) return 'resume';
  if (detectReorderIntent(body).isReorder) return 'reorder';
  return null;
}

export function isControlUtterance(parsed, text = '') {
  const kind = String(parsed?.kind ?? '');
  if (kind === 'stop' || kind === 'resume' || kind === 'newgoal') return true;
  if (kind !== 'chat' || parsed?.executable === false) return false;
  const value = String(parsed?.arg ?? text ?? '');
  if (!value) return false;
  if (detectStopIntent(value).isStop) return true;
  if (detectResumeIntent(value).isResume) return true;
  if (detectReorderIntent(value).isReorder) return true;
  if (detectSwitchIntent(value).isSwitch) return true;
  return false;
}

function fmtPids(list = []) {
  if (!Array.isArray(list) || list.length === 0) return '없음';
  return list.map((entry) => `pid ${entry.pid}${entry.comm ? `(${entry.comm})` : ''}`).join(', ');
}

/** /stop 응답 — 실제 종료/생존 PID 를 그대로 보고한다(거짓 성공 금지). */
export function formatStopReply(result, { alreadyStopped = false } = {}) {
  const lines = [];
  const ok = result?.ok === true;
  const interrupted = result?.interrupted ?? null;
  const workKilled = Number(interrupted?.workKilled ?? 0);
  const turnIdle = interrupted ? interrupted.idle !== false : true;
  const turnSurvived = Array.isArray(interrupted?.survived) ? interrupted.survived : [];
  const survived = Array.isArray(result?.survived) ? result.survived : [];
  const turnPids = (interrupted?.turns ?? []).map((entry) => entry.turnPid).filter(Boolean);

  if (!ok || survived.length > 0 || turnSurvived.length > 0) {
    lines.push('⚠️ 멈추지 못했습니다 — 일부 프로세스가 살아 있습니다.');
  } else if (workKilled > 0) {
    lines.push('⏹ 멈췄습니다. 하던 작업을 즉시 중단했습니다.');
  } else if (interrupted?.found === true && turnIdle) {
    lines.push('⏹ 이미 멈춰 있습니다 — 진행 중인 작업이 없습니다.');
  } else {
    lines.push('⏹ 멈췄습니다.');
  }
  lines.push(`• 상태 기록: ${result?.state ?? 'UNKNOWN'} (seq ${result?.stopSeq ?? '-'})`);
  if (turnPids.length > 0) {
    lines.push(`• 세션 턴: pid ${turnPids.join(', ')} — 작업 자식 ${workKilled}개 종료`);
    lines.push('• 세션 프로세스는 유지했습니다(대화는 계속 가능).');
  } else {
    lines.push('• 세션 턴: 발견되지 않음(이미 종료됨)');
  }
  lines.push(`• 추적 작업: ${Array.isArray(result?.targets) ? result.targets.length : 0}건`);
  lines.push(`• 종료된 PID: ${fmtPids(result?.terminated)}`);
  if (survived.length > 0) lines.push(`• ❗ 살아남은 PID: ${fmtPids(survived)}`);
  if (turnSurvived.length > 0) lines.push(`• ❗ 살아남은 작업 자식: ${fmtPids(turnSurvived)}`);
  if (Array.isArray(result?.skippedProtected) && result.skippedProtected.length > 0) {
    lines.push(`• 보호로 제외: ${result.skippedProtected.map((entry) => `pid ${entry.pid}`).join(', ')}`);
  }
  const docker = Array.isArray(result?.docker) ? result.docker : [];
  lines.push(`• Docker: ${docker.length === 0 ? '대상 없음' : docker.map((entry) => `${entry.id.slice(0, 12)}=${entry.stopped ? '중단' : '미중단'}`).join(', ')}`);
  lines.push('• 보존: 코드·git 변경·체크포인트·작업 큐는 삭제하지 않았습니다.');
  lines.push('• 자동 재개 차단: STOPPED 상태를 디스크에 기록했습니다(재시작 후에도 유지).');
  lines.push('• 이어서 하기: "이어서 해" 또는 /resume');
  return lines.join('\n');
}

export function formatResumeReply(result) {
  if (!result) return '재개 결과를 확인할 수 없습니다.';
  if (result.reason === 'DUPLICATE_RESUME') {
    return `이미 실행 중인 작업이 있습니다(pid ${result.pid ?? '?'}). 중복 실행하지 않았습니다.\n현재 상태는 /status 로 확인하세요.`;
  }
  if (result.reason === 'RESUME_REFUSED_NO_STOP_STATE') {
    return '중단 기록이 없어 재개할 작업이 없습니다. 새 목표는 /new <목표> 로 시작합니다.';
  }
  if (result.reason === 'RESUME_ALREADY_RUNNING_STATE') {
    return '이미 재개(RUNNING) 상태입니다. 살아있는 워커가 없으면 새 목표(/new)로 시작하거나 /stop 후 /resume 하세요.';
  }
  if (result.reason === 'NO_PRESERVED_CHECKPOINT') {
    return '보존된 체크포인트가 없어 이전 작업을 이어갈 수 없습니다. /status 로 보류 기록을 확인하세요.';
  }
  if (result.reason === 'RESUME_REFUSED_CHILD_ALIVE') {
    return `이전 작업 프로세스가 아직 살아 있어 재개하지 않았습니다(${fmtPids(result.survived)}). /stop 을 먼저 실행하세요.`;
  }
  if (result.reason === 'RESUME_REFUSED_TURN_ALIVE') {
    return `아직 작업이 돌고 있어 재개하지 않았습니다(pid ${result.pid ?? '?'}).\n먼저 "멈춰" 또는 /stop 으로 중단한 뒤 "이어서 해" 라고 하세요.`;
  }
  if (result.reason === 'RESUME_NO_SESSION') {
    return '이어갈 세션을 찾지 못했습니다. /status 로 보류 기록을 확인하거나 /new <목표> 로 새로 시작하세요.';
  }
  if (result.reason === 'RESUME_DELEGATED_TO_SESSION') {
    return [
      `▶️ 이어서 하겠습니다 — 살아있는 대화 세션에 진행을 맡겼습니다 (${result.sessionId ?? '세션 미확인'}).`,
      '• 같은 작업이 두 번 실행되지 않도록 새 프로세스는 띄우지 않았습니다.',
      '• 진행 상황은 /status 또는 "상태 알려줘" 로 확인하세요.',
    ].join('\n');
  }
  if (result.reason === 'GATEWAY_ALIVE_DELEGATED') {
    return [
      '▶️ 이어서 하겠습니다 — 재개 요청을 대화 세션에 전달했습니다.',
      `• 텔레그램 게이트웨이가 살아 있어(pid ${result.gatewayPid ?? '?'}) 그 세션의 에이전트가 직접 이어받습니다.`,
      '• 같은 작업이 두 번 실행되지 않도록 별도 프로세스는 띄우지 않았습니다.',
      '• 진행 상황은 /status 또는 "상태 알려줘" 로 확인하세요.',
    ].join('\n');
  }
  if (result.reason === 'RESUME_SPAWN_FAILED') {
    return '⚠️ 재개 프로세스를 시작하지 못했습니다. 잠시 후 다시 시도하거나 /status 를 확인하세요.';
  }
  if (result.ok !== true) return `⚠️ 재개 실패: ${result.reason ?? 'UNKNOWN'}`;
  const lines = [];
  lines.push('▶️ 이어서 하겠습니다.');
  if (result.taskId) lines.push(`• 작업: ${result.taskId}`);
  if (result.sessionId) lines.push(`• 세션: ${result.sessionId}`);
  if (result.phase) lines.push(`• 재개 단계: ${result.phase}`);
  lines.push(`• 실행 PID: ${result.pid ?? '?'}${result.pgid ? ` (pgid ${result.pgid})` : ''}`);
  if (Array.isArray(result.work?.pendingSteps) && result.work.pendingSteps.length > 0) {
    lines.push(`• 이어갈 일: ${result.work.pendingSteps.slice(0, 3).join(' | ')}`);
  }
  lines.push('• 완료된 작업은 다시 실행하지 않습니다(보존된 완료 단계 기준).');
  if (result.concurrentSessionProcess) lines.push('• 참고: 대화 세션이 함께 떠 있습니다(중복 발화를 피하려면 대화는 그대로 두세요).');
  lines.push('• 상태 확인: /status · 중단: "멈춰" 또는 /stop');
  return lines.join('\n');
}

/** 접수 응답(추가 지시). 절대 "처리했다"고 말하지 않는다 — 접수만 한다. */
export function formatQueuedReply(queued, { busyTask = null, busy = null } = {}) {
  const item = queued?.item ?? null;
  const running = busy === null ? Boolean(busyTask) : busy === true;
  const lines = [];
  if (queued?.duplicate) {
    lines.push('📥 이미 접수된 동일 지시입니다(중복 실행하지 않습니다).');
  } else {
    lines.push('📥 접수했습니다. 현재 작업은 중단하지 않습니다.');
  }
  if (busyTask) lines.push(`• 진행 중: ${busyTask}`);
  if (item) {
    lines.push(`• 대기 번호: ${queued.position}번째 (seq ${item.seq})`);
    lines.push(`• 지시 내용: ${String(item.text).slice(0, 120)}`);
  }
  lines.push(running
    ? '• 처리 방식: 앞선 작업이 끝난 뒤 접수 순서대로 반영합니다.'
    : '• 처리 방식: 대기 중인 작업이 없어 순서대로 바로 반영합니다.');
  lines.push('• 확인: /status (대기/완료 지시 목록) · 즉시 중단: /stop · 즉시 전환: /new <목표>');
  return lines.join('\n');
}

export function formatReorderReply(result, { signal = null } = {}) {
  const isCancel = signal === 'CANCEL';
  if (!result || result.ok !== true) {
    const reason = result?.reason ?? 'UNKNOWN';
    const lines = [isCancel ? '🤔 대기 작업을 취소하지 못했습니다.' : '🤔 작업 순서를 바꾸지 못했습니다.'];
    if (reason === 'NO_PENDING') lines.push('• 대기 중인 작업이 없습니다.');
    else if (reason === 'TARGET_NOT_FOUND') lines.push('• 해당 번호의 대기 작업을 찾지 못했습니다.');
    else lines.push(`• 사유: ${reason}`);
    if (Array.isArray(result?.pending) && result.pending.length > 0) {
      lines.push('• 현재 대기 순서:');
      result.pending.slice(0, 10).forEach((item, index) => lines.push(`  ${index + 1}. ${String(item.text).slice(0, 60)}`));
      lines.push('• 예: "1번 먼저 해" 처럼 번호로 지정하세요.');
    } else {
      lines.push('• /status 로 대기 지시를 확인하세요.');
    }
    lines.push('• 진행 중인 작업은 건드리지 않았습니다.');
    return lines.join('\n');
  }
  const lines = [];
  if (isCancel) lines.push('🗑 대기 작업을 취소했습니다(진행 중 작업은 그대로).');
  else if (result.reason === 'ALREADY_FIRST') lines.push('✅ 이미 맨 앞입니다(순서 변경 없음).');
  else if (result.reason === 'DEMOTED') lines.push('✅ 해당 작업을 뒤로 미뤘습니다.');
  else lines.push('✅ 작업 순서를 바꿨습니다.');
  if (result.item) lines.push(`• 대상: ${String(result.item.text).slice(0, 100)}`);
  if (result.from && result.to) lines.push(`• 위치: ${result.from}번 → ${result.to}번`);
  lines.push('• 진행 중인 작업은 중단하지 않았습니다.');
  if (Array.isArray(result.pending) && result.pending.length > 0) {
    lines.push('• 대기 순서:');
    result.pending.slice(0, 10).forEach((item, index) => lines.push(`  ${index + 1}. ${String(item.text).slice(0, 60)}`));
  }
  if (signal === 'ORDER') lines.push('• 번호로 지정: "2번 먼저 해"');
  lines.push('• 확인: /status');
  return lines.join('\n');
}

export function formatGoalReply(result) {
  if (!result) return '새 작업 전환 결과를 확인할 수 없습니다.';
  if (result.reason === 'GATEWAY_ALIVE_DELEGATED') {
    return [
      '▶️ 새 작업 지시를 대화 세션에 전달했습니다.',
      `• 텔레그램 게이트웨이가 살아 있어(pid ${result.gatewayPid ?? '?'}) 그 세션의 에이전트가 직접 시작합니다.`,
      '• 중복 실행을 막기 위해 별도 워커는 띄우지 않았습니다.',
      '• 진행 상황은 /status 로 확인하세요.',
    ].join('\n');
  }
  const lines = [];
  if (result.previousStopped) {
    lines.push(`⏹ 기존 작업(${result.previousTaskId ?? '알 수 없음'})을 먼저 중단했습니다.`);
    lines.push(`• 종료 확인: ${result.previousVerification?.allGone === true ? '전 프로세스 종료' : '잔여 프로세스 있음'}`);
    lines.push('• 체크포인트는 보존했습니다.');
  }
  if (result.ok === true) {
    lines.push('▶️ 새 목표로 작업을 시작했습니다.');
    if (result.taskId) lines.push(`• 작업 ID: ${result.taskId}`);
    if (result.goal) lines.push(`• 목표: ${String(result.goal).slice(0, 200)}`);
    if (result.pid) lines.push(`• 실행 PID: ${result.pid}${result.pgid ? ` (pgid ${result.pgid})` : ''}`);
  } else {
    lines.push(`⚠️ 새 작업 시작 실패: ${result.reason ?? 'UNKNOWN'}`);
  }
  lines.push('• 중단: /stop · 상태: /status');
  return lines.join('\n');
}

/**
 * 전환 응답 — 실제 검증 결과만 보고한다(보류 성공/실패를 숨기지 않는다).
 */
export function formatSwitchReply(result, { goal = null } = {}) {
  if (!result) return '작업 전환 결과를 확인할 수 없습니다.';
  const lines = [];
  if (result.reason === 'PREVIOUS_CHILDREN_ALIVE') {
    lines.push('⚠️ 기존 작업 프로세스가 아직 종료되지 않아 새 작업을 시작하지 않았습니다.');
    lines.push(`• 살아있는 PID: ${fmtPids(result.survived)}`);
    lines.push('• 기존 작업은 보류 상태로 기록했습니다. 잠시 후 /resume 또는 /new 로 다시 시도하세요.');
    return lines.join('\n');
  }
  if (result.reason === 'SWITCH_GOAL_UNRESOLVED') {
    lines.push('🤔 어떤 작업을 먼저 할지 확정하지 못했습니다.');
    lines.push('• 대기 중인 지시에서 해당 번호를 찾지 못했습니다.');
    lines.push('• 예: "2번 작업을 먼저 해" → /status 의 대기 지시 번호로 확인하거나 /new <목표> 로 지정하세요.');
    lines.push('• 현재 작업은 그대로 계속 실행 중입니다.');
    return lines.join('\n');
  }
  if (result.ok !== true) {
    lines.push(`⚠️ 작업 전환 실패: ${result.reason ?? 'UNKNOWN'}`);
    if (Array.isArray(result.survived) && result.survived.length > 0) lines.push(`• 살아있는 PID: ${fmtPids(result.survived)}`);
    return lines.join('\n');
  }
  if (result.previousStopped) {
    lines.push(`⏸ 기존 작업(${result.previousTaskId ?? '알 수 없음'})을 보류했습니다.`);
    lines.push(`• 프로세스 종료 확인: ${result.previousVerification?.allGone === true ? '전 프로세스 종료' : '잔여 프로세스 있음'}`);
    if (result.preservedCheckpointPath) lines.push(`• 체크포인트 보존: ${String(result.preservedCheckpointPath).replace(/^.*\/preserved\//u, 'preserved/')}`);
    lines.push('• 완료/미완료 단계·수정 파일·테스트 결과를 보존했습니다. 나중에 "이전 작업 이어서 해" 로 재개됩니다.');
  }
  lines.push('▶️ 새 작업을 먼저 시작했습니다.');
  if (result.taskId) lines.push(`• 작업 ID: ${result.taskId}`);
  if (result.goal ?? goal) lines.push(`• 목표: ${String(result.goal ?? goal).slice(0, 200)}`);
  if (result.pid) lines.push(`• 실행 PID: ${result.pid}${result.pgid ? ` (pgid ${result.pgid})` : ''}`);
  lines.push('• 상태: /status · 즉시 중단: /stop · 이전 작업 재개: /resume');
  return lines.join('\n');
}

/**
 * 명령 실행. deps 는 실제 구현(controller.mjs)이며, 테스트에서는 대체 구현을 주입한다.
 * 반환: {kind, reply, ok, result}
 */export async function handleMessage({ text, userId, chatId, deps, transport = 'unknown', mark = null }) {
  const parsed = parseCommand(text);
  // 단계별 타임스탬프(수신 → 분류 → 큐 저장 → 실행완료). 수신 시각은 파이프라인이 기록한다.
  const stage = typeof mark === 'function' ? mark : () => {};
  stage('classified', { kind: parsed.kind });
  // 상태를 바꾸는 발화(중단/재개/새 작업/순서 변경)는 userId 허용목록만 인정한다.
  const requireUser = isControlUtterance(parsed, text);
  const allowed = isAllowedIdentity({ userId, chatId }, {
    allowedUserIds: deps.allowedUserIds ?? [],
    allowedChatIds: deps.allowedChatIds ?? [],
    requireUser,
  });
  if (!allowed.allowed) {
    await deps.log?.({ event: 'COMMAND_DENIED', transport, reason: allowed.reason, requireUser, userId: String(userId ?? ''), chatId: String(chatId ?? '') });
    return { contract: COMMANDS_CONTRACT, kind: 'denied', ok: false, reply: `권한이 없습니다(${allowed.reason}).`, result: null };
  }

  if (parsed.kind === 'stop') {
    const result = await deps.stop({ reason: 'USER_STOP', by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
    await deps.log?.({ event: 'COMMAND_STOP', transport, ok: result?.ok === true, stopSeq: result?.stopSeq ?? null, survived: result?.survived ?? [] });
    stage('exec_done', { kind: 'stop', ok: result?.ok === true });
    return { contract: COMMANDS_CONTRACT, kind: 'stop', ok: result?.ok === true, reply: formatStopReply(result, { alreadyStopped: result?.alreadyStopped === true }), result };
  }

  if (parsed.kind === 'status') {
    const summary = await deps.status({ transport });
    const text2 = deps.formatStatus ? deps.formatStatus(summary) : JSON.stringify(summary, null, 2);
    await deps.log?.({ event: 'COMMAND_STATUS', transport, state: summary?.state ?? null });
    stage('exec_done', { kind: 'status', state: summary?.state ?? null });
    return { contract: COMMANDS_CONTRACT, kind: 'status', ok: true, reply: text2, result: summary };
  }

  if (parsed.kind === 'resume') {
    const result = await deps.resume({ by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
    await deps.log?.({ event: 'COMMAND_RESUME', transport, ok: result?.ok === true, reason: result?.reason ?? null });
    stage('exec_done', { kind: 'resume', ok: result?.ok === true, reason: result?.reason ?? null });
    return { contract: COMMANDS_CONTRACT, kind: 'resume', ok: result?.ok === true, reply: formatResumeReply(result), result };
  }

  if (parsed.kind === 'tasks') {
    const summary = await deps.status({ transport });
    const lines = ['📋 작업 큐 요약'];
    const queue = summary?.queue;
    if (queue) lines.push(`• 전체 ${queue.total} / OPEN ${queue.open} / DONE ${queue.done} / BLOCKED ${queue.blocked}`);
    else lines.push('• 큐 정보 확인 불가');
    lines.push(`• 현재 상태: ${summary?.stateLabel ?? 'UNKNOWN'}`);
    return { contract: COMMANDS_CONTRACT, kind: 'tasks', ok: true, reply: lines.join('\n'), result: summary };
  }

  if (parsed.kind === 'help') {
    return {
      contract: COMMANDS_CONTRACT,
      kind: 'help',
      ok: true,
      reply: [
        '제어 명령',
        '/stop 또는 "멈춰" — 하던 작업 즉시 중단(세션 턴의 작업 프로세스 종료, 실제 PID 검증)',
        '/status — 실제 프로세스/세션/체크포인트 대조 상태',
        '/resume 또는 "이어서 해" — 중단한 작업을 이어서 실행',
        '/tasks — 작업 큐 요약',
        '/new <목표> — 작업 전환(기존 작업 중단·검증·체크포인트 보존 후 새 작업)',
        '"2번 먼저 해" — 대기 작업 순서 변경(중단 없음)',
        '"이건 나중에 해" — 해당 작업을 뒤로 미룸',
        '그 외 문장 = 질문/대화(작업을 중단하지 않고 즉시 답변)',
      ].join('\n'),
      result: null,
    };
  }

  if (parsed.kind === 'newgoal') {
    const explicit = parsed.explicit === true || /^\/(new|goal|새작업)/iu.test(String(text ?? '').trim());
    const goal = String(parsed.arg ?? '').replace(/^\/\S+\s*/u, '').trim();
    if (!goal) {
      return { contract: COMMANDS_CONTRACT, kind: 'newgoal', ok: false, reply: '사용법: /new <새 목표 문장>\n(예: /new AI 차트 재연결 실패 복구 구현)', result: null };
    }
    // 요구 2: 길이·한 줄·코드/인용 여부 검증을 통과해야만 새 작업을 만든다.
    const verdict = validateGoal(goal, { explicit });
    if (!verdict.ok) {
      await deps.log?.({ event: 'NEW_GOAL_REJECTED', transport, reason: verdict.reason, length: goal.length });
      return {
        contract: COMMANDS_CONTRACT, kind: 'newgoal-rejected', ok: false,
        reply: formatGoalRejected(verdict.reason, { goal, length: goal.length }),
        result: { reason: verdict.reason, length: goal.length },
      };
    }
    const busy = deps.isBusy ? await deps.isBusy() : false;
    if (busy && !explicit && typeof deps.enqueue === 'function') {
      const queued = await deps.enqueue({ text: goal, kind: 'new-goal', by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
      await deps.log?.({ event: 'COMMAND_QUEUED', transport, kind: 'new-goal', seq: queued?.item?.seq ?? null });
      return { contract: COMMANDS_CONTRACT, kind: 'queued', ok: true, reply: formatQueuedReply(queued), result: queued };
    }
    const result = await deps.switchGoal({ goal, by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
    await deps.log?.({ event: 'COMMAND_NEW_GOAL', transport, ok: result?.ok === true, previousStopped: result?.previousStopped === true, goal: goal.slice(0, 200) });
    return { contract: COMMANDS_CONTRACT, kind: 'newgoal', ok: result?.ok === true, reply: formatGoalReply(result), result };
  }

  if (parsed.kind === 'chat') {
    const intent = classifyIntent(parsed.arg ?? text);
    const busy = deps.isBusy ? await deps.isBusy() : false;

    // 우선순위 2.2: 자연어 중단("멈춰", "그만", "중단해") — /stop 과 동일 경로.
    //   실사용 결함: 이 표현이 일반 지시로 분류되어 대기열에만 쌓이고 작업은 계속 돌았다.
    const stopIntent = detectStopIntent(parsed.arg ?? text);
    if (stopIntent.isStop) {
      const result = await deps.stop({ reason: 'USER_STOP_NL', by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
      await deps.log?.({ event: 'COMMAND_STOP_NL', transport, ok: result?.ok === true, stopSeq: result?.stopSeq ?? null, survived: result?.survived ?? [] });
      stage('exec_done', { kind: 'stop-nl', ok: result?.ok === true });
      return { contract: COMMANDS_CONTRACT, kind: 'stop', intent: 'instruction', ok: result?.ok === true, reply: formatStopReply(result, { alreadyStopped: result?.alreadyStopped === true }), result };
    }

    // 우선순위 2.5: "이전 작업 이어서 해" — 보류한 체크포인트에서 재개.
    const resumeIntent = detectResumeIntent(parsed.arg ?? text);
    if (resumeIntent.isResume && typeof deps.resumePrevious === 'function') {
      const result = await deps.resumePrevious({ by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
      stage('exec_done', { kind: 'resume-previous', ok: result?.ok === true });
      await deps.log?.({ event: 'COMMAND_RESUME_PREVIOUS', transport, ok: result?.ok === true, reason: result?.reason ?? null });
      return { contract: COMMANDS_CONTRACT, kind: 'resume', intent: 'instruction', ok: result?.ok === true, reply: formatResumeReply(result), result };
    }

    // 우선순위 2.7: 작업 순서 변경("2번 먼저 해", "이건 나중에 해", "순서 바꿔").
    //   중단/전환과 구분한다 — 순서 변경은 작업을 죽이지 않고 대기열만 재정렬한다.
    const reorderIntent = detectReorderIntent(parsed.arg ?? text);
    if (reorderIntent.isReorder && typeof deps.reorder === 'function') {
      // "3번 취소해" → 대기 지시 제거(cancelInstruction). 진행 중 작업은 건드리지 않는다.
      const result = reorderIntent.signal === 'CANCEL' && typeof deps.cancelQueued === 'function'
        ? await deps.cancelQueued({ ordinal: reorderIntent.ordinal, by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport })
        : await deps.reorder({
          ordinal: reorderIntent.ordinal, signal: reorderIntent.signal,
          by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport,
        });
      stage('exec_done', { kind: reorderIntent.signal === 'CANCEL' ? 'cancel' : 'reorder', ok: result?.ok === true });
      await deps.log?.({ event: reorderIntent.signal === 'CANCEL' ? 'COMMAND_CANCEL_QUEUED' : 'COMMAND_REORDER', transport, signal: reorderIntent.signal, ordinal: reorderIntent.ordinal, ok: result?.ok === true, reason: result?.reason ?? null });
      return { contract: COMMANDS_CONTRACT, kind: reorderIntent.signal === 'CANCEL' ? 'cancel' : 'reorder', intent: 'instruction', ok: result?.ok === true, reply: formatReorderReply(result, { signal: reorderIntent.signal }), result };
    }

    // 우선순위 3: 명확한 우선순위 변경(자연어). 접두 키워드 없이도 동작해야 한다.
    //   /stop(1) > /resume(2) > 전환(3) > 일반 지시(4) > 질문(5) 순서를 지킨다.
    const switchIntent = parsed.switchIntent ?? detectSwitchIntent(parsed.arg ?? text);
    if (switchIntent.isSwitch) {
      let goal = switchIntent.goal;
      if (!goal && switchIntent.ordinal && typeof deps.goalForOrdinal === 'function') {
        goal = await deps.goalForOrdinal(switchIntent.ordinal);
      }
      // 요구 2: 추론한 goal 은 길이·형태·명시적 작업 의도 검증을 통과해야만 새 작업이 된다.
      const verdict = goal ? validateGoal(goal, { explicit: false }) : { ok: false, reason: 'GOAL_UNRESOLVED' };
      await deps.log?.({
        event: 'SWITCH_INTENT', transport, signal: switchIntent.signal, ordinal: switchIntent.ordinal,
        goal: goal ? String(goal).slice(0, 160) : null, busy,
        goalValid: verdict.ok === true, goalReason: verdict.reason,
      });
      if (!verdict.ok && goal) {
        // 장문/질문/지시문을 새 작업으로 바꾸지 않는다 — 일반 메시지 경로로 흘려보낸다.
        await deps.log?.({ event: 'SWITCH_GOAL_REJECTED', transport, signal: switchIntent.signal, reason: verdict.reason, goalPreview: String(goal).replace(/\s+/gu, ' ').slice(0, 120), length: String(goal).length });
      }
      if (busy && goal && verdict.ok) {
        const result = await deps.switchGoal({
          goal, mode: 'suspend', by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport, source: 'natural-language',
        });
        stage('exec_done', { kind: 'switch', ok: result?.ok === true });
        await deps.log?.({ event: 'COMMAND_SWITCH', transport, ok: result?.ok === true, reason: result?.reason ?? null, previousStopped: result?.previousStopped === true });
        return { contract: COMMANDS_CONTRACT, kind: 'switch', intent: 'instruction', ok: result?.ok === true, reply: formatSwitchReply(result, { goal }), result };
      }
      if (busy && !goal) {
        // 순번만 말했는데 대기 지시에서 찾지 못함 → 작업을 건드리지 않고 되묻는다(추측 금지).
        await deps.log?.({ event: 'SWITCH_GOAL_UNRESOLVED', transport, ordinal: switchIntent.ordinal });
        return {
          contract: COMMANDS_CONTRACT, kind: 'switch-unresolved', intent: 'instruction', ok: false,
          reply: formatSwitchReply({ reason: 'SWITCH_GOAL_UNRESOLVED' }), result: null,
        };
      }
      // 실행 중 작업이 없으면 새 프로세스를 즉시 만들지 않고 FIFO 대기열에 '먼저 실행'으로 넣는다.
      //   (단, goal 검증을 통과한 경우에만 — 장문/질문/지시문은 새 작업으로 만들지 않는다)
      if (goal && verdict.ok && typeof deps.enqueue === 'function') {
        const queued = await deps.enqueue({ text: goal, kind: 'new-goal', by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
        stage('queued', { seq: queued?.item?.seq ?? null });
        await deps.log?.({ event: 'COMMAND_QUEUED', transport, kind: 'new-goal', seq: queued?.item?.seq ?? null, source: 'natural-language-switch' });
        return {
          contract: COMMANDS_CONTRACT,
          kind: queued?.duplicate ? 'queued-duplicate' : 'queued',
          intent: 'instruction',
          ok: true,
          reply: [
            '📥 우선순위 변경을 접수했습니다(실행 중 작업 없음).',
            `• 대기 번호: ${queued?.position ?? '-'}번째 (seq ${queued?.item?.seq ?? '-'})`,
            '• 처리 방식: 대기열 순서대로 새 작업으로 시작합니다.',
            '• 확인: /status',
          ].join('\n'),
          result: queued,
        };
      }
    }

    // 요구 2: 실행 형식(한 줄·짧은 길이·코드/표/인용 없음)을 통과하지 못한 장문은
    //   '대기열'로도 넘기지 않는다. 대기열은 나중에 작업을 만드는 경로이기 때문이다(실측 결함).
    if (intent === 'instruction' && parsed.executable !== false && typeof deps.enqueue === 'function') {
      // 작업 지시: 작업 중이든 아니든 대기열에 "먼저" 저장한다(유실 금지).
      // 접수 응답은 큐 저장 직후 즉시 나간다 — 디스패처의 작업 완료를 기다리지 않는다.
      const status = busy ? await deps.status({ transport }) : null;
      const busyTask = status?.task?.taskId
        ? `${status.task.taskId}${status.task.phase ? ` (${status.task.phase})` : ''}`
        : null;
      const queued = await deps.enqueue({ text: parsed.arg, kind: 'instruction', by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
      stage('queued', { seq: queued?.item?.seq ?? null });
      await deps.log?.({ event: 'COMMAND_QUEUED', transport, kind: 'instruction', seq: queued?.item?.seq ?? null, duplicate: queued?.duplicate === true, busy });
      return {
        contract: COMMANDS_CONTRACT,
        kind: queued?.duplicate ? 'queued-duplicate' : 'queued',
        intent,
        ok: true,
        reply: formatQueuedReply(queued, { busyTask, busy }),
        result: queued,
      };
    }
    // 질문: 실제 상태를 읽어 답한다(작업 중단 없음). 작업 중이면 그 사실을 머리말로 알린다.
    const chat = await deps.chat({ text: parsed.arg, by: `telegram:${userId ?? chatId ?? 'unknown'}`, transport });
    stage('exec_done', { intent });
    await deps.log?.({ event: 'COMMAND_CHAT', transport, ok: chat?.ok !== false, model: chat?.model ?? null, taskAlive: chat?.taskAlive ?? null, delegated: chat?.delegated === true, silent: chat?.silent === true });
    // 답변은 "작업하는 세션 에이전트"가 한다. 브리지는 접수만 알리고 중복 메시지를 보내지 않는다
    //   (무료 AI 가 만든 두 번째 목소리가 사용자를 헷갈리게 했다 — 2026-12-06 사용자 지적).
    if (chat?.silent === true) {
      return { contract: COMMANDS_CONTRACT, kind: 'chat', intent, ok: chat?.ok !== false, reply: null, silent: true, result: chat };
    }
    const header = chat?.taskAlive ? '💬 (작업은 계속 진행 중입니다)\n' : '';
    return { contract: COMMANDS_CONTRACT, kind: 'chat', intent, ok: chat?.ok !== false, reply: `${header}${chat?.reply ?? '응답을 만들 수 없습니다.'}`, result: chat };
  }

  return { contract: COMMANDS_CONTRACT, kind: parsed.kind, ok: false, reply: '처리할 수 없는 메시지입니다.', result: null };
}
