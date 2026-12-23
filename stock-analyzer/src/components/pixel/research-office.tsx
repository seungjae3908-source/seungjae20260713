/**
 * 연구실 — 픽셀 연구실 장면.
 *
 * 실제 연구실처럼 보이도록 벽·천장 조명·타일 바닥·실험 벤치·유리 파티션·화이트보드·
 * 시약 선반·현미경·서버랙을 픽셀 블록으로 그린다. 캐릭터는 벤치 앞에서 좌우로 걸으며 일한다.
 *
 * 규칙:
 * - 말풍선은 (1) 실제 응답이 있으면 그 값을, (2) 없으면 작업 문구를 쓴다 — 값을 지어내지 않는다.
 * - 움직임은 CSS 애니메이션만 쓴다(렌더 루프 없음). prefers-reduced-motion 이면 멈춘다.
 * - 이 화면은 주문을 내지 않는다.
 */
import { useEffect, useMemo, useState } from 'react';
import { DEPARTMENTS, PIXEL, PIXEL_MONO, PIXEL_SANS, toneColour, type RoomId } from '@/lib/pixel-floor';
import { SPRITES, SPRITE_ACCENT, type SpriteKey } from './sprites';
import { PixelSprite } from './ui';

type DeskLive = { text: string; tone: 'ok' | 'warn' | 'error' | 'idle' };

/** 실험 벤치 배치 — 2줄 벤치에 7명이 나눠 앉는다(비율 좌표). */
const LAYOUT: Record<RoomId, { left: string; top: string; walk: number; delay: number }> = {
  market:     { left: '2%',  top: '8%',  walk: 58, delay: 0 },
  kr:         { left: '26%', top: '8%',  walk: 54, delay: 1.6 },
  us:         { left: '50%', top: '8%',  walk: 56, delay: 3.1 },
  spot:       { left: '73%', top: '8%',  walk: 52, delay: 2.2 },
  futures:    { left: '2%',  top: '30%', walk: 58, delay: 0.9 },
  chartA:     { left: '26%', top: '30%', walk: 56, delay: 2.4 },
  disclosure: { left: '50%', top: '30%', walk: 54, delay: 1.1 },
  news:       { left: '73%', top: '30%', walk: 52, delay: 3.4 },
  research:   { left: '2%',  top: '52%', walk: 56, delay: 1.2 },
  strategy:   { left: '26%', top: '52%', walk: 56, delay: 3.6 },
  ml:         { left: '50%', top: '52%', walk: 52, delay: 2.6 },
  risk:       { left: '73%', top: '52%', walk: 54, delay: 1.9 },
  events:     { left: '16%', top: '74%', walk: 62, delay: 2.5 },
  quality:    { left: '58%', top: '74%', walk: 58, delay: 1.1 },
};

const LAB = {
  wall: '#edf2f9',
  wallLine: '#d9e2ee',
  floorA: '#e1e9f3',
  floorB: '#d3dded',
  benchTop: '#4d5b73',
  benchEdge: '#37425a',
  benchLeg: '#8b98ae',
  glass: 'rgba(150, 196, 240, 0.28)',
  glassEdge: '#b6cde8',
  wood: '#e7d9bd',
  paper: '#fbfcfe',
  steel: '#b9c4d6',
};

function Monitor({ accent, busy }: { accent: string; busy: boolean }) {
  return (
    <div
      aria-hidden
      style={{ width: 26, height: 18, background: '#26313f', border: `1px solid ${LAB.benchEdge}`, padding: 2 }}
    >
      <span
        className={busy ? 'px-screen' : undefined}
        style={{ display: 'block', width: '100%', height: '100%', background: accent, opacity: busy ? 0.85 : 0.35 }}
      />
    </div>
  );
}

