/**
 * 웰컴 화면 — 원본 `tui/src/components/welcome.tsx` 이식.
 * 원본: Copyright 2026 Tauric Research, Apache-2.0.
 *
 * 유휴 상태: 워드마크 + 가운데 질문 박스. 제출하면 두 패널 리서치 화면으로 바뀐다.
 * 원본은 7:8 위/아래 여백으로 블록을 살짝 위에 둔다.
 */
import { MONO, theme, type Mode } from '@/lib/trading-r1-theme';
import { Composer, InputHeader } from './chrome';
import { Logo } from './logo';

export function Welcome({
  columns,
  mode,
  model,
  value,
  onChange,
  onSubmit,
  disabled = false,
}: {
  columns: number;
  mode: Mode;
  model: string;
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  disabled?: boolean;
}) {
  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        padding: '0 16px',
        fontFamily: MONO,
      }}
    >
      <div style={{ flexGrow: 7, minHeight: 0 }} />
      <Logo columns={columns} />
      {/* 로고와 입력 사이 여백 ≈ 입력 한 칸 높이(원본 height=3). */}
      <div style={{ height: 28, flexShrink: 0 }} />
      <div style={{ width: `min(${Math.max(40, 48)}ch, 100%)`, minWidth: 0, flexShrink: 0 }}>
        <InputHeader mode={mode} model={model} />
        <div style={{ height: 4 }} />
        <Composer value={value} onChange={onChange} onSubmit={onSubmit} disabled={disabled} />
      </div>
      <div style={{ flexGrow: 8, minHeight: 0 }} />
      <div style={{ paddingBottom: 8, color: theme.textMuted, fontSize: 11, textAlign: 'center', lineHeight: 1.6 }}>
        리서치 의견입니다 · 증거 아님 · 주문·승격 권한 없음
      </div>
    </div>
  );
}
