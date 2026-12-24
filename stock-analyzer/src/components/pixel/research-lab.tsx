/**
 * 연구실 — 한 화면 픽셀 사무실(4개 시장 부서) + 리포터 보고서.
 *
 * 사무실 한 화면에서 부서 책상을 누르면 그 부서가 취재해 보고서를 띄우는 흐름이다.
 * - 부서를 누르면 그 부서의 실무 에이전트(시황→차트→공시·뉴스→후보→리스크→품질→연구)가
 *   순서대로 한 줄씩 판정을 내고, 데스크장 에이전트가 리포터 보고서 한 장으로 조립한다.
 * - 모든 문장은 규칙 에이전트가 실제 서버 응답만으로 만든다(AI(LLM) 호출 없음).
 * - 이 화면은 주문 권한이 없다.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { PIXEL, PIXEL_MONO, PIXEL_SANS, toneColour } from '@/lib/pixel-floor';
import { clearDeptCache, loadCoinNewsState, loadDept, loadFocusEvidence, loadFocusExtraState, loadLaneCandidates, loadTickerEvidence, type DeptState, type TickerEvidence } from './departments-board';
import {
  LAB_LANES,
  buildLaneFindings,
  buildLaneReport,
  laneConfig,
  type LabComparisonRow,
  type LabEventItem,
  type LabFinding,
  type LabLane,
  type LabLaneData,
  type LabReport,
  type LabStockCard,
} from './lab-report';
import { SPRITES } from './sprites';
import { PixelSprite } from './ui';
import { ResearchForwardObserverDeskPanel } from '@/components/research-forward-observer-desk';
import { ResearchAiDeskPanel } from '@/components/research-ai-desk';

const DESK_CHARACTERS = [
  { key: 'observer', label: '관찰', tag: '관찰 데스크', sprite: 'observer' as const, accent: '#2f9e8f', panelTestId: 'research-forward-observer-desk' },
  { key: 'ai', label: 'AI', tag: 'AI 데스크', sprite: 'aiDesk' as const, accent: '#7a5cc7', panelTestId: 'research-ai-desk' },
] as const;

type DeskCharacterKey = (typeof DESK_CHARACTERS)[number]['key'];

type LanePayload = {
  laneState: DeptState;
  chartState?: DeptState | null;
  disclosureState?: DeptState | null;
  newsState?: DeptState | null;
  fundamentalsState?: DeptState | null;
  flowState?: DeptState | null;
  candidates?: import('./departments-board').DeptPick[];
  candidatesAsOf?: string | null;
  candidatesNote?: string | null;
};

type SharedPayload = {
  marketState: DeptState;
  riskState: DeptState;
  qualityState: DeptState;
  researchState: DeptState;
};

type LaneRun = { findings: LabFinding[]; report: LabReport };

const sleep = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); });

async function loadShared(signal: AbortSignal): Promise<SharedPayload> {
  const [marketState, riskState, qualityState, researchState] = await Promise.all([
    loadDept('market', signal),
    loadDept('risk', signal),
    loadDept('quality', signal),
    loadDept('research', signal),
  ]);
  return { marketState, riskState, qualityState, researchState };
}

async function loadLanePayload(lane: LabLane, signal: AbortSignal): Promise<LanePayload> {
  const roomId = lane === 'KR' ? 'kr' : lane === 'US' ? 'us' : lane === 'SPOT' ? 'spot' : 'futures';
  if (lane === 'KR' || lane === 'US') {
    const [laneState, extra, evidence, candidateSet] = await Promise.all([
      loadDept(roomId, signal),
      Promise.all([
        loadFocusExtraState(lane, 'chart', signal),
        loadFocusExtraState(lane, 'disclosure', signal),
        loadFocusExtraState(lane, 'news', signal),
      ]),
      loadFocusEvidence(lane, signal).catch(() => ({ fundamentalsState: null, flowState: null })),
      loadLaneCandidates(lane, signal, 8).catch(() => ({ picks: [], asOf: null, note: null })),
    ]);
    return {
      laneState,
      chartState: extra[0] ?? null,
      disclosureState: extra[1] ?? null,
      newsState: extra[2] ?? null,
      fundamentalsState: evidence.fundamentalsState,
      flowState: evidence.flowState,
      candidates: candidateSet.picks,
      candidatesAsOf: candidateSet.asOf,
      candidatesNote: candidateSet.note,
    };
  }
  const [laneState, newsState, candidateSet] = await Promise.all([
    loadDept(roomId, signal),
    loadCoinNewsState(lane, signal).catch(() => null),
    loadLaneCandidates(lane, signal, 8).catch(() => ({ picks: [], asOf: null, note: null })),
  ]);
  return {
    laneState,
    newsState: newsState ?? null,
    candidates: candidateSet.picks,
    candidatesAsOf: candidateSet.asOf,
    candidatesNote: candidateSet.note,
  };
}

function FindingsList({ findings, live }: { findings: LabFinding[]; live: boolean }) {
  return (
    <div data-testid="lab-findings">
      {findings.map((finding, index) => {
        const latest = live && index === findings.length - 1;
        return (
          <div key={`${finding.role}-${index}`} className="lab-live-line" data-latest={latest} data-testid={`lab-finding-${index}`}>
            <span className="lab-live-role" style={{ color: toneColour(finding.tone) }}>{finding.role}</span>
            <span style={{ flex: 1, color: PIXEL.text, wordBreak: 'keep-all' }}>{finding.text}</span>
          </div>
        );
      })}
      {live ? (
        <p className="lab-analyzing">{findings.length === 0 ? '분석 중… 시장 자료를 불러오고 있습니다.' : '분석 중… 다음 에이전트가 확인하고 있습니다.'}</p>
      ) : null}
    </div>
  );
}

function EventItems({ items }: { items: LabEventItem[] }) {
  if (!items.length) return null;
  return (
    <div className="lab-event-list">
      {items.map((item, index) => (
        <div key={`${item.kind}-${item.title}-${index}`} className="lab-event-item">
          <div className="lab-event-line">
            {item.href ? (
              <a
                className="lab-event-title"
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
                data-testid={`lab-event-link-${item.kind}-${index}`}
              >
                {item.title} ↗
              </a>
            ) : (
              <span className="lab-event-title">{item.title}</span>
            )}
            <span className="lab-event-meta">{item.meta}</span>
          </div>
          {item.explanation ? <span className="lab-event-tag">{item.explanation}</span> : null}
          {item.note ? (
            <p className="lab-event-note"><span className="lab-event-note-label">요약</span>{item.note}</p>
          ) : item.kind !== '공시' ? (
            <p className="lab-event-note lab-event-note-empty"><span className="lab-event-note-label">요약 없음</span>제공처 발췌가 없는 기사입니다. 제목을 눌러 원문에서 확인하세요.</p>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function StockCard({ card }: { card: LabStockCard }) {
  const changeText = card.changePercent != null ? `${card.changePercent > 0 ? '+' : ''}${card.changePercent.toFixed(2)}%` : null;
  const hasEvents = card.events && (card.events.disclosures.length + card.events.news.length + card.events.social.length > 0);
  const shortTrend = card.flow?.trend ?? [];
  const shortMax = shortTrend.reduce((max, row) => Math.max(max, row.ratio ?? 0), 0);
  const shortLatest = shortTrend.length ? shortTrend[shortTrend.length - 1].ratio : null;
  return (
    <article className="lab-stock-card" data-testid={`lab-stock-${card.ticker}`}>
      <div className="lab-stock-head">
        <span className="lab-stock-badge">{card.badge}</span>
        <span className="lab-stock-name">{card.name} <span className="lab-stock-ticker">({card.ticker})</span></span>
        <span className="lab-stock-quote">
          {card.side} {card.score != null ? `· ${card.score.toFixed(1)}점` : ''}
          {card.price != null ? ` · 현재가 ${card.price}` : ''}
          {changeText ? ` · ${changeText}` : ''}
        </span>
      </div>

      {card.summary ? <p className="lab-stock-summary" data-testid={`lab-stock-summary-${card.ticker}`}>{card.summary}</p> : null}

      <div className="lab-stock-block">
        <h4>핵심 근거</h4>
        <ul className="lab-stock-thesis">
          {card.thesis.length ? card.thesis.map((line, index) => <li key={index}>{line}</li>) : <li>근거 문구 없음(서버 응답)</li>}
        </ul>
        <ul className="lab-stock-risks">
          {card.risks.length
            ? card.risks.map((line, index) => <li key={index}>위험: {line}</li>)
            : <li>위험 문구 없음(서버 응답)</li>}
        </ul>
        {card.notes.map((note) => <p key={note} className="lab-stock-note">{note}</p>)}
      </div>

      {card.chart ? (
        <div className="lab-stock-block" data-testid="lab-stock-chart">
          <h4>차트</h4>
          <p className="lab-stock-status">{card.chart.status}</p>
          {card.chart.metrics.length ? <p className="lab-stock-line">{card.chart.metrics.join(' · ')}</p> : null}
          <div className="lab-kv">
            {card.chart.details.map((row, index) => (
              <div key={index} className="lab-kv-row"><span>{row.label}</span><span>{row.value}</span></div>
            ))}
          </div>
        </div>
      ) : null}

      {card.fundamentals ? (
        <div className="lab-stock-block" data-testid="lab-stock-financials">
          <h4>재무제표·밸류에이션</h4>
          <p className="lab-stock-status">{card.fundamentals.status}</p>
          {card.fundamentals.metrics.length ? <p className="lab-stock-line">{card.fundamentals.metrics.join(' · ')}</p> : null}
          {card.fundamentals.rows.length ? (
            <table className="lab-fin-table">
              <tbody>
                {card.fundamentals.rows.map((row, index) => (
                  <tr key={index}><th>{row.label}</th><td>{row.value}</td></tr>
                ))}
              </tbody>
            </table>
          ) : null}
          <div className="lab-kv">
            {card.fundamentals.extra.map((row, index) => (
              <div key={index} className="lab-kv-row">
                <span>{row.label}</span>
                <span>
                  {row.value}
                  {row.href ? <a className="lab-kv-link" href={row.href} target="_blank" rel="noopener noreferrer"> 기업 정보 원문 ↗</a> : null}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {card.flow ? (
        <div className="lab-stock-block" data-testid="lab-stock-flow">
          <h4>수급·공매도</h4>
          <p className="lab-stock-status">{card.flow.status}</p>
          {card.flow.metrics.length ? <p className="lab-stock-line">{card.flow.metrics.join(' · ')}</p> : null}
          <div className="lab-kv">
            {card.flow.rows.map((row, index) => (
              <div key={index} className="lab-kv-row"><span>{row.label}</span><span>{row.value}</span></div>
            ))}
          </div>
          {shortTrend.length ? (
            <div className="lab-short-trend" data-testid="lab-short-trend">
              <div className="lab-short-bars" role="img" aria-label={`공매도 비중 최근 ${shortTrend.length}거래일 추이`}>
                {shortTrend.map((row, index) => (
                  <span
                    key={`${row.date}-${index}`}
                    className="lab-short-bar"
                    data-high={(row.ratio ?? 0) >= 5 ? 'true' : 'false'}
                    title={`${row.date} ${row.ratio != null ? `${row.ratio.toFixed(2)}%` : '비중 —'}`}
                    style={{ height: `${shortMax > 0 ? Math.max(8, ((row.ratio ?? 0) / shortMax) * 100) : 8}%` }}
                  />
                ))}
              </div>
              <p className="lab-short-caption">
                공매도 비중 {shortTrend.length}거래일 추이 · {shortTrend[0].date} ~ {shortTrend[shortTrend.length - 1].date}
                {shortLatest != null ? ` · 최근 ${shortLatest.toFixed(2)}%` : ''}
              </p>
            </div>
          ) : null}
        </div>
      ) : null}

      {hasEvents && card.events ? (
        <div className="lab-stock-block" data-testid="lab-stock-events">
          {card.events.disclosures.length ? (
            <div className="lab-event-group">
              <h4>공시 <span className="lab-event-count">{card.events.disclosures.length}건</span></h4>
              <EventItems items={card.events.disclosures} />
            </div>
          ) : null}
          {card.events.news.length ? (
            <div className="lab-event-group">
              <h4>뉴스 <span className="lab-event-count">{card.events.news.length}건</span></h4>
              <EventItems items={card.events.news} />
            </div>
          ) : null}
          {card.events.social.length ? (
            <div className="lab-event-group">
              <h4>소셜 <span className="lab-event-count">{card.events.social.length}건</span></h4>
              <EventItems items={card.events.social} />
            </div>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

function SectionCard({ section, index }: { section: LabReport['sections'][number]; index: number }) {
  return (
    <section className="lab-report-card" data-testid={`lab-section-${index}`}>
      <h3>{section.title}</h3>
      {section.hint ? <p className="lab-report-hint">{section.hint}</p> : null}
      {section.lines.map((line, lineIndex) => {
        const sub = /^\s{2,}/u.test(line);
        return (
          <p key={`${section.title}-${lineIndex}`} className={sub ? 'lab-report-sub' : undefined}>{line.trim()}</p>
        );
      })}
      {section.links?.length ? (
        <div className="lab-report-links">
          {section.links.map((link, linkIndex) => (
            <a
              key={`${link.href}-${linkIndex}`}
              className="lab-origin-link"
              href={link.href}
              target="_blank"
              rel="noopener noreferrer"
            >
              {link.label} ↗
            </a>
          ))}
        </div>
      ) : null}
    </section>
  );
}

/** 보고서 맨 위 핵심 요약 — 데스크 내용을 한 곳에 모아 보여 준다. */
function ReportSummary({ lines }: { lines: string[] }) {
  if (!lines.length) return null;
  return (
    <section className="lab-report-summary" data-testid="lab-report-summary">
      <h3>핵심 요약</h3>
      <ul>
        {lines.map((line, index) => <li key={index}>{line}</li>)}
      </ul>
    </section>
  );
}

