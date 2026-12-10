/**
 * 트랜스크립트 — 원본 `tui/src/components/transcript.tsx` 이식.
 * 원본: Copyright 2026 Tauric Research, Apache-2.0.
 *
 * 질문 헤더(›), 그 아래 parts 타임라인(추론 · 도구 · 상태 · 답변)을 도착 순서대로.
 * 도구 줄: `✓ 이름 인자 (1.2s)`, 실행 중엔 스피너. 결과는 왼쪽 막대 아래에 조용히.
 * 답변 본문만 산세리프(한글 가독성), 나머지 크롬은 모노.
 */
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { MONO, SANS, md, theme } from '@/lib/trading-r1-theme';
import type { Part, ReasoningPart, StatusPart, TextPart, ToolPart, Turn } from '@/lib/trading-r1-conversation';
import { Spinner } from './chrome';
import { Panel } from './panel';

const MARK = { running: '.', ok: '✓', error: '✗' } as const;
/** 실행 중일 때 도구 이름 대신 보여줄 동사(원본 RUNNING_VERB). */
const RUNNING_VERB: Record<string, string> = { search: 'searching', visit: 'visiting' };

/** 인자 값 하나를 읽을 수 있게: 문자열 그대로, 배열은 원소별, 객체는 대표 필드. */
function argLabel(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(argLabel).filter(Boolean).join(', ');
  if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    for (const key of ['step', 'query', 'url', 'name', 'title', 'symbol', 'ticker', 'goal']) {
      if (typeof row[key] === 'string') return row[key] as string;
    }
    return Object.keys(row).join(', ');
  }
  return '';
}

/** 인자를 한 줄로: brief 는 값만(56자에서 자름), full 은 이름=값 전부. */
function formatArgs(args: Record<string, unknown>, details: 'brief' | 'full'): string {
  if (details === 'full') {
    return Object.entries(args)
      .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
      .join(', ');
  }
  const text = Object.values(args).map(argLabel).filter(Boolean).join(' / ');
  return text.length > 56 ? `${text.slice(0, 55)}…` : text;
}

/** `update_plan` 은 UI 도구: 여기엔 요약만, 체크리스트는 레일의 Plan 패널. */
function planSummary(args: Record<string, unknown>): string {
  const steps = Array.isArray(args.steps) ? (args.steps as { status?: string }[]) : [];
  return `${steps.filter((step) => step?.status === 'completed').length}/${steps.length} steps`;
}

/** 왼쪽에 1칸 막대를 두는 블록(테두리 대신 채운 막대 — 원본 주석의 이유와 같다). */
function Bar({ colour, indent = 0, children }: { colour: string; indent?: number; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', marginLeft: indent }}>
      <div style={{ width: 2, flexShrink: 0, background: colour, borderRadius: 1 }} />
      <div style={{ paddingLeft: 8, minWidth: 0, flex: 1 }}>{children}</div>
    </div>
  );
}

