/**
 * PIXEL FLOOR 공통 부품 — 패널·버튼·탭·스프라이트.
 *
 * 둥근 모서리 없음, 1px 테두리, 아래로 2px 그림자. 색은 전부 `lib/pixel-floor.ts` 토큰에서 온다.
 */
import type { CSSProperties, ReactNode } from 'react';
import { PIXEL, PIXEL_MONO, PIXEL_SANS } from '@/lib/pixel-floor';

export function PixelPanel({
  title,
  right,
  children,
  style,
  bodyStyle,
}: {
  title?: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  style?: CSSProperties;
  bodyStyle?: CSSProperties;
}) {
  return (
    <section
      style={{
        border: `1px solid ${PIXEL.line}`,
        background: PIXEL.panel,
        boxShadow: `0 2px 0 0 ${PIXEL.lineSoft}`,
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        ...style,
      }}
    >
      {title ? (
        <header
          style={{
            position: 'relative',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '3px 6px',
            borderBottom: `1px solid ${PIXEL.line}`,
            background: PIXEL.panel,
            fontFamily: PIXEL_MONO,
            fontSize: 12,
            letterSpacing: '0.06em',
            color: PIXEL.gold,
            minWidth: 0,
          }}
        >
          <span aria-hidden="true" style={{ color: PIXEL.goldDim, flexShrink: 0 }}>◆</span>
          {/* 제목은 헤더 정중앙(절대 배치), 우측 날짜/칩은 오른쪽 끝 고정 — 서로 겹치지 않는다. */}
          <span style={{ position: 'absolute', left: '50%', transform: 'translateX(-50%)', maxWidth: '58%', textAlign: 'center', textTransform: 'uppercase', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</span>
          {right ? (
            <span style={{ marginLeft: 'auto', flexShrink: 0, display: 'flex', flexWrap: 'nowrap', justifyContent: 'flex-end', gap: 6, color: PIXEL.textMuted, whiteSpace: 'nowrap', minWidth: 0 }}>{right}</span>
          ) : null}
        </header>
      ) : null}
      <div style={{ padding: 2, minWidth: 0, ...bodyStyle }}>{children}</div>
    </section>
  );
}

type Tone = 'gold' | 'green' | 'red' | 'ghost' | 'blue';

const TONE_COLOUR: Record<Tone, { bg: string; fg: string; line: string }> = {
  gold: { bg: PIXEL.gold, fg: '#191305', line: PIXEL.gold },
  green: { bg: PIXEL.green, fg: '#04160a', line: PIXEL.green },
  red: { bg: PIXEL.red, fg: '#1a0505', line: PIXEL.red },
  blue: { bg: PIXEL.blue, fg: '#050f1a', line: PIXEL.blue },
  ghost: { bg: 'transparent', fg: PIXEL.text, line: PIXEL.line },
};

export function PixelButton({
  children,
  onClick,
  tone = 'ghost',
  type = 'button',
  disabled = false,
  full = false,
  title,
  'data-testid': dataTestId,
}: {
  children: ReactNode;
  onClick?: () => void;
  tone?: Tone;
  type?: 'button' | 'submit';
  disabled?: boolean;
  full?: boolean;
  title?: string;
  'data-testid'?: string;
}) {
  const colour = TONE_COLOUR[tone];
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      title={title}
      data-testid={dataTestId}
      style={{
        fontFamily: PIXEL_SANS,
        fontSize: 12,
        lineHeight: 1.2,
        padding: '5px 10px',
        width: full ? '100%' : undefined,
        border: `1px solid ${colour.line}`,
        background: colour.bg,
        color: colour.fg,
        boxShadow: disabled ? 'none' : '0 3px 0 0 rgba(0,0,0,0.55)',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.45 : 1,
        transform: 'translateY(0)',
        transition: 'transform 60ms steps(1), box-shadow 60ms steps(1)',
      }}
      onPointerDown={(event) => {
        if (disabled) return;
        event.currentTarget.style.transform = 'translateY(2px)';
        event.currentTarget.style.boxShadow = '0 1px 0 0 rgba(0,0,0,0.55)';
      }}
      onPointerUp={(event) => {
        event.currentTarget.style.transform = 'translateY(0)';
        event.currentTarget.style.boxShadow = '0 3px 0 0 rgba(0,0,0,0.55)';
      }}
      onPointerLeave={(event) => {
        event.currentTarget.style.transform = 'translateY(0)';
        event.currentTarget.style.boxShadow = disabled ? 'none' : '0 3px 0 0 rgba(0,0,0,0.55)';
      }}
    >
      {children}
    </button>
  );
}

export function PixelChip({ children, tone = 'idle' }: { children: ReactNode; tone?: 'ok' | 'warn' | 'error' | 'idle' }) {
  const colour = tone === 'ok' ? PIXEL.green : tone === 'warn' ? PIXEL.gold : tone === 'error' ? PIXEL.red : PIXEL.textMuted;
  return (
    <span
      style={{
        fontFamily: PIXEL_MONO,
        fontSize: 10,
        lineHeight: 1.6,
        padding: '0 6px',
        border: `1px solid ${colour}`,
        color: colour,
        whiteSpace: 'nowrap',
      }}
    >
      {children}
    </span>
  );
}

export function PixelTabs<T extends string>({
  tabs,
  value,
  onChange,
}: {
  tabs: ReadonlyArray<{ id: T; label: string; badge?: string | null }>;
  value: T;
  onChange: (next: T) => void;
  size?: 'md' | 'lg';
}) {
  return (
    <div role="tablist" style={{ display: 'flex', gap: 0, width: '100%' }}>
      {tabs.map((tab) => {
        const selected = tab.id === value;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onChange(tab.id)}
            style={{
              flex: 1,
              minWidth: 0,
              // 모든 탭(상단 메뉴·4시장 선택)의 칸 크기와 글씨 크기를 같게 통일한다.
              padding: '6px 6px',
              minHeight: 32,
              fontFamily: PIXEL_SANS,
              fontSize: 13,
              fontWeight: selected ? 800 : 500,
              // 모든 탭 칸의 배경·테두리 색을 같게 통일한다(선택은 글자색 금색으로만 표시).
              border: `1px solid ${PIXEL.line}`,
              background: PIXEL.panel,
              color: selected ? PIXEL.gold : PIXEL.textMuted,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
            }}
          >
            {tab.label}
            {tab.badge ? <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>{tab.badge}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/** 8×12 픽셀 스프라이트. '.' 은 투명, 나머지 글자는 팔레트 색. */
export function PixelSprite({
  rows,
  palette,
  scale = 4,
  label,
}: {
  rows: readonly string[];
  palette: Record<string, string>;
  scale?: number;
  label?: string;
}) {
  return (
    <div
      role={label ? 'img' : 'presentation'}
      aria-label={label}
      style={{ display: 'grid', gridTemplateColumns: `repeat(${rows[0]?.length ?? 8}, ${scale}px)`, gap: 0 }}
    >
      {rows.flatMap((row, y) => [...row].map((cell, x) => (
        <span
          key={`${y}-${x}`}
          style={{ width: scale, height: scale, background: cell === '.' ? 'transparent' : palette[cell] ?? PIXEL.text }}
        />
      )))}
    </div>
  );
}
