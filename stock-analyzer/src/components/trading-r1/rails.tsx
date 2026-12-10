/**
 * 오른쪽 레일 — 원본 `tui/src/components/{plan-panel,sources-rail}.tsx` 이식.
 * 원본: Copyright 2026 Tauric Research, Apache-2.0.
 *
 * 세 패널: 계획(Plan) · 데이터 근거(Data) · 출처(Sources).
 * 원본은 터미널이라 항상 오른쪽에 세로로 쌓는다. 웹에서는 화면 폭에 따라 **자리만** 옮긴다:
 *   PC = 오른쪽 고정 / 태블릿·모바일 = 위쪽 탭 → 펼침. 내용은 어디서든 지우지 않는다.
 */
import { useState } from 'react';
import { MONO, md, theme } from '@/lib/trading-r1-theme';
import { contextMeter, turnMeta, type RecordItem, type SourceItem, type StatusInfo, type Turn } from '@/lib/trading-r1-conversation';
import { Panel } from './panel';

const MARK = { completed: '✓', in_progress: '•', pending: ' ' } as const;

/** 원본 PlanPanel: `[✓]` 완료, `[•]` 진행 중(앰버), `[ ]` 대기. 끝난 계획은 숨긴다. */
export function PlanPanel({ turn }: { turn: Turn }) {
  const plan = turn.plan;
  if (!plan.length || plan.every((step) => step.status === 'completed')) return null;
  return (
    <Panel title="Plan">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        {plan.map((item, index) => {
          const active = item.status === 'in_progress';
          return (
            <div key={`${index}-${item.step}`} style={{ display: 'flex', gap: 4, color: active ? theme.warning : theme.textMuted }}>
              <span aria-hidden="true" style={{ flexShrink: 0 }}>[{MARK[item.status] ?? ' '}]</span>
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.step}</span>
            </div>
          );
        })}
      </div>
    </Panel>
  );
}

/** `market prices AAPL (income)` — 원본 recordTitle. */
export function recordTitle(record: RecordItem): string {
  const view = record.view ? ` (${record.view})` : '';
  return `${record.tool.replaceAll('_', ' ')}${record.subject ? ` ${record.subject}` : ''}${view}`;
}

/** `as of 2026-10-16, SEC filings` — 있는 것만. */
export function recordDetail(record: RecordItem): string {
  return [record.asOf ? `as of ${record.asOf}` : null, record.source].filter(Boolean).join(', ');
}

/** 대화 전체의 출처를 번호 하나로 한 번씩 — 원본 conversationSources. */
export function conversationSources(turns: Turn[]): SourceItem[] {
  const byUrl = new Map<string, SourceItem>();
  for (const turn of turns) for (const source of turn.sources) if (!byUrl.has(source.url)) byUrl.set(source.url, source);
  return [...byUrl.values()].sort((a, b) => a.index - b.index);
}

export function DataRail({ turn }: { turn: Turn }) {
  if (!turn.records.length) return null;
  return (
    <Panel title={`Data (${turn.records.length})`} panel>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, overflowY: 'auto', minHeight: 0 }}>
        {turn.records.map((record) => {
          const detail = recordDetail(record);
          return (
            <div key={record.id} style={{ display: 'flex', flexDirection: 'column', paddingRight: 6 }}>
              <div style={{ wordBreak: 'break-word' }}>
                <span style={{ color: theme.accent }}>#{record.id.replace(/^e/u, '')}</span> {recordTitle(record)}
              </div>
              {detail ? <div style={{ color: theme.textMuted, wordBreak: 'break-word' }}>{detail}</div> : null}
            </div>
          );
        })}
      </div>
    </Panel>
  );
}