function ToolRow({ part, details }: { part: ToolPart; details: 'brief' | 'full' }) {
  const colour = part.status === 'ok' ? theme.success : part.status === 'error' ? theme.error : theme.accent;
  const label = (part.status === 'running' && RUNNING_VERB[part.name]) || part.name;
  const args = part.name === 'update_plan' ? planSummary(part.args) : formatArgs(part.args, details);
  const elapsed = part.elapsedS != null ? ` (${part.elapsedS}s)` : '';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
        {part.status === 'running' ? (
          <Spinner />
        ) : (
          <span aria-hidden="true" style={{ color: colour, width: 10, flexShrink: 0 }}>{MARK[part.status]}</span>
        )}
        <span style={{ color: theme.textMuted, flexShrink: 0 }}>{label}</span>
        <span style={{ color: theme.textMuted, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {args}
          {elapsed}
        </span>
      </div>
      {part.detail ? <div style={{ color: theme.textMuted, paddingLeft: 18 }}>{`- ${part.detail}`}</div> : null}
      {part.result ? (
        <Bar colour={theme.border} indent={16}>
          <div style={{ color: theme.textMuted, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{part.result.trimEnd()}</div>
        </Bar>
      ) : null}
    </div>
  );
}

function ReasoningBlock({ part, show }: { part: ReasoningPart; show: boolean }) {
  if (!show) return <div style={{ color: theme.accent }}>thinking…</div>;
  return (
    <Bar colour={theme.reasoningBar}>
      <div style={{ color: part.done ? theme.textMuted : theme.accent }}>{part.done ? 'reasoning' : 'thinking…'}</div>
      <div style={{ color: theme.textMuted, fontStyle: 'italic', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{part.text.trimEnd()}</div>
    </Bar>
  );
}

/* ── 답변 마크다운 ────────────────────────────────────────────────────────── */

const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*|\[[0-9]{1,3}\]|\[[^\]]+\]\([^)]+\))/gu;

/** 인라인: 굵게·기울임·코드·인용번호·링크 — 원본 reportStyles 의 색을 그대로 쓴다. */
function inline(text: string, keyBase: string): ReactNode[] {
  return text.split(INLINE).filter((token) => token !== '').map((token, index) => {
    const key = `${keyBase}-${index}`;
    if (token.startsWith('**') && token.endsWith('**')) {
      return <strong key={key} style={{ color: md.bold, fontWeight: 700 }}>{token.slice(2, -2)}</strong>;
    }
    if (token.startsWith('`') && token.endsWith('`')) {
      return <code key={key} style={{ color: md.code, fontFamily: MONO, fontSize: '0.95em' }}>{token.slice(1, -1)}</code>;
    }
    if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
      return <em key={key} style={{ color: md.italic }}>{token.slice(1, -1)}</em>;
    }
    if (/^\[[0-9]{1,3}\]$/u.test(token)) {
      return <span key={key} style={{ color: md.citation }}>{token}</span>;
    }
    const link = /^\[([^\]]+)\]\(([^)]+)\)$/u.exec(token);
    if (link) {
      return (
        <a key={key} href={link[2]} target="_blank" rel="noreferrer noopener" style={{ color: md.link, textDecoration: 'underline' }}>
          {link[1]}
        </a>
      );
    }
    return <span key={key}>{token}</span>;
  });
}

