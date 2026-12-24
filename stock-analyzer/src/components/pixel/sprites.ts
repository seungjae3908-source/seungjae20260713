/**
 * PIXEL FLOOR 직원 스프라이트 — 12×16 손그림 패턴.
 * 직접 그린 도형이다. 외부 이미지·에셋을 쓰지 않는다.
 *
 * 캐릭터는 모두 여성형이고, 머리 모양·옷 색·액세서리로 부서를 구분한다.
 * g=눈, m=입/입술, a=액세서리(안경·헤드셋·리본), 나머지는 부서 색.
 */
import { PIXEL } from '@/lib/pixel-floor';

const SKIN = '#f0c3a0';
const SKIN_SHADE = '#d9a984';
const EYE = '#241b2b';

const HAIR_BLACK = '#231d2b';
const HAIR_BROWN = '#5a3a24';
const HAIR_AUBURN = '#8a3a24';
const HAIR_BLONDE = '#d9b45f';
const HAIR_MINT = '#3f8f7d';
const HAIR_PURPLE = '#6b4a8a';
const HAIR_PINK = '#c4577e';
const HAIR_SILVER = '#b9b3cc';
const HAIR_CARAMEL = '#a86a33';
const HAIR_LAVENDER = '#8f7ac2';
const HAIR_TEAL = '#2f7f8f';

/** 공통 뼈대: 머리(h) · 얼굴(s) · 눈(g) · 입(m) · 상의(b) · 스커트(p) */
const BASE_HEAD = [
  '...hhhhhh...',
  '..hhhhhhhh..',
  '.hhhhhhhhhh.',
  '.hhsssssshh.',
  '.hssssssssh.',
  '.hsgsssgssh.',
  '.hssssssssh.',
  '.hsssmmsssh.',
  '..hssssssh..',
  '..hhhhhhhh..',
];

const BASE_BODY = [
  '..sbbbbbbs..',
  '.sbbbbbbbbs.',
  '.sbbbbbbbbs.',
  '.sbbbbbbbbs.',
  '..pppppppp..',
  '..pppppppp..',
];

function rows(overrides: Partial<Record<number, string>> = {}) {
  const all = [...BASE_HEAD, ...BASE_BODY];
  return all.map((line, index) => overrides[index] ?? line);
}

export type SpriteKey =
  | 'market' | 'kr' | 'us' | 'spot' | 'futures' | 'signal' | 'research'
  | 'strategy' | 'ml' | 'disclosure' | 'chartA' | 'news'
  | 'risk' | 'macro' | 'flow' | 'events' | 'quality'
  | 'observer' | 'aiDesk';

