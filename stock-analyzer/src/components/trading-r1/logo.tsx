/**
 * Trading-R1 로고 — 원본 `tui/src/components/logo.tsx` + `logo.txt` 이식.
 * 원본: Copyright 2026 Tauric Research, Apache-2.0.
 *
 * 8×8 점 행렬(채워진 점은 브랜드 초록, 나머지는 흐린 점)과 ASCII 워드마크.
 * 좁은 화면에서는 워드마크를 빼고 점 행렬만 남긴다(터미널이 좁을 때와 같은 판단).
 */
import { MONO, theme } from '@/lib/trading-r1-theme';

/** `#` 채워진 점, `.` 빈 점. */
export const MARK = [
  '#......#',
  '#......#',
  '########',
  '.##..##.',
  '..#..#..',
  '..#..#..',
  '..####..',
  '...##...',
] as const;

/** `logo.txt` 원문 그대로(행 단위). */
export const WORDMARK = [
  '  _____              _ _                   ____  _',
  ' |_   _| __ __ _  __| (_)_ __   __ _      |  _ \\/ |',
  '   | || \'__/ _` |/ _` | | \'_ \\ / _` |_____| |_) | |',
  '   | || | | (_| | (_| | | | | | (_| |_____|  _ <| |',
  '   |_||_|  \\__,_|\\__,_|_|_| |_|\\__, |     |_| \\_\\_|',
  '                               |___/',
] as const;

export function Mark() {
  return (
    <div aria-hidden="true" style={{ fontFamily: MONO, flexShrink: 0, lineHeight: 1.15 }}>
      {MARK.map((row) => (
        <div key={row} style={{ whiteSpace: 'pre' }}>
          {[...row].map((dot, index) => (
            <span key={index} style={{ color: dot === '#' ? theme.primary : theme.textMuted }}>
              {dot === '#' ? '●' : '○'}
              {' '}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

export function Logo({ columns }: { columns: number }) {
  // 원본은 로고를 항상 그린다. 웹에서는 워드마크(폭 53칸)가 안 들어가면 점 행렬만 남긴다.
  const showWordmark = columns >= 56;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 18, flexShrink: 0 }}>
      <Mark />
      {showWordmark ? (
        <div style={{ fontFamily: MONO, flexShrink: 0, lineHeight: 1.15 }} aria-label="Trading-R1">
          {WORDMARK.map((line) => (
            <div key={line} style={{ color: theme.primary, whiteSpace: 'pre', fontSize: 'clamp(7px, 1vw, 11px)' }}>
              {line}
            </div>
          ))}
        </div>
      ) : (
        <span style={{ color: theme.primary, fontFamily: MONO, fontWeight: 700, fontSize: 15 }}>Trading-R1</span>
      )}
    </div>
  );
}