/** 실험 벤치 한 칸 — 상판 + 다리 + 유리 기구 + 모니터. */
function Bench({ accent, busy, wide }: { accent: string; busy: boolean; wide?: boolean }) {
  return (
    <div aria-hidden style={{ position: 'relative', width: wide ? 150 : 118, height: 46 }}>
      {/* 상판 */}
      <div style={{ position: 'absolute', inset: '8px 0 auto 0', height: 10, background: LAB.benchTop, border: `1px solid ${LAB.benchEdge}`, borderBottom: 'none' }} />
      {/* 다리 */}
      <div style={{ position: 'absolute', left: 6, top: 18, width: 5, height: 26, background: LAB.benchLeg }} />
      <div style={{ position: 'absolute', right: 6, top: 18, width: 5, height: 26, background: LAB.benchLeg }} />
      {/* 상판 위 기구 */}
      <div style={{ position: 'absolute', left: 14, top: 0, display: 'flex', alignItems: 'flex-end', gap: 3 }}>
        <span style={{ width: 8, height: 10, background: LAB.glass, border: `1px solid ${LAB.glassEdge}`, borderTop: 'none' }} />
        <span style={{ width: 6, height: 14, background: accent, opacity: 0.35, border: `1px solid ${LAB.glassEdge}` }} />
        <span style={{ width: 10, height: 6, background: LAB.steel, border: `1px solid ${LAB.benchEdge}` }} />
      </div>
      {/* 모니터 */}
      <div style={{ position: 'absolute', right: 12, top: -6 }}>
        <Monitor accent={accent} busy={busy} />
      </div>
    </div>
  );
}

/** 벽면 화이트보드 — 수식·메모. 실제 수치가 아니라 형식만 흉내 낸 그림이다. */
function Whiteboard() {
  return (
    <div
      aria-hidden
      className="px-lab-prop"
      style={{
        position: 'absolute', left: '39%', top: '1%', width: 210, height: 64,
        background: LAB.paper, border: `2px solid ${LAB.steel}`, padding: '6px 8px',
        display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4,
      }}
    >
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <span
          key={i}
          style={{ height: 6, background: i % 3 === 0 ? PIXEL.blue : i % 3 === 1 ? PIXEL.green : LAB.wallLine, opacity: 0.6 }}
        />
      ))}
      <span style={{ gridColumn: 'span 3', height: 26, background: LAB.wallLine, opacity: 0.5 }} />
    </div>
  );
}