export const SPRITES: Record<SpriteKey, {
  rows: readonly string[];
  palette: Record<string, string>;
  /** 부서 성격 한 줄 — 보드 카드에 쓴다. */
  vibe: string;
}> = {
  // 시황 담당 — 긴 웨이브 흑발 + 안경 + 재킷
  market: {
    rows: rows({
      0: '..h.hhhh.h..',
      1: '.hhhhhhhhhh.',
      2: 'hhhhhhhhhhhh',
      3: 'hhhsssssshhh',
      4: 'hhasssssashh',
      5: 'hhagsssgaghh',
      7: 'hhhssmmsshhh',
      8: 'hhhsssssshhh',
      11: '.sbbbbbbbbs.',
    }),
    palette: { h: HAIR_BLACK, s: SKIN, g: EYE, m: '#b25a6a', a: '#8fb7e0', b: '#2f4a6d', p: '#1f2b3d' },
    vibe: '차분한 브리핑 톤',
  },
  // 국내주식 담당 — 단발 + 머리띠 + 빨간 넥타이
  kr: {
    rows: rows({
      0: '.aahhhhhhaa.',
      1: '.hhhhhhhhhh.',
      2: '.hhhhhhhhhh.',
      3: '.hhsssssshh.',
      6: '.hssssssssh.',
      9: '..hhhhhhhh..',
      11: '.sbbbbbbbbs.',
      13: '.sbbbmmbbbs.',
    }),
    palette: { h: HAIR_AUBURN, s: SKIN, g: EYE, m: '#c9455a', a: '#d4574f', b: '#3a2f3f', p: '#2a2230' },
    vibe: '수급·공시 체크',
  },
  // 해외주식 담당 — 금발 포니테일 + 파란 재킷
  us: {
    rows: rows({
      0: '..hhhhhh.h..',
      1: '.hhhhhhh.hh.',
      2: 'hhhhhhhhhhh.',
      3: 'hhssssssshh.',
      4: 'hsssssssssh.',
      6: 'hsssssssssh.',
      8: 'hhssssssshh.',
      9: '..hhhhhhh.h.',
      12: '.sbbbbbbbbs.',
    }),
    palette: { h: HAIR_BLONDE, s: SKIN, g: EYE, m: '#c9455a', b: '#3b5f96', p: '#26354f' },
    vibe: '뉴욕장 시차 근무',
  },
  // 코인현물 담당 — 민트 숏컷 + 후드
  spot: {
    rows: rows({
      0: '..hhhhhhhh..',
      1: '.hhhhhhhhhh.',
      2: 'hhhhhhhhhhhh',
      3: 'hhssssssshh.',
      8: '..hsssssh...',
      9: '..hbbbbbh...',
      10: '..sbbbbbbs..',
      12: '..sbbbbbbb..',
    }),
    palette: { h: HAIR_MINT, s: SKIN, g: EYE, m: '#c9455a', b: '#2f6f63', p: '#20403c' },
    vibe: '24시간 현물 감시',
  },
  // 코인선물 담당 — 보라 트윈테일 + 가죽 재킷
  futures: {
    rows: rows({
      0: '.hh.hhhh.hh.',
      1: 'hhhhhhhhhhhh',
      2: 'hhhhhhhhhhhh',
      3: 'hhssssssshh.',
      4: 'hsssssssssh.',
      9: '..hhhhhhhh..',
      11: '.sbbbbbbbbs.',
      13: '.sbbbbbbbbs.',
    }),
    palette: { h: HAIR_PURPLE, s: SKIN, g: EYE, m: '#c9455a', b: '#4a3a63', p: '#2b2340' },
    vibe: '배율·청산가 경계',
  },
  // 신호검색 담당 — 분홍 긴머리 + 헤드셋
  signal: {
    rows: rows({
      0: '..hhhhhhhh..',
      1: '.hhhhhhhhhh.',
      2: 'hhhhhhhhhhhh',
      4: 'assssssssssa',
      5: 'hhgssssgsshh',
      6: 'ahssssssshha',
      7: '.hsssmmsssh.',
      8: '.hhsssssshh.',
      9: '.hhhhhhhhhh.',
    }),
    palette: { h: HAIR_PINK, s: SKIN, g: EYE, m: '#c9455a', a: '#7fd6c6', b: '#7a3550', p: '#4a2333' },
    vibe: '스캔·필터 사냥꾼',
  },
  // 연구실 담당 — 은회색 번헤어 + 연구복 + 안경
  research: {
    rows: rows({
      0: '...hhhhh....',
      1: '..hhhhhhh...',
      2: '.hhhhhhhhhh.',
      3: '.h.ssssss.h.',
      4: '.hssssssssh.',
      5: '.hagsssgagh.',
      6: '.hssssssssh.',
      7: '.hsssmmsssh.',
      9: '..hhhhhhhh..',
      10: '..wwwwwwww..',
      12: '..wwwwwwww..',
    }),
    palette: { h: HAIR_SILVER, s: SKIN, g: EYE, m: '#b25a6a', a: '#9ad0e6', b: '#e6e6f2', p: '#8f8fa8', w: '#e6e6f2' },
    vibe: '논문·검증 담당',
  },
  // 전략 담당 — 보라 장발 + 재킷
  strategy: {
    rows: rows({
      0: '..hhhhhhhh..',
      1: '.hhhhhhhhhh.',
      2: 'hhhhhhhhhhhh',
      3: 'hhhsssssshhh',
      4: '.hssssssssh.',
      5: '.hsgsssgssh.',
      7: '.hsssmmsssh.',
      8: 'hhhsssssshhh',
      9: '.hhhhhhhhhh.',
    }),
    palette: { h: HAIR_PURPLE, s: SKIN, g: EYE, m: '#b25a6a', b: '#5b3f86', p: '#3d2a5c' },
    vibe: '전략 검증 기록',
  },
  // 머신러닝 담당 — 청록 포니테일 + 흰 가운
  ml: {
    rows: rows({
      0: '..hhhhhhhh.h',
      1: '.hhhhhhhhhhh',
      2: '.hhhhhhhhhh.',
      3: '.hssssssssh.',
      5: '.hsgsssgssh.',
      7: '.hsssmmsssh.',
      9: '..hhhhhhhh..',
      10: '..wwwwwwww..',
      12: '..wwwwwwww..',
    }),
    palette: { h: '#2f8f9d', s: SKIN, g: EYE, m: '#b25a6a', b: '#dfeef2', p: '#8fa9b2', w: '#dfeef2' },
    vibe: '모델 학습 점검',
  },
  // 공시 담당 — 갈색 똥머리 + 베이지 재킷
  disclosure: {
    rows: rows({
      0: '..hhhhhhhh..',
      1: '.hhhhhhhhhh.',
      2: 'hhhhhhhhhhhh',
      3: 'hhhsssssshhh',
      5: '.hsgsssgssh.',
      7: '.hsssmmsssh.',
      9: '..hhhhhhhh..',
    }),
    palette: { h: HAIR_CARAMEL, s: SKIN, g: EYE, m: '#b25a6a', b: '#8a6a2f', p: '#5f4a20' },
    vibe: '공시 원문 추적',
  },
  // 차트 담당 — 남색 포니테일 + 흰 셔츠
  chartA: {
    rows: rows({
      0: '..hhhhhhhh.h',
      1: '.hhhhhhhhhhh',
      2: '.hhhhhhhhhh.',
      3: '.hssssssssh.',
      4: '.hssssssssh.',
      5: '.hsgsssgssh.',
      7: '.hsssmmsssh.',
    }),
    palette: { h: '#2f4a6f', s: SKIN, g: EYE, m: '#c9455a', b: '#e8eef7', p: '#3f6fa8' },
    vibe: '봉·지표 분석',
  },
  // 뉴스 담당 — 적갈 단발 + 오렌지 재킷
  news: {
    rows: rows({
      0: '..hhhhhhhh..',
      1: '.hhhhhhhhhh.',
      2: '.hhhhhhhhhh.',
      3: '.hssssssssh.',
      5: '.hsgsssgssh.',
      7: '.hsssmmsssh.',
      8: '..hssssssh..',
      9: '..hhhhhhhh..',
    }),
    palette: { h: HAIR_AUBURN, s: SKIN, g: EYE, m: '#b25a6a', b: '#a8532f', p: '#7a3a20' },
    vibe: '헤드라인 수집',
  },
  // 리스크 담당 — 진한 적갈 묶은머리 + 정장(경고색)
  risk: {
    rows: rows({
      0: '..hhhhhhhh..',
      1: '.hhhhhhhhhh.',
      2: 'hhhsssssshhh',
      3: 'hhhsssssshhh',
      4: '.hssssssssh.',
      5: '.hsgsssgssh.',
      7: '.hsssmmsssh.',
      8: '..hhsssshh..',
      9: '..hhhhhhhh..',
    }),
    palette: { h: HAIR_AUBURN, s: SKIN, g: EYE, m: '#a33', b: '#8a2f2f', p: '#5c2020' },
    vibe: '손실한도·차단 점검',
  },
  // 거시 담당 — 짙은 갈색 단발 + 안경 + 네이비
  macro: {
    rows: rows({
      0: '..hhhhhhhh..',
      1: '.hhhhhhhhhh.',
      2: '.hhhhhhhhhh.',
      3: '.hssssssssh.',
      4: '.hasssssash.',
      5: '.hagsssgagh.',
      7: '.hsssmmsssh.',
      8: '..hssssssh..',
      9: '..hhhhhhhh..',
    }),
    palette: { h: HAIR_BROWN, s: SKIN, g: EYE, m: '#b25a6a', a: '#9ad0e6', b: '#2f4f7a', p: '#22375a' },
    vibe: '지수·금리 읽기',
  },
  // 수급 담당 — 캐러멜 웨이브 + 주황 재킷
  flow: {
    rows: rows({
      0: '.h.hhhhhh.h.',
      1: '.hhhhhhhhhh.',
      2: 'hhhhhhhhhhhh',
      3: 'hhhsssssshhh',
      4: 'hhhsssssshhh',
      5: '.hsgsssgssh.',
      7: '.hsssmmsssh.',
      8: 'hhhsssssshhh',
      10: '.sbbbbbbbbs.',
      12: '.sbbbbbbbbs.',
    }),
    palette: { h: HAIR_CARAMEL, s: SKIN, g: EYE, m: '#c9455a', b: '#c07a3a', p: '#8a5323' },
    vibe: '돈이 몰리는 곳 추적',
  },
  // 이벤트 담당 — 라벤더 보브 + 헤드셋
  events: {
    rows: rows({
      0: '..hhhhhhhh..',
      1: '.hhhhhhhhhh.',
      2: 'hhhhhhhhhhhh',
      3: 'hhhsssssshhh',
      4: 'asssssssssa',
      5: 'ahgssssgsha',
      7: '.hsssmmsssh.',
      8: '.hhsssssshh.',
      9: '.hhhhhhhhhh.',
    }),
    palette: { h: HAIR_LAVENDER, s: SKIN, g: EYE, m: '#b25a6a', a: '#c9b6f0', b: '#5a4a86', p: '#3b3159' },
    vibe: '공시·뉴스 감시',
  },
  // 품질 담당 — 짙은 청록 포니테일 + 연구 가운
  quality: {
    rows: rows({
      0: '..hhhhhhhh.h',
      1: '.hhhhhhhhhhh',
      2: '.hhhhhhhhhhh',
      3: '.hssssssssh.',
      4: '.hssssssssh.',
      5: '.hsgsssgssh.',
      7: '.hsssmmsssh.',
      9: '..hhhhhhhh..',
      10: '..wwwwwwww..',
      12: '..wwwwwwww..',
    }),
    palette: { h: HAIR_TEAL, s: SKIN, g: EYE, m: '#b25a6a', b: '#e4eef2', p: '#8fa2ac', w: '#e4eef2' },
    vibe: '결측·지연 먼저 발견',
  },
  // 관찰 데스크 캐릭터 — 민트 단발 + 메모판(상의 앞줄) + 눈동자 또렷
  observer: {
    rows: rows({
      0: '..hhhhhhhh..',
      1: '.hhhhhhhhhh.',
      2: 'hhhhhhhhhhhh',
      4: 'ahssssssssha',
      5: 'hhgssssgsshh',
      6: '.hssssssssh.',
      7: '.hsssmmsssh.',
      10: '..bbwbbbbw..',
      11: '.sbbwbbbbws.',
      12: '.sbbwbbbbws.',
    }),
    palette: { h: HAIR_MINT, s: SKIN, g: EYE, m: '#c4577e', a: '#ffe9a8', b: '#2f6f66', p: '#1f4a44', w: '#ffe9a8' },
    vibe: '신호 기록·정산 관찰',
  },
  // AI 데스크 캐릭터 — 라벤더 트윈테일 + 안테나(무료 AI·자체 모델 학습)
  aiDesk: {
    rows: rows({
      0: '.a.hhhhhh.a.',
      1: '..hhhhhhhh..',
      2: 'hhhhhhhhhhhh',
      3: '.hhsssssshh.',
      4: 'ahssssssssha',
      5: '.hggsssshgg.',
      6: '.hssssssssh.',
      7: '.hsssmmsssh.',
      10: '..bbbbbbbb..',
      11: '.sbbaaaaabs.',
      12: '.sbbaaaaabs.',
    }),
    palette: { h: HAIR_LAVENDER, s: SKIN, g: EYE, m: '#8f4fa8', a: '#f5d76e', b: '#4b3a7a', p: '#332856' },
    vibe: '무료 AI·자체 모델 학습',
  },
};

/** 상태 점 색 — 카드 상단 표시 */
export const SPRITE_ACCENT: Record<SpriteKey, string> = {
  market: PIXEL.blue,
  kr: PIXEL.red,
  us: '#5b8fd6',
  spot: PIXEL.green,
  futures: PIXEL.purple,
  signal: '#7fd6c6',
  research: PIXEL.gold,
  strategy: '#7a5cc7',
  disclosure: '#8a6a2f',
  chartA: '#3f6fa8',
  news: '#a8532f',
  ml: '#2f8f9d',
  risk: PIXEL.red,
  macro: PIXEL.blue,
  flow: '#c07a3a',
  events: PIXEL.purple,
  quality: PIXEL.green,
  observer: '#2f9e8f',
  aiDesk: '#7a5cc7',
};
