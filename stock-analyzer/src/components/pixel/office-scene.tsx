/**
 * PIXEL FLOOR — 사무실 장면.
 *
 * 방을 칸칸이 나눈 박스가 아니라 **한 층짜리 평면도 하나**다. 부서는 그 안의 구역이고,
 * 벽·바닥·조명이 한 장면으로 이어진다. 구역 경계는 반벽(얇은 선)으로만 표시한다.
 *
 * 상태 규칙: 말풍선·램프·콘솔은 서버 응답만 쓴다. 모르면 '확인 불가'.
 */
import type { CSSProperties } from 'react';
import { DEPARTMENTS, PIXEL, PIXEL_MONO, PIXEL_SANS, type FloorLine, type RoomId, toneColour } from '@/lib/pixel-floor';
import { SPRITES } from './sprites';
import { PixelPanel, PixelSprite } from './ui';

export type RoomState = { text: string; tone: FloorLine['tone'] };

const FLOOR_TILE = [
  `repeating-linear-gradient(90deg, ${PIXEL.lineSoft} 0 1px, transparent 1px 22px)`,
  `repeating-linear-gradient(0deg, ${PIXEL.lineSoft} 0 1px, transparent 1px 22px)`,
  `linear-gradient(180deg, #14141f 0%, #101019 100%)`,
].join(', ');

function Monitor({ accent, busy, big = false }: { accent: string; busy: boolean; big?: boolean }) {
  return (
    <div aria-hidden="true" style={{ position: 'relative', width: big ? 52 : 38, height: big ? 30 : 22, background: '#07070d', border: `1px solid ${PIXEL.line}` }}>
      <div style={{ margin: 2, height: big ? 22 : 14, background: accent, opacity: busy ? 0.55 : 0.2 }} />
    </div>
  );
}

