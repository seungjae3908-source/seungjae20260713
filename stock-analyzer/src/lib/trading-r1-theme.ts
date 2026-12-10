/**
 * Trading-R1 디자인 토큰 — 원본 `Trading-R1/tui/src/theme/{index,layout}.ts` 를 그대로 옮김.
 * 원본: Copyright 2026 Tauric Research, Apache-2.0.
 *
 * 규칙(원본 주석 그대로):
 *  - 캔버스는 터미널 네이티브(전체 배경 채우기 없음). 색은 강조·의미 토큰·리포트 팔레트에서 온다.
 *  - 패널(메뉴·입력)만 면을 칠한다.
 *  - 컴포넌트는 토큰만 쓴다(raw hex 금지).
 */
export const theme = {
  /** 브랜드 청록-초록: 강조, 활성 테두리, 제목 */
  primary: '#14C290',
  /** 밝은 청록: 보조 강조 */
  accent: '#3DD9A6',
  text: '#F2F6F4',
  textMuted: '#A3B0AA',
  /** 어두운 바탕(선택 반전 글자색 등). 캔버스는 터미널 고유색 */
  background: '#0D1311',
  backgroundPanel: '#121A17',
  /** 안쪽 요소(입력, 선택된 행) */
  backgroundElement: '#18221E',
  border: '#34443B',
  borderActive: '#14C290',
  /** 추론 옆 막대: 브랜드 초록을 죽인 색 */
  reasoningBar: '#1F5F50',
  success: '#14C290',
  error: '#E5675B',
  warning: '#E0A33E',
  info: '#5AA7E0',
} as const;

/** 리포트 마크다운은 앱의 청록 크롬과 분리된, 채도를 낮춘 여러 색을 쓴다. */
export const md = {
  h1: '#88C0D0',
  h2: '#8FBCBB',
  h3: '#A3BE8C',
  bold: '#ECEFF4',
  italic: '#D8DEE9',
  code: '#EBCB8B',
  link: '#81A1C1',
  list: '#81A1C1',
  citation: '#6FB39A',
} as const;

/** 원본 layout.ts 의 기하 토큰. 터미널 칸 단위 → px 근사(1칸 ≈ 8px, 1행 ≈ 1.55em). */
export const layout = {
  /** 테두리 모양: 원본 `rounded` */
  radius: 6,
  /** 모달 폭 3단(칸). 56=짧은 목록, 64=키/라벨 표, 72=가장 빽빽한 목록·상세 카드 */
  width: { sm: 56, md: 64, lg: 72 },
  /** 안쪽 여백: 도킹된 패널은 가로 1칸·세로 1행, 입력 내부는 1칸 */
  pad: {
    docked: { x: 8, y: 7 },
    field: 8,
    modal: { x: 14, y: 10 },
  },
} as const;

/** 모드별 색 — 원본 `input-header.tsx` MODE_COLOR. */
export const modeColour = {
  auto: theme.primary,
  research: theme.info,
  analytical: theme.warning,
} as const;

export type Mode = keyof typeof modeColour;

export const MODES: readonly Mode[] = ['auto', 'research', 'analytical'];

/** 모드 이름과 설명 — 원본 README 의 표. */
export const MODE_COPY: Record<Mode, { label: string; detail: string }> = {
  auto: { label: 'auto', detail: '전체 도구. 에이전트가 고른다' },
  research: { label: 'research', detail: '웹 우선. 깊은 리서치' },
  analytical: { label: 'analytical', detail: '숫자 우선. 데이터·밸류에이션 도구' },
};

/** 원본 tui/package.json 의 버전(푸터 `v{version}`). */
export const TUI_VERSION = '0.1.3';

/** 크롬용 모노스페이스(원본은 터미널 고정폭). */
export const MONO = "'Pretendard Variable', 'Noto Sans KR', 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace";
/** 답변 본문용 — 한글 가독성을 위한 유일한 의도적 예외(모노는 크롬에만). */
export const SANS = "'Pretendard Variable', 'Pretendard', 'Noto Sans KR', system-ui, -apple-system, 'Malgun Gothic', sans-serif";