/** 관찰 후보 종목 클릭 시 여는 미니 카드 — 차트·재무만 실제 응답으로 보여 준다. */
function MiniBlock({ title, testId, status, metrics, rows }: { title: string; testId: string; status?: string; metrics: string[]; rows: Array<{ label: string; value: string }> }) {
  return (
    <div className="lab-stock-block" data-testid={testId}>
      <h4>{title}</h4>
      {status ? <p className="lab-stock-status">{status}</p> : null}
      {metrics.length ? <p className="lab-stock-line">{metrics.join(' · ')}</p> : null}
      {rows.length ? (
        <div className="lab-kv">
          {rows.map((row, index) => (
            <div key={`${row.label}-${index}`} className="lab-kv-row"><span>{row.label}</span><span>{row.value}</span></div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function WatchMiniCard({ row, lane, onClose }: { row: LabComparisonRow; lane: LabLane; onClose: () => void }) {
  const [loading, setLoading] = useState(true);
  const [evidence, setEvidence] = useState<TickerEvidence | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setEvidence(null);
    void loadTickerEvidence(row.ticker, row.name, lane === 'US' ? 'US' : 'KR', controller.signal)
      .then((next) => { if (!controller.signal.aborted) { setEvidence(next); setLoading(false); } })
      .catch(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [row.ticker, row.name, lane]);

  const chartMetrics = evidence?.chart
    ? evidence.chart.metrics.filter((item) => item.value && item.value !== '—').map((item) => `${item.label} ${item.value}`)
    : [];
  const chartRows = evidence?.chart
    ? evidence.chart.details
        .filter((item) => ['MA20 괴리', '거래량 배수', '주가 통계', '52주 고저'].includes(item.label))
        .map((item) => ({ label: item.label, value: item.value }))
    : [];
  const finMetrics = evidence?.fundamentals
    ? evidence.fundamentals.metrics.filter((item) => item.value && item.value !== '—').map((item) => `${item.label} ${item.value}`)
    : [];
  const finRows = evidence?.fundamentals
    ? evidence.fundamentals.details
        .filter((item) => /실적|재무상태|현금흐름|최근 분기|밸류에이션 지표|서버 평가/u.test(item.label))
        .slice(0, 5)
        .map((item) => ({ label: item.label, value: item.value }))
    : [];

  return (
    <section className="lab-mini-card" data-testid={`lab-mini-card-${row.ticker}`}>
      <div className="lab-mini-head">
        <strong>{row.name}</strong>
        <span className="lab-compare-sub">{row.ticker}</span>
        <span className="lab-mini-meta">{row.side} · {row.score}점 · {row.change}</span>
        <button type="button" className="lab-mini-close" data-testid="lab-mini-close" onClick={onClose}>닫기 ✕</button>
      </div>
      {loading ? <p className="lab-mini-loading">차트·재무 자료를 불러오는 중입니다…</p> : null}
      {!loading && evidence ? (
        <>
          {evidence.chart ? (
            <MiniBlock title="차트" testId="lab-mini-chart" status={evidence.chart.status} metrics={chartMetrics} rows={chartRows} />
          ) : (
            <p className="lab-mini-missing">차트 자료를 확인하지 못했습니다.</p>
          )}
          {evidence.fundamentals ? (
            <MiniBlock title="재무·밸류에이션" testId="lab-mini-financials" status={evidence.fundamentals.status} metrics={finMetrics} rows={finRows} />
          ) : (
            <p className="lab-mini-missing">재무 자료를 확인하지 못했습니다.</p>
          )}
        </>
      ) : null}
      {!loading && !evidence ? <p className="lab-mini-missing">자료를 불러오지 못했습니다. 잠시 후 다시 눌러 주세요.</p> : null}
    </section>
  );
}

function ReportCard({ report, deskLabel, lane }: { report: LabReport; deskLabel: string; lane: LabLane }) {
  const [miniRow, setMiniRow] = useState<LabComparisonRow | null>(null);
  const canMiniCard = lane === 'KR' || lane === 'US';
  const marketSections = report.sections.filter((section) => section.title === '시장 상황');
  const otherSections = report.sections.filter((section) => section.title !== '시장 상황');
  return (
    <article className="lab-report" data-testid="lab-report">
      <p className="lab-report-kicker">리포터 보고서 · {deskLabel}</p>
      <h2 className="lab-report-headline">{report.headline}</h2>
      <p className="lab-report-lead">{report.lead}</p>

      {/* 데스크 내용은 칸칸이 나누지 않고 이 한 지면 안에 위에서 아래로 모아 보여 준다. */}
      <ReportSummary lines={report.summary} />

      {marketSections.length ? (
        <div className="lab-report-flow lab-report-flow-market">
          {marketSections.map((section, index) => <SectionCard key={section.title} section={section} index={index} />)}
        </div>
      ) : null}

      {report.stocks.length ? (
        <>
          <h3 className="lab-part-title">◆ 종목별 리포트</h3>
          <div className="lab-stock-list">
            {report.stocks.map((card) => <StockCard key={card.key} card={card} />)}
          </div>
        </>
      ) : null}

      {report.comparison.length ? (
        <>
          <h3 className="lab-part-title">◆ 관찰 후보 비교 ({report.comparison.length}종목)</h3>
          {canMiniCard ? <p className="lab-compare-hint">종목 이름을 누르면 그 종목의 차트·재무 미니 카드가 열립니다.</p> : null}
          <div className="lab-compare-wrap">
            <table className="lab-compare" data-testid="lab-compare-table">
              <thead>
                <tr><th>종목</th><th>방향·점수</th><th>등락</th><th>이유</th><th>위험</th></tr>
              </thead>
              <tbody>
                {report.comparison.map((row) => {
                  const rowKey = `${row.ticker}-${row.side}-${row.score}`;
                  const active = miniRow != null && `${miniRow.ticker}-${miniRow.side}-${miniRow.score}` === rowKey;
                  return (
                    <tr key={rowKey} data-active={active}>
                      <td>
                        {canMiniCard ? (
                          <button
                            type="button"
                            className="lab-compare-pick"
                            data-testid={`lab-compare-pick-${row.ticker}`}
                            data-active={active}
                            onClick={() => setMiniRow((prev) => (prev != null && `${prev.ticker}-${prev.side}-${prev.score}` === rowKey ? null : row))}
                          >
                            <strong>{row.name}</strong>
                          </button>
                        ) : (
                          <strong>{row.name}</strong>
                        )}
                        <br /><span className="lab-compare-sub">{row.ticker}</span>
                      </td>
                      <td>{row.side} {row.score}</td>
                      <td>{row.change}</td>
                      <td>{row.reason}</td>
                      <td>{row.risk}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {canMiniCard && miniRow ? (
            <WatchMiniCard
              key={`${miniRow.ticker}-${miniRow.side}-${miniRow.score}`}
              row={miniRow}
              lane={lane}
              onClose={() => setMiniRow(null)}
            />
          ) : null}
          {report.comparisonNote ? <p className="lab-stock-note">참고: {report.comparisonNote}</p> : null}
        </>
      ) : null}

      {otherSections.length ? (
        <div className="lab-report-flow">
          {otherSections.map((section, index) => <SectionCard key={section.title} section={section} index={index + marketSections.length} />)}
        </div>
      ) : null}

      <div className="lab-report-footer">
        {report.footer.map((line) => <p key={line}>{line}</p>)}
        <p>{report.disclaimer}</p>
      </div>
    </article>
  );
}

export function ResearchLab() {
  const [lane, setLane] = useState<LabLane>('KR');
  const [summaries, setSummaries] = useState<Partial<Record<LabLane, DeptState>>>({});
  const [runs, setRuns] = useState<Partial<Record<LabLane, LaneRun>>>({});
  const [live, setLive] = useState<{ lane: LabLane; findings: LabFinding[] } | null>(null);
  const [running, setRunning] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [deskCharacter, setDeskCharacter] = useState<DeskCharacterKey | null>(null);
  const [modalOpen, setModalOpen] = useState(false);

  // 데스크 팝업은 ESC로도 닫힌다.
  useEffect(() => {
    if (!deskCharacter) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setDeskCharacter(null);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [deskCharacter]);
  const tokenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const runLane = useCallback(async (targetLane: LabLane, fresh: boolean) => {
    const token = tokenRef.current + 1;
    tokenRef.current = token;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLane(targetLane);
    setRunning(true);
    setErrorText(null);
    setLive({ lane: targetLane, findings: [] });
    setModalOpen(true);
    if (fresh) {
      clearDeptCache();
      setRuns((prev) => {
        const next = { ...prev };
        delete next[targetLane];
        return next;
      });
    }
    try {
      const [sharedNext, laneNext] = await Promise.all([
        loadShared(controller.signal),
        loadLanePayload(targetLane, controller.signal),
      ]);
      if (token !== tokenRef.current) return;
      setSummaries((prev) => ({ ...prev, [targetLane]: laneNext.laneState }));
      const data: LabLaneData = { ...sharedNext, ...laneNext };
      const report = buildLaneReport(targetLane, data);
      const findings = buildLaneFindings(targetLane, data, report);
      for (let index = 0; index < findings.length; index += 1) {
        if (token !== tokenRef.current) return;
        setLive({ lane: targetLane, findings: findings.slice(0, index + 1) });
        await sleep(index === findings.length - 1 ? 220 : 340);
      }
      if (token !== tokenRef.current) return;
      setRuns((prev) => ({ ...prev, [targetLane]: { findings, report } }));
      setRunning(false);
    } catch {
      if (token !== tokenRef.current) return;
      setErrorText('분석 자료를 불러오지 못했습니다. 잠시 후 부서 책상을 다시 눌러 주세요.');
      setRunning(false);
    }
  }, []);

  // 첫 진입에는 자동으로 취재하지 않는다 — 부서(방)를 누르면 팝업이 열리며 취재를 시작한다.
  useEffect(() => () => {
    tokenRef.current += 1;
    abortRef.current?.abort();
  }, []);

  // 사무실 4개 방 말풍선용 — 각 시장의 1순위 후보를 미리 읽어 둔다(같은 요청은 readJson 이 병합한다).
  // 한 시장이 늦거나 실패해도 나머지 방 말풍선은 먼저 채운다.
  useEffect(() => {
    const controller = new AbortController();
    const rooms: Array<[LabLane, 'kr' | 'us' | 'spot' | 'futures']> = [['KR', 'kr'], ['US', 'us'], ['SPOT', 'spot'], ['FUTURES', 'futures']];
    for (const [key, roomId] of rooms) {
      void loadDept(roomId, controller.signal)
        .then((state) => { if (!controller.signal.aborted) setSummaries((prev) => ({ ...prev, [key]: state })); })
        .catch(() => {});
    }
    return () => controller.abort();
  }, []);

  const selectLane = useCallback((next: LabLane) => {
    if (next === lane) {
      if (runs[next]) {
        setModalOpen(true);
        return;
      }
      if (!running) void runLane(next, false);
      else setModalOpen(true);
      return;
    }
    if (runs[next]) {
      tokenRef.current += 1;
      abortRef.current?.abort();
      setLane(next);
      setRunning(false);
      setLive(null);
      setErrorText(null);
      setModalOpen(true);
      return;
    }
    void runLane(next, false);
  }, [lane, runs, running, runLane]);

  const config = laneConfig(lane);
  const currentRun = runs[lane] ?? null;
  const isLive = running && live?.lane === lane;
  const findings = isLive ? live.findings : currentRun?.findings ?? [];
  const report = isLive ? null : currentRun?.report ?? null;

  return (
    <div className="lab-shell" data-testid="research-lab">
      <div className="lab-body">
        <div className="lab-left">
          {/* 하나의 오픈 오피스 — 벽·바닥·소품은 공용, 그 안에 4개 부서 책상 */}
          <div className="lab-office" data-testid="lab-office">
            <div className="lab-office-stage">
              <div className="lab-office-wall" aria-hidden="true">
                <span className="office-window" />
                <span className="office-window office-window-2" />
                <span className="office-board"><i /><i /><i /></span>
                <span className="office-clock" />
                <span className="office-poster"><b /><i /></span>
                <span className="office-lamp" />
                <span className="office-lamp office-lamp-2" />
              </div>
              <div className="lab-rooms" aria-label="4개 부서 책상">
                {LAB_LANES.map((item) => {
                  const active = item.key === lane;
                  const busy = active && running;
                  const roomSummary = summaries[item.key];
                  const bubble = busy ? '분석 중…' : roomSummary?.status ?? '확인 중…';
                  const bubbleTone = roomSummary?.tone ?? 'idle';
                  const people = [item.head, ...item.staff];
                  return (
                    <button
                      key={item.key}
                      type="button"
                      aria-pressed={active}
                      data-testid={`lab-room-${item.key}`}
                      data-active={active}
                      className="lab-room"
                      onClick={() => selectLane(item.key)}
                      style={{ ...({ '--lab-accent': item.accent } as CSSProperties) }}
                    >
                      <span className="lab-room-bubble" style={{ borderColor: toneColour(bubbleTone) }}>{bubble}</span>
                      <span className="lab-room-desk" aria-hidden="true"><i /></span>
                      <span className="lab-room-rug" aria-hidden="true" />
                      <span className="lab-room-people">
                        {people.map((person, index) => {
                          const sprite = SPRITES[person.sprite];
                          return (
                            <span key={`${item.key}-${person.tag}-${index}`} style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center' }}>
                              <PixelSprite
                                rows={sprite.rows}
                                palette={sprite.palette}
                                scale={index === 0 ? 3 : 2}
                                label={`${item.label} ${person.tag} 캐릭터`}
                              />
                              <span className="lab-room-tag">{person.tag}</span>
                            </span>
                          );
                        })}
                      </span>
                      <span className="lab-room-title" style={{ color: active ? item.accent : PIXEL.text }}>
                        ◆ {item.label} 데스크 ◆
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="lab-office-floor" aria-hidden="true">
                <span className="office-plant" />
                <span className="office-plant office-plant-2" />
                <span className="office-cooler" />
                <span className="office-cabinet" />
                <span className="office-shelf"><b /><b /><b /><b /></span>
                <span className="office-table" />
                <span className="office-plant office-plant-side" />
                <span className="office-plant office-plant-side-2" />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 4개 시장 사무실 아래: 관찰 데스크 → AI 데스크 (초보자용, 기본은 한 줄 요약) */}
      {/* 관찰·AI 데스크 캐릭터 — 누르면 그 데스크 정보가 펼쳐진다 */}
      <div className="lab-desk-characters" data-testid="lab-desk-characters" aria-label="관찰·AI 데스크 캐릭터">
        {DESK_CHARACTERS.map((item) => {
          const active = deskCharacter === item.key;
          const sprite = SPRITES[item.sprite];
          return (
            <button
              key={item.key}
              type="button"
              aria-pressed={active}
              data-testid={`lab-desk-${item.key}`}
              data-active={active}
              className="lab-room lab-desk-character"
              onClick={() => setDeskCharacter(item.key)}
              style={{ ...({ '--lab-accent': item.accent } as CSSProperties) }}
            >
              <span className="lab-room-people">
                <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center' }}>
                  <PixelSprite rows={sprite.rows} palette={sprite.palette} scale={3} label={`${item.label} 캐릭터`} />
                  <span className="lab-room-tag">{item.tag}</span>
                </span>
              </span>
              <span className="lab-room-title" style={{ color: active ? item.accent : PIXEL.text }}>◆ {item.label} 캐릭터 ◆</span>
            </button>
          );
        })}
      </div>

      {/* 캐릭터를 누르면 중앙 팝업으로 그 데스크 내용이 뜬다(아래 패널은 두지 않는다). */}
      {deskCharacter ? (() => {
        const activeItem = DESK_CHARACTERS.find((item) => item.key === deskCharacter) ?? DESK_CHARACTERS[0];
        return (
          <div
            className="lab-modal-backdrop"
            data-testid="lab-desk-modal-backdrop"
            onClick={(event) => { if (event.target === event.currentTarget) setDeskCharacter(null); }}
          >
            <div
              className="lab-modal"
              role="dialog"
              aria-modal="true"
              aria-label={activeItem.tag}
              data-testid="lab-desk-modal"
              style={{ width: 'min(860px, 100%)' }}
            >
              <div className="lab-modal-head">
                <span style={{ fontFamily: PIXEL_SANS, fontSize: 13, fontWeight: 700, color: PIXEL.text }}>{activeItem.tag}</span>
                <span style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>연구 기록 요약 · 주문 권한 없음</span>
                <button
                  type="button"
                  className="lab-modal-close"
                  data-testid="lab-desk-modal-close"
                  onClick={() => setDeskCharacter(null)}
                >
                  닫기 ✕
                </button>
              </div>
              <div className="lab-modal-body">
                {deskCharacter === 'observer' ? (
                  <ResearchForwardObserverDeskPanel
                    open
                    onOpenChange={(next) => { if (!next) setDeskCharacter(null); }}
                  />
                ) : (
                  <ResearchAiDeskPanel
                    open
                    onOpenChange={(next) => { if (!next) setDeskCharacter(null); }}
                  />
                )}
              </div>
            </div>
          </div>
        );
      })() : null}

      {modalOpen ? (
        <div
          className="lab-modal-backdrop"
          data-testid="lab-report-modal"
          onClick={(event) => { if (event.target === event.currentTarget) setModalOpen(false); }}
        >
          <div className={`lab-modal${isLive ? ' lab-modal-live' : ''}`} role="dialog" aria-modal="true" aria-label={`${config.label} 리포터 보고서`}>
            <div className="lab-modal-head">
              <span style={{ fontFamily: PIXEL_SANS, fontSize: 13, fontWeight: 700, color: PIXEL.text }}>
                {isLive ? `${config.label} 분석 중…` : `${config.label} 리포터 보고서`}
              </span>
              <span style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>
                {isLive ? '취재 과정 진행 중' : '핵심 요약 · 종목별 리포트 · 공시·뉴스 원문 링크'}
              </span>
              <button
                type="button"
                className="lab-modal-close"
                data-testid="lab-modal-close"
                onClick={() => setModalOpen(false)}
              >
                닫기 ✕
              </button>
            </div>
            <div className="lab-modal-body">
              {errorText ? (
                <p style={{ margin: '0 0 6px', border: `1px solid ${PIXEL.red}`, background: PIXEL.panel, padding: '6px 8px', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.red }}>
                  {errorText}
                </p>
              ) : null}

              {isLive ? (
                <div className="lab-progress" data-testid="lab-live">
                  <div className="lab-progress-head">
                    <span className="lab-spinner" aria-hidden="true" />
                    <span>{config.desk} 취재 중 — {findings.length}단계 확인</span>
                  </div>
                  <FindingsList findings={findings} live />
                </div>
              ) : null}

              {report && !isLive ? (
                <>
                  <details className="lab-modal-process" open={false}>
                    <summary>취재 과정 {currentRun?.findings.length ?? 0}단계 — 펼쳐 보기</summary>
                    <div style={{ marginTop: 4 }}>
                      <FindingsList findings={currentRun?.findings ?? []} live={false} />
                    </div>
                  </details>
                  <ReportCard report={report} deskLabel={config.desk} lane={lane} />
                </>
              ) : null}

              {!report && !isLive && !errorText ? (
                <p style={{ margin: 0, border: `1px solid ${PIXEL.lineSoft}`, background: PIXEL.panel, padding: '8px', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
                  잠시만 기다려 주세요. 취재를 준비하고 있습니다.
                </p>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default ResearchLab;
