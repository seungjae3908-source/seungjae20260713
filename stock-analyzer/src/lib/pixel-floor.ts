/**
 * PIXEL FLOOR — 우리 앱 전체 화면의 픽셀 디자인 토큰.
 *
 * 색·간격·글꼴의 단일 출처다. 컴포넌트는 raw hex 를 쓰지 않고 여기 값만 쓴다.
 * (참고한 사이트의 CSS/그림을 복사한 것이 아니라, 픽셀 화면이라는 형식만 우리 값으로 다시 만든 것이다.)
 */
export const PIXEL = {
  /** 화면 바탕 — 살짝 가라앉힌 회청색(순백은 눈이 아프다) */
  bg: '#dfe6f0',
  /** 상단 바·구획 바탕 */
  shell: '#f2f5fa',
  /** 패널 바탕 */
  panel: '#f6f8fc',
  /** 패널 안 강조 블록 */
  panelAlt: '#e7edf6',
  /** 테두리 */
  line: '#b6c2d4',
  /** 옅은 테두리 */
  lineSoft: '#cfd9e6',
  text: '#18202e',
  textMuted: '#55637d',
  /** 강조(금색) — 상태·버튼 */
  gold: '#a8781a',
  goldDim: '#7d5a13',
  /** 정상·수익 */
  green: '#12874a',
  /** 위험·손실 */
  red: '#cf3a34',
  /** 정보 */
  blue: '#2563c7',
  /** 보조 강조 */
  purple: '#6d4bc7',
} as const;

/** 본문(픽셀 한글) */
export const PIXEL_SANS = "'Pretendard Variable', Pretendard, 'Apple SD Gothic Neo', 'Malgun Gothic', system-ui, sans-serif";
/** 숫자·표·로그 */
export const PIXEL_MONO = "'IBM Plex Mono', 'Pretendard Variable', Pretendard, 'Apple SD Gothic Neo', 'Malgun Gothic', ui-monospace, monospace";

/** 픽셀 화면의 그림자 — 둥근 모서리 대신 딱 떨어지는 2px 그림자. */
export const PIXEL_SHADOW = `0 2px 0 0 ${PIXEL.line}`;

/** 사무실 부서 정의 — 한 층짜리 평면도에 배치한다. 부서 = 앱의 기능. */
export type RoomId =
  | 'market' | 'kr' | 'us' | 'spot' | 'futures'
  | 'research' | 'strategy' | 'ml'
  | 'disclosure' | 'chartA' | 'news'
  | 'risk' | 'events' | 'quality';

