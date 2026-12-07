/**
 * 개발 전용 시안 — `/__trading-r1-preview`.
 *
 * `/ai-research-team` 은 회원 권한 게이트 뒤에 있어서 로컬(계정 저장소 미설정)에서 열리지 않는다.
 * 이 화면은 **같은 컴포넌트**를 고정 예시 데이터로만 그려서 PC·태블릿·폰 배치를 확인하는 용도다.
 * 예시 데이터는 증거가 아니며, 실제 질문·응답·출처가 아니다(배지로 표시).
 */
import { useRef, useState } from 'react';
import { BottomNav } from '@/components/bottom-nav';
import { Composer, Footer, InputHeader } from '@/components/trading-r1/chrome';
import { SideRail, StackedRail, conversationSources } from '@/components/trading-r1/rails';
import { Transcript } from '@/components/trading-r1/transcript';
import { Welcome } from '@/components/trading-r1/welcome';
import { useColumns } from '@/components/trading-r1/use-columns';
import type { Turn } from '@/lib/trading-r1-conversation';
import { MONO, theme } from '@/lib/trading-r1-theme';

const DEMO_TURN: Turn = {
  question: 'SK하이닉스 HBM4 양산 일정이 2027년 실적에 주는 영향은?',
  status: 'answered',
  phase: '리서치 완료',
  rounds: 3,
  toolCount: 5,
  elapsedS: 41,
  termination: 'completed',
  plan: [
    { step: '공시·IR 자료 확인', status: 'completed' },
    { step: 'HBM 수요 전망 교차검증', status: 'completed' },
    { step: '2027년 영업이익 민감도 정리', status: 'completed' },
  ],
  parts: [
    { kind: 'reasoning', done: true, text: 'HBM4 양산 시점을 먼저 확정하고, 그 다음 2027년 출하량과 단가 가정을 분리해 본다.' },
    { kind: 'tool', name: 'search', args: { query: 'SK하이닉스 HBM4 양산 일정' }, round: 1, status: 'ok', elapsedS: 1.4 },
    { kind: 'tool', name: 'visit', args: { url: 'news.skhynix.com' }, round: 1, status: 'ok', elapsedS: 2.1 },
    { kind: 'tool', name: 'market_prices', args: { symbol: '000660.KS' }, round: 2, status: 'error', elapsedS: 0.6 },
    {
      kind: 'text',
      text: [
        '## 요약',
        '',
        'HBM4 양산 개시는 **2026년 하반기**, 의미 있는 매출 기여는 **2027년**으로 보는 것이 회사·증권가 설명의 공통분모입니다.',
        '',
        '### 2027년 실적에 걸리는 변수',
        '',
        '1. HBM4 출하량 — 2026년 ramp 결과에 종속',
        '2. 단가 프리미엄 — HBM3E 대비 유지 여부',
        '3. 일반 D램 가격 사이클 — 별개 변수로 분리 필요',
        '',
        '> 가격·물량 가정은 공시와 IR 요약을 근거로 했으며, 추정치는 전망이지 확정 실적이 아닙니다.',
        '',
        '근거: [SK하이닉스 IR](https://news.skhynix.com) · [DART 공시](https://dart.fss.or.kr)',
      ].join('\n'),
    },
  ],
  sources: [
    { index: 1, url: 'https://news.skhynix.com', title: 'SK하이닉스 뉴스룸', headline: 'HBM4 개발·양산 로드맵' },
    { index: 2, url: 'https://dart.fss.or.kr', title: 'DART 전자공시', headline: '분기보고서 (2026.11)' },
  ],
  records: [
    { id: 'r1', tool: 'market_prices', subject: '000660.KS', view: 'close', asOf: '2026-12-05', source: 'Yahoo' },
    { id: 'r2', tool: 'sec_filings', subject: 'SK하이닉스', asOf: '2026-11-28', source: 'DART' },
  ],
};

const DEMO_TURN_2: Turn = {
  ...DEMO_TURN,
  question: '그럼 2027년 영업이익 컨센서스는 얼마로 보나?',
  rounds: 2,
  toolCount: 3,
  elapsedS: 24,
  plan: [{ step: '컨센서스 교차검증', status: 'in_progress' }],
  parts: [
    { kind: 'reasoning', done: true, text: '증권가 컨센서스는 확정값이 아니므로 범위로 제시하고, 출처를 함께 적는다.' },
    { kind: 'tool', name: 'search', args: { query: 'SK하이닉스 2027 영업이익 컨센서스' }, round: 1, status: 'running' },
  ],
};

export default function TradingR1PreviewPage() {
  const [view, setView] = useState<'welcome' | 'research'>('research');
  const [input, setInput] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const columns = useColumns(stageRef);
  const turns = view === 'research' ? [DEMO_TURN, DEMO_TURN_2] : [];
  const lastTurn = turns.length ? turns[turns.length - 1]! : null;
  const sources = conversationSources(turns);

  return (
    <div
      data-testid="trading-r1-preview-page"
      style={{
        height: '100%',
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        background: theme.background,
        color: theme.text,
        fontFamily: MONO,
        fontSize: 12.5,
      }}
    >
      <div
        style={{
          display: 'flex',
          gap: 8,
          alignItems: 'center',
          padding: '6px 12px',
          borderBottom: `1px solid ${theme.border}`,
          fontFamily: MONO,
          fontSize: 11,
          color: theme.warning,
        }}
      >
        <span>예시 데이터 · 증거 아님</span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          {(['welcome', 'research'] as const).map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => setView(id)}
              style={{
                font: 'inherit',
                padding: '3px 10px',
                borderRadius: 999,
                border: `1px solid ${view === id ? theme.borderActive : theme.border}`,
                background: view === id ? theme.backgroundElement : 'transparent',
                color: view === id ? theme.primary : theme.textMuted,
                cursor: 'pointer',
              }}
            >
              {id}
            </button>
          ))}
        </span>
      </div>

      <div ref={stageRef} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
        {view === 'welcome' ? (
          <Welcome
            columns={columns}
            mode="auto"
            model="gemini-3.5-flash-lite"
            value={input}
            onChange={setInput}
            onSubmit={() => setInput('')}
          />
        ) : (
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px 0' }}>
            <div className="lg:hidden">
              <StackedRail turn={lastTurn} sources={sources} status={null} />
            </div>
            <div style={{ display: 'flex', flex: 1, minHeight: 0, gap: 12 }}>
              <Transcript turns={turns} scrollRef={scrollRef} startedAt={Date.now()} />
              <div className="hidden lg:flex" style={{ minHeight: 0 }}>
                <SideRail turn={lastTurn} sources={sources} status={null} />
              </div>
            </div>
            <div style={{ flexShrink: 0, paddingBottom: 2 }}>
              <InputHeader mode="auto" model="gemini-3.5-flash-lite" />
              <div style={{ height: 4 }} />
              <Composer value={input} onChange={setInput} onSubmit={() => setInput('')} autoFocus={false} />
            </div>
          </div>
        )}
      </div>

      <Footer />
      <div className="lg:hidden"><BottomNav /></div>
    </div>
  );
}
