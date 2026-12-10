/**
 * 원본 TUI 의 테두리 패널(`border title=...`) — 터미널의 "테두리 위 제목"을 웹으로.
 * 원본: Copyright 2026 Tauric Research, Apache-2.0.
 */
import type { CSSProperties, ReactNode } from 'react';
import { layout, theme } from '@/lib/trading-r1-theme';

export function Panel({
  title,
  titleColour = theme.accent,
  panel = false,
  style,
  children,
}: {
  title: string;
  titleColour?: string;
  /** 패널 면을 칠할지(원본 backgroundPanel). */
  panel?: boolean;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        border: `1px solid ${theme.border}`,
        borderRadius: layout.radius,
        background: panel ? theme.backgroundPanel : 'transparent',
        paddingTop: layout.pad.docked.y,
        paddingBottom: 2,
        paddingLeft: layout.pad.docked.x,
        paddingRight: layout.pad.docked.x,
        ...style,
      }}
    >
      <span
        style={{
          position: 'absolute',
          top: 0,
          left: 10,
          transform: 'translateY(-50%)',
          background: panel ? theme.backgroundPanel : theme.background,
          padding: '0 6px',
          fontFamily: "'IBM Plex Mono', ui-monospace, monospace",
          fontSize: 11,
          lineHeight: 1.2,
          color: titleColour,
          whiteSpace: 'nowrap',
          maxWidth: 'calc(100% - 20px)',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {title}
      </span>
      {children}
    </section>
  );
}
