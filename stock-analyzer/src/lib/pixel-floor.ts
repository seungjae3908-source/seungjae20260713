/**
 * PIXEL FLOOR — 우리 앱 전체 화면의 픽셀 디자인 토큰.
 *
 * 색·간격·글꼴의 단일 출처다. 컴포넌트는 raw hex 를 쓰지 않고 여기 값만 쓴다.
 * (참고한 사이트의 CSS/그림을 복사한 것이 아니라, 픽셀 화면이라는 형식만 우리 값으로 다시 만든 것이다.)
 */
export const PIXEL = {
  /** 화면 바탕 */
  bg: '#0d0d14',
  /** 상단 바·구획 바탕 */
  shell: '#12121c',
  /** 패널 바탕 */
  panel: '#171724',
  /** 패널 안 강조 블록 */
  panelAlt: '#1b1b2a',
  /** 테두리 */
  line: '#2c2c3d',
  /** 옅은 테두리 */
  lineSoft: '#232333',
  text: '#e9e9f4',
  textMuted: '#9a9aae',
  /** 강조(금색) — 상태·버튼 */
  gold: '#d5a72b',
  goldDim: '#8a6d1d',
  /** 정상·수익 */
  green: '#30c25c',
  /** 위험·손실 */
  red: '#f4554f',
  /** 정보 */
  blue: '#4d9dff',
  /** 보조 강조 */
  purple: '#b48cff',
} as const;

/** 본문(픽셀 한글) */
export const PIXEL_SANS = "'Galmuri11', 'IBM Plex Sans KR', sans-serif";
/** 숫자·표·로그 */
export const PIXEL_MONO = "'GalmuriMono11', 'IBM Plex Mono', monospace";

/** 픽셀 화면의 그림자 — 둥근 모서리 대신 딱 떨어지는 2px 그림자. */
export const PIXEL_SHADOW = `0 2px 0 0 ${PIXEL.line}`;

/** 사무실 부서 정의 — 한 층짜리 평면도에 배치한다. 부서 = 앱의 기능. */
export type RoomId = 'research' | 'chart' | 'auto' | 'risk' | 'order' | 'record';

export const DEPARTMENTS: ReadonlyArray<{
  id: RoomId;
  label: string;
  who: string;
  role: string;
  /** 이 부서를 눌렀을 때 갈 곳 */
  href: string;
  accent: string;
}> = Object.freeze([
  { id: 'research', label: '리서치부', who: '리서처', role: 'AI 연구소', href: '/ai-research-team', accent: PIXEL.blue },
  { id: 'chart', label: '차트분석부', who: '차티스트', role: 'AI 차트분석', href: '/ai-chart', accent: PIXEL.purple },
  { id: 'auto', label: '자동매매실', who: '가드', role: '자동매매', href: '/auto-trading', accent: PIXEL.green },
  { id: 'risk', label: '리스크부', who: '리스크', role: '한도·자동정지', href: '/more', accent: PIXEL.red },
  { id: 'order', label: '주문·체결', who: '오더', role: '계좌·주문', href: '/account', accent: PIXEL.gold },
  { id: 'record', label: '기록·보고', who: '기록', role: '일지·리포트', href: '/journal', accent: PIXEL.textMuted },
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