function Desk({ accent, busy, variant }: { accent: string; busy: boolean; variant: 'desk' | 'rack' | 'shelf' }) {
  if (variant === 'rack') {
    return (
      <div aria-hidden="true" style={{ position: 'relative', width: 54, height: 46, display: 'flex', flexDirection: 'column', gap: 2 }}>
        {[0, 1, 2].map((row) => (
          <div key={row} style={{ flex: 1, border: `1px solid ${PIXEL.line}`, background: '#12121a', display: 'flex', alignItems: 'center', gap: 3, paddingLeft: 3 }}>
            <span style={{ width: 3, height: 3, background: row === 0 && busy ? PIXEL.green : PIXEL.goldDim }} />
            <span style={{ flex: 1, height: 2, background: PIXEL.line }} />
          </div>
        ))}
      </div>
    );
  }
  if (variant === 'shelf') {
    return (
      <div aria-hidden="true" style={{ position: 'relative', width: 46, height: 40, border: `1px solid ${PIXEL.line}`, background: '#161620', display: 'flex', flexDirection: 'column', justifyContent: 'space-evenly', padding: '2px 3px' }}>
        {[0, 1, 2].map((row) => (
          <div key={row} style={{ display: 'flex', gap: 2 }}>
            <span style={{ width: 5, height: 7, background: accent, opacity: 0.5 }} />
            <span style={{ width: 5, height: 7, background: PIXEL.textMuted, opacity: 0.35 }} />
            <span style={{ width: 5, height: 7, background: accent, opacity: 0.3 }} />
            <span style={{ width: 5, height: 7, background: PIXEL.textMuted, opacity: 0.25 }} />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div aria-hidden="true" style={{ position: 'relative', width: 72, height: 40 }}>
      <div style={{ position: 'absolute', top: 0, left: 4 }}><Monitor accent={accent} busy={busy} /></div>
      <div style={{ position: 'absolute', top: 22, left: 20, width: 5, height: 4, background: PIXEL.line }} />
      <div style={{ position: 'absolute', bottom: 6, left: 0, right: 0, height: 5, background: '#3a2a1c', border: `1px solid ${PIXEL.line}` }} />
      <div style={{ position: 'absolute', bottom: 0, left: 6, width: 3, height: 6, background: '#3a2a1c' }} />
      <div style={{ position: 'absolute', bottom: 0, right: 6, width: 3, height: 6, background: '#3a2a1c' }} />
    </div>
  );
}

function Zone({
  id,
  label,
  who,
  role,
  accent,
  state,
  last,
  onOpen,
}: {
  id: RoomId;
  label: string;
  who: string;
  role: string;
  accent: string;
  state: RoomState;
  last: boolean;
  onOpen: () => void;
}) {
  const sprite = SPRITES[id];
  const busy = state.tone === 'ok' || state.tone === 'warn' || state.tone === 'error';
  const variant = id === 'auto' ? 'rack' : id === 'record' ? 'shelf' : 'desk';
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${label} — ${who}, ${role}. ${state.text}`}
      className="pixel-zone"
      style={{
        position: 'relative',
        textAlign: 'left',
        padding: 0,
        background: 'transparent',
        border: 'none',
        borderRight: last ? 'none' : `1px dashed ${PIXEL.line}`,
        borderBottom: `1px dashed ${PIXEL.line}`,
        cursor: 'pointer',
        display: 'block',
        width: '100%',
      }}
    >
      {/* 구역 표시 — 바닥에 붙은 이름표 */}
      <div style={{ position: 'absolute', top: 6, left: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ width: 6, height: 6, background: accent }} aria-hidden="true" />
        <span style={{ fontFamily: PIXEL_SANS, fontSize: 12, color: PIXEL.text }}>{label}</span>
        <span style={{ fontFamily: PIXEL_MONO, fontSize: 9, color: PIXEL.textMuted }}>{role}</span>
      </div>

      {/* 직원 — 구역 가운데에 세운다 */}
      <div style={{ position: 'absolute', left: 0, right: 0, bottom: 10, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, pointerEvents: 'none' }}>
        <span
          style={{
            maxWidth: 168,
            fontFamily: PIXEL_MONO,
            fontSize: 9.5,
            lineHeight: 1.5,
            textAlign: 'center',
            color: toneColour(state.tone),
            border: `1px solid ${toneColour(state.tone)}`,
            background: PIXEL.panel,
            padding: '2px 6px',
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}
        >
          {state.text}
        </span>
        <div className={busy ? 'px-bob' : undefined}>
          <PixelSprite rows={sprite.rows} palette={sprite.palette} scale={6} label={`${who} 캐릭터`} />
        </div>
        <span style={{ fontFamily: PIXEL_SANS, fontSize: 11, color: PIXEL.text }}>{who}</span>
      </div>

      {/* 가구 */}
      <div style={{ position: 'absolute', right: 12, bottom: 12, opacity: 0.95 }}>
        <Desk accent={accent} busy={busy} variant={variant} />
      </div>
      <Lamp tone={state.tone} />
    </button>
  );
}

function Lamp({ tone }: { tone: FloorLine['tone'] }) {
  const colour = tone === 'idle' ? PIXEL.goldDim : toneColour(tone);
  const lit = tone !== 'idle';
  return (
    <div aria-hidden="true" style={{ position: 'absolute', right: 4, bottom: 34, width: 6, height: 44 }}>
      <div style={{ position: 'absolute', bottom: 0, left: 1, width: 4, height: 2, background: PIXEL.line }} />
      <div style={{ position: 'absolute', bottom: 2, left: 2, width: 1, height: 32, background: PIXEL.line }} />
      <div style={{ position: 'absolute', top: 0, left: 0, width: 6, height: 8, background: lit ? colour : PIXEL.panelAlt, border: `1px solid ${lit ? colour : PIXEL.line}`, boxShadow: lit ? `0 0 10px ${colour}` : 'none' }} />
    </div>
  );
}

/** 전광판 — 오늘 상태 한 줄. */
function Bulletin({ text, tone }: { text: string; tone: FloorLine['tone'] }) {
  return (
    <div
      aria-live="polite"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '5px 10px',
        borderBottom: `1px solid ${PIXEL.line}`,
        background: '#0b0b13',
        fontFamily: PIXEL_MONO,
        fontSize: 10.5,
        color: toneColour(tone),
        minHeight: 26,
        overflow: 'hidden',
      }}
    >
      <span className={tone === 'ok' ? 'px-blink' : undefined} aria-hidden="true">●</span>
      <span style={{ color: PIXEL.gold }}>전광판</span>
      <span style={{ color: PIXEL.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{text}</span>
    </div>
  );
}

/**
 * 한 층짜리 사무실. 바깥 테두리 하나, 그 안에 6개 부서 구역 + 로비(콘솔).
 * 좁은 화면에서는 같은 바닥이 세로로 이어지고, 넓은 화면에서는 3열로 펼쳐진다.
 */
export function OfficeFloor({
  states,
  bulletin,
  onOpenRoom,
  consoleLines,
  consoleEmpty,
  showConsole = true,
}: {
  states: Record<RoomId, RoomState>;
  bulletin: { text: string; tone: FloorLine['tone'] };
  onOpenRoom: (href: string) => void;
  consoleLines: FloorLine[];
  consoleEmpty: string;
  /** 연구소 탭에서는 콘솔을 차트 분석 아래로 내리므로 평면도 안 콘솔을 끈다. */
  showConsole?: boolean;
}) {
  return (
    <div style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <Bulletin text={bulletin.text} tone={bulletin.tone} />
      <div className="pixel-floor-plan px-scanlines" style={{ backgroundImage: FLOOR_TILE }}>
        {DEPARTMENTS.map((zone, index) => (
          <Zone
            key={zone.id}
            {...zone}
            state={states[zone.id]}
            last={index % 3 === 2}
            onOpen={() => onOpenRoom(zone.href)}
          />
        ))}
      </div>
      {showConsole ? (
        <div style={{ borderTop: `2px solid ${PIXEL.line}`, padding: 8, background: PIXEL.bg }}>
          <AgentConsole lines={consoleLines} empty={consoleEmpty} />
        </div>
      ) : null}
    </div>
  );
}

/** AGENT CONSOLE — 실제 상태 줄만 쌓는다. */
export function AgentConsole({ lines, empty, style }: { lines: FloorLine[]; empty: string; style?: CSSProperties }) {
  const label = (id: RoomId) => DEPARTMENTS.find((room) => room.id === id)?.who ?? '';
  return (
    <PixelPanel
      title="Agent Console"
      right={<span style={{ fontFamily: PIXEL_MONO, fontSize: 10 }}>{lines.length}줄</span>}
      style={{ minHeight: 0, ...style }}
      bodyStyle={{ padding: 0, minHeight: 0, maxHeight: 180, overflowY: 'auto' }}
    >
      {lines.length === 0 ? (
        <p style={{ margin: 0, padding: '10px 12px', fontFamily: PIXEL_MONO, fontSize: 11, color: PIXEL.textMuted }}>{empty}</p>
      ) : (
        <ul style={{ listStyle: 'none', margin: 0, padding: '6px 0' }}>
          {lines.map((line, index) => (
            <li
              key={`${line.room}-${index}`}
              style={{ display: 'flex', gap: 8, alignItems: 'baseline', padding: '4px 10px', fontFamily: PIXEL_MONO, fontSize: 11, lineHeight: 1.6, color: toneColour(line.tone) }}
            >
              <span aria-hidden="true">▸</span>
              <span style={{ color: PIXEL.textMuted, flexShrink: 0 }}>{label(line.room)}</span>
              <span style={{ minWidth: 0, wordBreak: 'break-word' }}>{line.text}</span>
            </li>
          ))}
        </ul>
      )}
    </PixelPanel>
  );
}