export function SourcesRail({ turn, sources, status }: { turn: Turn; sources: SourceItem[]; status: StatusInfo | null }) {
  const meta = turnMeta(turn);
  const meter = contextMeter(status);
  return (
    <Panel title={`Sources (${sources.length})`} panel>
      <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
        <div style={{ overflowY: 'auto', minHeight: 0, flex: 1 }}>
          {sources.length === 0 ? (
            <div style={{ color: theme.textMuted }}>no sources yet</div>
          ) : (
            sources.map((source) => (
              <div key={`${source.index}-${source.url || source.title}`} style={{ paddingBottom: 8, paddingRight: 6 }}>
                <div style={{ wordBreak: 'break-word' }}>
                  <span style={{ color: theme.accent }}>[{source.index}] </span>
                  {source.url ? (
                    <a href={source.url} target="_blank" rel="noreferrer noopener" style={{ color: md.link, textDecoration: 'underline' }}>
                      {source.title}
                    </a>
                  ) : (
                    <span>{source.title}</span>
                  )}
                </div>
                {source.headline && source.headline !== source.title ? (
                  <div style={{ color: theme.textMuted, wordBreak: 'break-word' }}>{source.headline}</div>
                ) : null}
              </div>
            ))
          )}
        </div>
        <div style={{ borderTop: `1px solid ${theme.border}`, marginTop: 4, paddingTop: 4, display: 'flex', flexDirection: 'column', gap: 2 }}>
          {/* 토큰 사용량을 모르면 0% 로 그리지 않는다(모르는 값을 0 으로 확정하지 않는다). */}
          {status ? (
            <>
              <div style={{ color: meter.warn ? theme.warning : theme.textMuted, wordBreak: 'break-word' }}>{meter.usage}</div>
              <div style={{ color: theme.textMuted, wordBreak: 'break-word' }}>{meter.compaction}</div>
            </>
          ) : null}
          <div style={{ color: theme.textMuted, wordBreak: 'break-word' }}>
            {meta.rounds ? `${meta.rounds} rounds, ` : ''}
            {meta.tools} tools
            {meta.elapsedS != null ? `, ${Math.round(meta.elapsedS)}s` : ''}
          </div>
        </div>
      </div>
    </Panel>
  );
}

/* ── 반응형 레일 ─────────────────────────────────────────────────────────── */

type RailTab = 'plan' | 'data' | 'sources';

/**
 * 좁은 화면(태블릿·모바일)용: 탭 → 펼침. 원본에는 없는 조작이지만, 터미널이 폭 때문에
 * 오른쪽 레일을 못 그리는 자리에서 **내용을 지우지 않고** 위로 옮긴 것이다.
 */
export function StackedRail({ turn, sources, status }: { turn: Turn | null; sources: SourceItem[]; status: StatusInfo | null }) {
  const [open, setOpen] = useState<RailTab | null>(null);
  if (!turn) return null;
  const tabs: Array<{ id: RailTab; label: string; count: number | null }> = [
    { id: 'plan', label: '계획', count: turn.plan.length || null },
    { id: 'data', label: '데이터', count: turn.records.length || null },
    { id: 'sources', label: '출처', count: sources.length || null },
  ];
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div role="tablist" aria-label="근거 패널" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {tabs.map((tab) => {
          const selected = open === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setOpen(selected ? null : tab.id)}
              style={{
                fontFamily: MONO,
                fontSize: 11,
                padding: '4px 10px',
                borderRadius: 999,
                border: `1px solid ${selected ? theme.borderActive : theme.border}`,
                background: selected ? theme.backgroundElement : 'transparent',
                color: selected ? theme.primary : theme.textMuted,
                cursor: 'pointer',
              }}
            >
              {tab.label}
              {tab.count != null ? ` ${tab.count}` : ''}
            </button>
          );
        })}
      </div>
      {open ? (
        <div style={{ maxHeight: '42dvh', overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
          {open === 'plan' ? <PlanPanel turn={turn} /> : null}
          {open === 'data' ? <DataRail turn={turn} /> : null}
          {open === 'sources' ? <SourcesRail turn={turn} sources={sources} status={status} /> : null}
        </div>
      ) : null}
    </div>
  );
}

/** PC: 원본과 같은 세로 스택. */
export function SideRail({ turn, sources, status }: { turn: Turn | null; sources: SourceItem[]; status: StatusInfo | null }) {
  if (!turn) return null;
  return (
    <aside
      aria-label="근거 레일"
      style={{
        width: 320,
        flexShrink: 0,
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        minHeight: 0,
        fontFamily: MONO,
        fontSize: 12,
        lineHeight: 1.55,
      }}
    >
      <PlanPanel turn={turn} />
      <DataRail turn={turn} />
      <SourcesRail turn={turn} sources={sources} status={status} />
    </aside>
  );
}
