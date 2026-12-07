/**
 * 입력 주변 크롬 — 원본 `tui/src/components/{input-header,composer,footer,spinner}.tsx`
 * + `ui/field.tsx` 이식. 원본: Copyright 2026 Tauric Research, Apache-2.0.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { MONO, TUI_VERSION, layout, modeColour, theme, type Mode } from '@/lib/trading-r1-theme';
import type { ContextMeter } from '@/lib/trading-r1-conversation';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

/** 100ms 마다 한 칸. */
function useSpinnerFrame(active = true): number {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setIndex((value) => (value + 1) % FRAMES.length), 100);
    return () => clearInterval(timer);
  }, [active]);
  return index;
}

/** 스피너 글리프 + (선택) 경과 초 — 원본 Spinner/SpinnerGlyph. */
export function Spinner({ label, colour, startedAt }: { label?: string; colour?: string; startedAt?: number }) {
  const frame = useSpinnerFrame(true);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const elapsed = startedAt == null ? 0 : Math.floor((now - startedAt) / 1_000);
  return (
    <span style={{ display: 'inline-flex', gap: 6, whiteSpace: 'nowrap' }}>
      <span style={{ color: colour ?? theme.accent }}>{FRAMES[frame]} </span>
      <span style={{ color: theme.textMuted }}>
        {label ?? ''}
        {elapsed > 0 ? ` ${elapsed}s` : ''}
      </span>
    </span>
  );
}

/** 원본 InputHeader: 왼쪽에 모드(모드별 색), 오른쪽에 `model: 이름`. */
export function InputHeader({
  mode,
  model,
  ready = true,
  onCycle,
}: {
  mode: Mode;
  model: string;
  ready?: boolean;
  /** 없으면 모드는 표시 전용이다(백엔드가 모드를 받지 않을 때 거짓 어포던스를 만들지 않는다). */
  onCycle?: () => void;
}) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'baseline',
        gap: 8,
        padding: `0 ${layout.pad.field}px`,
        fontFamily: MONO,
        fontSize: 12,
        whiteSpace: 'nowrap',
      }}
    >
      {onCycle ? (
        <button
          type="button"
          onClick={onCycle}
          style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', cursor: 'pointer', color: modeColour[mode] }}
        >
          {mode}
        </button>
      ) : (
        <span style={{ color: modeColour[mode] }}>{mode}</span>
      )}
      <span style={{ marginLeft: 'auto' }}>
        <span style={{ color: theme.textMuted }}>model: </span>
        <span style={{ color: theme.text }}>
          {model}
          {ready ? '' : ' (offline)'}
        </span>
      </span>
    </div>
  );
}

/**
 * 원본 Field: 둥근 테두리. 포커스면 활성 테두리(borderActive), 아니면 기본 테두리.
 * 안쪽 여백은 1칸.
 */
export function Field({ focused = true, children }: { focused?: boolean; children: ReactNode }) {
  return (
    <div
      style={{
        border: `1px solid ${focused ? theme.borderActive : theme.border}`,
        borderRadius: layout.radius,
        padding: `2px ${layout.pad.field}px`,
        fontFamily: MONO,
        transition: 'border-color 120ms ease',
      }}
    >
      {children}
    </div>
  );
}

/**
 * 원본 Composer: 질문 입력. Enter 제출, Shift+Enter 줄바꿈, 최대 6행까지 자란다.
 * (원본은 Ctrl+J 로 줄바꿈이지만 웹에서는 Shift+Enter 가 표준이다.)
 */
export function Composer({
  value,
  onChange,
  onSubmit,
  placeholder = '금융 질문을 입력하세요 (Shift+Enter 줄바꿈)',
  disabled = false,
  autoFocus = true,
}: {
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  placeholder?: string;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const [focused, setFocused] = useState(autoFocus);
  const ref = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const area = ref.current;
    if (!area) return;
    area.style.height = 'auto';
    const lineHeight = Number.parseFloat(getComputedStyle(area).lineHeight) || 20;
    area.style.height = `${Math.min(area.scrollHeight, lineHeight * 6)}px`;
  }, [value]);

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!disabled) onSubmit();
    }
  }

  return (
    <Field focused={focused && !disabled}>
      <textarea
        ref={ref}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        rows={1}
        disabled={disabled}
        aria-label="질문"
        placeholder={placeholder}
        style={{
          display: 'block',
          width: '100%',
          resize: 'none',
          border: 'none',
          outline: 'none',
          background: 'transparent',
          color: theme.text,
          font: 'inherit',
          fontSize: 13,
          lineHeight: 1.6,
          padding: '2px 0',
          opacity: disabled ? 0.55 : 1,
        }}
      />
    </Field>
  );
}

/**
 * 원본 Footer: 입력 아래 상태 줄. 왼쪽 힌트, 오른쪽 컨텍스트 미터와 버전.
 * 웹에는 없는 단축키(/ ^N ^C) 대신 **권한 고지**를 같은 자리에 둔다(눌러도 안 되는 키를 광고하지 않는다).
 */
export function Footer({ context }: { context?: ContextMeter }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'baseline',
        gap: 16,
        padding: '4px 12px',
        fontFamily: MONO,
        fontSize: 11,
        whiteSpace: 'nowrap',
        overflow: 'hidden',
      }}
    >
      <span style={{ color: theme.primary, overflow: 'hidden', textOverflow: 'ellipsis' }}>
        증거 아님 · 주문 권한 없음
      </span>
      <span style={{ marginLeft: 'auto', display: 'flex', gap: 12, flexShrink: 0 }}>
        {context ? (
          <span style={{ color: context.warn ? theme.warning : theme.textMuted }}>{context.usage}</span>
        ) : null}
        <span style={{ color: theme.textMuted }}>v{TUI_VERSION}</span>
      </span>
    </div>
  );
}