export const DEPARTMENTS: ReadonlyArray<{
  id: RoomId;
  label: string;
  who: string;
  role: string;
  /** 이 부서를 눌렀을 때 갈 곳 */
  href: string;
  accent: string;
  /** 에이전트 이름 — 현황판에 그대로 적는다 */
  agent: string;
  /** 에이전트가 실제로 하는 일 한 줄 */
  agentLine: string;
  /** 이 에이전트가 쓰는 분석 기법(스킬) — 현황판에 그대로 적는다 */
  skills: readonly string[];
}> = Object.freeze([
  { id: 'market', label: '시황실', who: '시황 담당', role: '시황 + 거시 요약', href: '/market-overview', accent: PIXEL.blue,
    agent: '시황·거시 에이전트', agentLine: '지수 등락으로 오늘 장의 기조를 한 줄로 요약합니다.',
    skills: ['지수 등락 집계', '기조 판정', '공급자 상태'] },
  { id: 'kr', label: '국내주식실', who: '국내 담당', role: '오늘의 테마·이슈', href: '/scanner?market=KR', accent: PIXEL.red,
    agent: '국내주식 에이전트', agentLine: '오늘의 테마·이슈를 요약하고 추천종목 3개를 고릅니다.',
    skills: ['테마 요약', '거래대금 순위', '추천 3종목'] },
  { id: 'us', label: '해외주식실', who: '해외 담당', role: '오늘의 테마·이슈', href: '/scanner?market=US', accent: '#5b8fd6',
    agent: '해외주식 에이전트', agentLine: '미국장 테마·이슈를 요약하고 추천종목 3개를 고릅니다.',
    skills: ['테마 요약', '거래대금 순위', '추천 3종목'] },
  { id: 'spot', label: '코인현물실', who: '현물 담당', role: '오늘의 이슈·추천', href: '/scanner?market=CRYPTO_SPOT', accent: PIXEL.green,
    agent: '코인현물 에이전트', agentLine: '오늘 급등 이슈를 요약하고 거래대금 상위 3종목을 제시합니다.',
    skills: ['24h 범위 위치', '거래대금 순위', '추천 3종목'] },
  { id: 'futures', label: '코인선물실', who: '선물 담당', role: '오늘의 이슈·추천', href: '/scanner?market=CRYPTO_FUTURES', accent: PIXEL.purple,
    agent: '코인선물 에이전트', agentLine: '펀딩·거래대금으로 오늘의 이슈를 요약하고 3종목을 제시합니다.',
    skills: ['펀딩레이트 극값', '거래대금 순위', '추천 3종목'] },
  { id: 'research', label: 'AI 연구실', who: 'AI 연구 담당', role: '연구 결과 요약', href: '/ai-research-team', accent: PIXEL.gold,
    agent: 'AI 연구 에이전트', agentLine: '연구 파이프라인의 결과(사이클·차단·실패)를 요약합니다.',
    skills: ['사이클 상태', '차단 데이터 집계', '결과 요약'] },
  { id: 'strategy', label: '전략실', who: '전략 담당', role: '전략 검증 기록', href: '/ai-research-team', accent: '#7a5cc7',
    agent: '전략 에이전트', agentLine: '전략 연구 실행 기록을 읽어 최근 검증 결과를 보여줍니다.',
    skills: ['연구 실행 기록', '모델·제공자 표기', '상태 판정'] },
  { id: 'ml', label: '머신러닝실', who: 'ML 담당', role: '모델 학습 상태', href: '/ai-research-team', accent: '#2f8f9d',
    agent: '머신러닝 에이전트', agentLine: '모델 학습·검증 작업의 상태를 점검합니다(파이프라인 미연결 시 그대로 표기).',
    skills: ['작업 상태 점검', '실패·차단 집계', '미연결 여부 표기'] },
  { id: 'disclosure', label: '공시실', who: '공시 담당', role: '최신 공시 수집', href: '/market-overview', accent: '#8a6a2f',
    agent: '공시 에이전트', agentLine: '국내 대표 종목의 최신 공시를 주기적으로 모아 제목을 보여줍니다.',
    skills: ['DART/SEC 수집', '최신순 정렬', '원문 링크'] },
  { id: 'chartA', label: '차트분석실', who: '차트 담당', role: '봉·지표 분석', href: '/ai-chart', accent: '#3f6fa8',
    agent: '차트분석 에이전트', agentLine: '확정봉으로 추세·RSI·ATR을 계산해 등급을 매깁니다.',
    skills: ['MA 기울기', 'RSI(14)', 'ATR(14)·거래량 배수'] },
  { id: 'news', label: '뉴스실', who: '뉴스 담당', role: '최신 뉴스 수집', href: '/market-overview', accent: '#a8532f',
    agent: '뉴스 에이전트', agentLine: '대표 종목 관련 최신 뉴스를 모아 제목과 원문 링크를 보여줍니다.',
    skills: ['구글뉴스 수집', '최신순 정렬', '원문 링크'] },
  { id: 'risk', label: '리스크실', who: '리스크 담당', role: '안전게이트 판정', href: '/trading', accent: PIXEL.red,
    agent: '리스크·자금관리 에이전트', agentLine: '자동매매 안전게이트와 차단 사유를 확인합니다.',
    skills: ['안전게이트 판정', '차단 사유', '지연 감지'] },
  { id: 'events', label: '이벤트실', who: '이벤트 담당', role: '공시·급변 알림', href: '/market-overview', accent: '#c07a3a',
    agent: '이벤트 감시 에이전트', agentLine: '공시·급변 알림에서 중요한 사유만 골라 보여줍니다.',
    skills: ['중요도 분류', '급변 감지', '중복 억제'] },
  { id: 'quality', label: '품질실', who: '품질 담당', role: '데이터 응답 점검', href: '/market-overview', accent: PIXEL.green,
    agent: '데이터 품질 에이전트', agentLine: '지표별 응답 성공·실패와 지연을 점검합니다.',
    skills: ['성공/실패 집계', '지연 감지', '마지막 정상값'] },
] as const);

/** 상태 한 줄 — 콘솔·말풍선에 쓰는 공통 모양. */
export type FloorLine = {
  room: RoomId;
  text: string;
  tone: 'ok' | 'warn' | 'error' | 'idle';
};

export function toneColour(tone: FloorLine['tone']): string {
  if (tone === 'ok') return PIXEL.green;
  if (tone === 'warn') return PIXEL.gold;
  if (tone === 'error') return PIXEL.red;
  return PIXEL.textMuted;
}

/** 픽셀 화면에서는 소수점 둘째 자리까지의 시각 표기가 필요 없다. 시:분만. */
export function clockText(iso: string | null | undefined): string {
  if (!iso) return '--:--';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--:--';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** 금액은 원 단위, 모르는 값은 0 이 아니라 '—'. */
export function wonText(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${Math.round(value).toLocaleString('ko-KR')}원`;
}