/** 리포트 마크다운 — 제목은 단계별 청록 계열, 목록 총알은 파랑, 인용 번호는 세이지. */
export function ReportMarkdown({ text }: { text: string }) {
  const lines = text.replace(/^\n+|\n+$/gu, '').split('\n');
  let fence = false;
  return (
    <div style={{ fontFamily: SANS, fontSize: 14, lineHeight: 1.75, color: theme.text }}>
      {lines.map((line, index) => {
        if (/^\s*```/u.test(line)) {
          fence = !fence;
          return null;
        }
        if (fence) {
          return (
            <pre key={index} style={{ margin: '6px 0', paddingLeft: 12, fontFamily: MONO, fontSize: 12.5, color: md.code, whiteSpace: 'pre-wrap' }}>
              {line || '\u00a0'}
            </pre>
          );
        }
        const heading = /^(#{1,6})\s+(.*)$/u.exec(line);
        if (heading) {
          const level = heading[1]!.length;
          const colour = level === 1 ? md.h1 : level === 2 ? md.h2 : md.h3;
          return (
            <div key={index} style={{ color: colour, fontWeight: 700, fontSize: level <= 2 ? 15 : 14, margin: index ? '12px 0 4px' : '0 0 4px' }}>
              {inline(heading[2]!, `h${index}`)}
            </div>
          );
        }
        const item = /^(\s*[-*]\s+)(.*)$/u.exec(line);
        if (item) {
          return (
            <div key={index} style={{ display: 'flex' }}>
              <span style={{ color: md.list, whiteSpace: 'pre', flexShrink: 0 }}>{item[1]}</span>
              <span style={{ minWidth: 0 }}>{inline(item[2]!, `l${index}`)}</span>
            </div>
          );
        }
        // 표는 모노 그대로(터미널의 grid 정렬을 유지).
        if (/^\s*\|/u.test(line)) {
          return (
            <div key={index} style={{ fontFamily: MONO, fontSize: 12.5, whiteSpace: 'pre-wrap', color: theme.textMuted }}>
              {line}
            </div>
          );
        }
        return (
          <div key={index} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            {line ? inline(line, `p${index}`) : '\u00a0'}
          </div>
        );
      })}
    </div>
  );
}

/* ── 턴 ──────────────────────────────────────────────────────────────────── */

function PartView({ part, showReasoning }: { part: Part; showReasoning: boolean }) {
  if (part.kind === 'reasoning') {
    if (!showReasoning && part.done) return null;
    return <ReasoningBlock part={part} show={showReasoning} />;
  }
  if (part.kind === 'tool') return <ToolRow part={part} details="brief" />;
  if (part.kind === 'status') {
    return part.running ? (
      <Spinner label={part.text} colour={theme.info} />
    ) : (
      <div style={{ color: theme.textMuted }}>{part.text}</div>
    );
  }
  return <ReportMarkdown text={part.text} />;
}

const muted: CSSProperties = { color: theme.textMuted, fontFamily: MONO, fontSize: 12 };

export function TurnView({
  turn,
  first,
  showReasoning = true,
  startedAt,
}: {
  turn: Turn;
  first: boolean;
  showReasoning?: boolean;
  startedAt?: number;
}) {
  return (
    <article style={{ display: 'flex', flexDirection: 'column', marginTop: first ? 0 : 16 }} aria-label="질문과 답변">
      <div style={{ display: 'flex', gap: 6, alignItems: 'baseline' }}>
        <span aria-hidden="true" style={{ color: theme.primary, flexShrink: 0 }}>› </span>
        <span style={{ color: theme.text, fontWeight: 700, wordBreak: 'break-word' }}>{turn.question}</span>
      </div>
      <div style={{ height: 8 }} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {turn.parts.map((part, index) => {
          // part 는 위치가 정체성이다(스트리밍 중 재마운트 금지) — 배열 인덱스 키가 의도된 선택.
          // biome-ignore lint/suspicious/noArrayIndexKey: 스트리밍 parts 는 위치로 고정된다
          return <PartView key={index} part={part} showReasoning={showReasoning} />;
        })}
      </div>
      {turn.status === 'running' && turn.phase ? (
        <div style={{ marginTop: 8 }}>
          <Spinner label={`${turn.phase}…`} colour={theme.info} startedAt={startedAt} />
        </div>
      ) : null}
      {turn.status === 'cancelled' ? <div style={{ ...muted, marginTop: 8 }}>cancelled</div> : null}
      {turn.status === 'error' && turn.error ? (
        <div style={{ color: theme.error, marginTop: 8, wordBreak: 'break-word' }}>
          error: {turn.error}
        </div>
      ) : null}
    </article>
  );
}

/** 스크롤되는 리서치 뷰 — 테두리 패널, 제목 `Trading-R1`, 위쪽 패딩은 도킹 패널과 같다. */
export function Transcript({
  turns,
  scrollRef,
  startedAt,
}: {
  turns: Turn[];
  scrollRef?: RefObject<HTMLDivElement>;
  startedAt?: number;
}) {
  return (
    <Panel title="Trading-R1" titleColour={theme.primary} style={{ flex: 1, minHeight: 0 }}>
      <div
        ref={scrollRef}
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          padding: '2px 4px 12px 2px',
        }}
      >
        {turns.map((turn, index) => (
          <TurnView key={index} turn={turn} first={index === 0} startedAt={startedAt} />
        ))}
      </div>
    </Panel>
  );
}
