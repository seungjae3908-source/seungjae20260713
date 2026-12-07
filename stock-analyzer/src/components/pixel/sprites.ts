/**
 * PIXEL FLOOR 직원 스프라이트 — 8×12 손그림 패턴.
 * 직접 그린 도형이다. 외부 이미지·에셋을 쓰지 않는다.
 */
import { PIXEL } from '@/lib/pixel-floor';

const SKIN = '#e8b98d';
const HAIR_DARK = '#2a2230';
const HAIR_BROWN = '#6b4423';
const HAIR_AUBURN = '#8a3a24';
const HAIR_HONEY = '#c89a45';
const HAIR_PURPLE = '#6b4a8a';
const HAIR_GREY = '#b9b9c8';

/** 공통 몸체(여성형) — 어깨까지 내려오는 긴 머리 + 스커트. 위 8칸은 얼굴·머리. */
const BODY = [
  '..hhhh..',
  '.hhhhhh.',
  'hhhhhhhh',
  'hssssssh',
  'hsgssgsh',
  'hssssssh',
  'hbbbbbhh',
  'sbbbbbbs',
  '.bbbbbb.',
  '.bbbbbb.',
  '.pppppp.',
  '..p..p..',
] as const;

export const SPRITES = {
  research: {
    rows: BODY,
    palette: { h: HAIR_DARK, s: SKIN, g: '#0d0d14', b: PIXEL.blue, p: '#2c2c3d' },
  },
  chart: {
    rows: BODY,
    palette: { h: HAIR_BROWN, s: SKIN, g: '#0d0d14', b: PIXEL.purple, p: '#2c2c3d' },
  },
  auto: {
    rows: BODY,
    palette: { h: HAIR_GREY, s: SKIN, g: '#0d0d14', b: PIXEL.green, p: '#2c2c3d' },
  },
  risk: {
    rows: BODY,
    palette: { h: HAIR_AUBURN, s: SKIN, g: '#0d0d14', b: PIXEL.red, p: '#2c2c3d' },
  },
  order: {
    rows: BODY,
    palette: { h: HAIR_HONEY, s: SKIN, g: '#0d0d14', b: PIXEL.gold, p: '#2c2c3d' },
  },
  record: {
    rows: BODY,
    palette: { h: HAIR_PURPLE, s: SKIN, g: '#0d0d14', b: '#6f7c8c', p: '#2c2c3d' },
  },
} as const;