export function ResearchOffice({
  live,
  selected,
  onSelect,
}: {
  live?: Partial<Record<RoomId, DeskLive>>;
  /** 현황판에서 지금 보고 있는 에이전트 — 캐릭터에 표시가 남는다. */
  selected?: RoomId | null;
  onSelect?: (id: RoomId) => void;
}) {
  const [tick, setTick] = useState(0); // eslint-disable-line @typescript-eslint/no-unused-vars

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), 4200);
    return () => window.clearInterval(timer);
  }, []);

  const desks = useMemo(() => DEPARTMENTS.map((dept) => {
    const state = live?.[dept.id];
    // 응답이 없으면 작업 문구를 돌리지 않는다. 그 문구는 '일하는 중'처럼 보여
    // 실제 연결 여부를 가렸다(2026-12-13 대표 지적). 연결되지 않았으면 그대로 말한다.
    const phrase = state?.text ?? '연결 안 됨';
    return { dept, state, phrase };
  }), [live, tick]);

  return (
    <section
      data-testid="research-office"
      style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, display: 'flex', flexDirection: 'column', minWidth: 0, boxShadow: '0 2px 0 0 ' + PIXEL.lineSoft }}
    >
      <div
        className="px-lab"
        role="tablist"
        aria-label="연구실 에이전트 자리"
        style={{
          position: 'relative',
          minHeight: 1040,
          background: `linear-gradient(180deg, ${LAB.wall} 0%, ${LAB.wall} 22%, ${LAB.floorA} 22%, ${LAB.floorA} 100%)`,
          backgroundImage: [
            `repeating-linear-gradient(90deg, ${LAB.wall} 0 1px, transparent 1px 34px)`,
            `repeating-linear-gradient(0deg, ${LAB.floorB} 0 1px, transparent 1px 34px)`,
            `linear-gradient(180deg, ${LAB.wall} 0%, ${LAB.wall} 20%, ${LAB.floorA} 20%, ${LAB.floorB} 100%)`,
          ].join(', '),
          overflow: 'hidden',
        }}
      >
        {/* 천장 조명 3개 */}
        {[18, 48, 78].map((left) => (
          <div
            key={left}
            aria-hidden
            className="px-lab-prop"
            style={{
              position: 'absolute', left: `${left}%`, top: 6, width: 92, height: 7,
              background: '#fffdf3', border: `1px solid ${LAB.wallLine}`,
              boxShadow: '0 10px 22px rgba(255, 248, 214, 0.9)',
            }}
          />
        ))}

        <Whiteboard />

        {/* 오른쪽 유리 파티션 + 시약 선반 */}
        <div
          aria-hidden
          className="px-lab-prop"
          style={{ position: 'absolute', right: '2%', top: '5%', width: 132, height: 190, background: LAB.glass, border: `2px solid ${LAB.glassEdge}` }}
        >
          {[0, 1, 2].map((row) => (
            <div key={row} style={{ position: 'absolute', left: 4, right: 4, top: 26 + row * 54, height: 4, background: LAB.steel }} />
          ))}
          {[0, 1, 2, 3, 4].map((i) => (
            <span
              key={i}
              style={{
                position: 'absolute', left: 10 + (i % 3) * 34, top: 6 + Math.floor(i / 3) * 54, width: 12, height: 20,
                background: i % 2 === 0 ? PIXEL.blue : PIXEL.green, opacity: 0.4, border: `1px solid ${LAB.glassEdge}`,
              }}
            />
          ))}
        </div>

        {/* 서버랙 (AI 연구) */}
        <div aria-hidden className="px-lab-prop" style={{ position: 'absolute', right: '2%', bottom: 12, width: 74, height: 118, background: '#e9eef7', border: `2px solid ${LAB.steel}`, padding: 5 }}>
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} style={{ height: 12, marginBottom: 4, background: '#ffffff', border: `1px solid ${LAB.wallLine}`, position: 'relative' }}>
              <span className={i % 2 === 0 ? 'px-screen' : undefined} style={{ position: 'absolute', right: 3, top: 3, width: 4, height: 4, background: i % 2 === 0 ? PIXEL.green : PIXEL.blue }} />
            </div>
          ))}
        </div>

        {/* 화분 */}
        <div aria-hidden className="px-lab-prop" style={{ position: 'absolute', left: '1.5%', bottom: 10, width: 34 }}>
          <div style={{ width: 22, height: 16, margin: '0 auto', background: '#8fbf8a', border: `1px solid #6f9e6b` }} />
          <div style={{ width: 26, height: 18, margin: '0 auto', background: '#c98f6b', border: `1px solid #a8734f` }} />
        </div>

        {desks.map(({ dept, state, phrase }) => {
          const sprite = SPRITES[dept.id as SpriteKey];
          const accent = SPRITE_ACCENT[dept.id as SpriteKey];
          const place = LAYOUT[dept.id];
          const busy = state ? state.tone !== 'idle' : true;
          return (
            <button
              key={dept.id}
              type="button"
              role="tab"
              aria-selected={selected === dept.id}
              onClick={() => onSelect?.(dept.id)}
              data-testid={`office-desk-${dept.id}`}
              title={`${dept.agent} — 눌러서 현황 보기`}
              style={{
                position: 'absolute', left: place.left, top: place.top, width: 138,
                display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2,
                padding: '3px 2px 4px', cursor: 'pointer', font: 'inherit', textAlign: 'center',
                background: selected === dept.id ? `${accent}14` : 'transparent',
                border: `1px ${selected === dept.id ? 'solid' : 'dashed'} ${selected === dept.id ? accent : 'transparent'}`,
                boxShadow: selected === dept.id ? `0 0 0 2px ${accent}33` : 'none',
              }}
            >
              <span
                style={{
                  maxWidth: 138,
                  fontFamily: PIXEL_MONO,
                  fontSize: 9.5,
                  lineHeight: 1.4,
                  textAlign: 'center',
                  wordBreak: 'keep-all',
                  padding: '2px 6px',
                  color: PIXEL.text,
                  border: `1px solid ${state ? toneColour(state.tone) : LAB.glassEdge}`,
                  background: LAB.paper,
                  boxShadow: `0 2px 0 0 ${PIXEL.lineSoft}`,
                  display: '-webkit-box',
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: 'vertical',
                  overflow: 'hidden',
                }}
              >
                {phrase}
              </span>

              <div className="px-walker" style={{ ['--walk' as string]: `${place.walk}px`, animationDelay: `${place.delay}s` }}>
                <PixelSprite rows={sprite.rows} palette={sprite.palette} scale={4} label={`${dept.who} 캐릭터`} />
              </div>

              <Bench accent={accent} busy={busy} />

              <span style={{ fontFamily: PIXEL_SANS, fontSize: 10.5, color: selected === dept.id ? accent : PIXEL.text }}>
                {dept.agent}
              </span>
            </button>
          );
        })}
      </div>

    </section>
  );
}

export default ResearchOffice;
