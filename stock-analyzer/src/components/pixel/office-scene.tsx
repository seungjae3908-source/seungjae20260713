/**
 * PIXEL FLOOR — 사무실 장면.
 *
 * 방 4개에 직원이 있고, 말풍선·램프·콘솔 문구는 **서버에서 온 실제 상태**만 쓴다.
 * 상태를 모르면 말풍선에 '확인 불가'라고 쓴다(0 이나 정상으로 꾸미지 않는다).
 */
import type { CSSProperties } from 'react';
import { PIXEL, PIXEL_MONO, PIXEL_SANS, ROOMS, type FloorLine, type RoomId, toneColour } from '@/lib/pixel-floor';
import { SPRITES } from './sprites';
import { PixelChip, PixelPanel, PixelSprite } from './ui';

export type RoomState = { text: string; tone: FloorLine['tone'] };

const FLOOR_TILE = [
  `repeating-linear-gradient(90deg, ${PIXEL.lineSoft} 0 1px, transparent 1px 20px)`,
  `repeating-linear-gradient(0deg, ${PIXEL.lineSoft} 0 1px, transparent 1px 20px)`,
  `linear-gradient(180deg, #12121c 0%, #15151f 100%)`,
].join(', ');

function Window({ accent }: { accent: string }) {
  return (
    <div
      aria-hidden="true"
      style={{
        position: 'absolute',
        top: 12,
        right: 12,
        width: 62,
        height: 34,
        border: `1px solid ${PIXEL.line}`,
        background: '#080b14',
        overflow: 'hidden',
      }}
    >
      <div style={{ position: 'absolute', inset: 0, background: `radial-gradient(circle at 70% 30%, ${accent}33, transparent 60%)` }} />
      <span style={{ position: 'absolute', top: 6, left: 8, width: 2, height: 2, background: PIXEL.text }} />
      <span style={{ position: 'absolute', top: 14, left: 30, width: 2, height: 2, background: PIXEL.textMuted }} />
      <span style={{ position: 'absolute', top: 22, left: 46, width: 2, height: 2, background: PIXEL.text }} />
      <span aria-hidden="true" style={{ position: 'absolute', left: 30, top: 0, bottom: 0, width: 1, background: PIXEL.line }} />
    </div>
  );
}

function Plant() {
  return (
    <div aria-hidden="true" style={{ position: 'absolute', left: 10, top: 44, width: 14, height: 26 }}>
      <div style={{ position: 'absolute', bottom: 0, left: 2, width: 10, height: 8, background: '#4a3220', border: `1px solid ${PIXEL.line}` }} />
      <div style={{ position: 'absolute', bottom: 8, left: 4, width: 6, height: 8, background: PIXEL.green, opacity: 0.7 }} />
      <div style={{ position: 'absolute', bottom: 14, left: 1, width: 5, height: 6, background: PIXEL.green, opacity: 0.5 }} />
      <div style={{ position: 'absolute', bottom: 14, left: 8, width: 5, height: 7, background: PIXEL.green, opacity: 0.6 }} />
    </div>
  );
}

function Lamp({ tone }: { tone: FloorLine['tone'] }) {
  const colour = tone === 'idle' ? PIXEL.goldDim : toneColour(tone);
  const lit = tone !== 'idle';
  return (
    <div aria-hidden="true" style={{ position: 'absolute', right: 16, bottom: 22, width: 16, height: 74 }}>
      <div style={{ position: 'absolute', bottom: 0, left: 2, width: 12, height: 3, background: PIXEL.line }} />
      <div style={{ position: 'absolute', bottom: 3, left: 7, width: 2, height: 52, background: PIXEL.line }} />
      <div
        style={{
          position: 'absolute',
          top: 0,
          left: 1,
          width: 14,
          height: 12,
          background: lit ? colour : PIXEL.panelAlt,
          border: `1px solid ${lit ? colour : PIXEL.line}`,
          boxShadow: lit ? `0 0 18px ${colour}` : 'none',
        }}
      />
      <div style={{ position: 'absolute', top: 12, left: 5, width: 6, height: 2, background: lit ? colour : PIXEL.line, opacity: 0.6 }} />
    </div>
  );
}

function Desk({ accent, busy }: { accent: string; busy: boolean }) {
  return (
    <div aria-hidden="true" style={{ position: 'absolute', left: 108, bottom: 20, width: 78, height: 42 }}>
      {/* 모니터 */}
      <div style={{ position: 'absolute', bottom: 18, left: 6, width: 38, height: 24, background: '#07070d', border: `1px solid ${PIXEL.line}` }}>
        <div style={{ margin: 2, height: 16, background: accent, opacity: busy ? 0.55 : 0.22 }} />
        <div style={{ margin: '0 2px', height: 1, background: '#07070d' }} />
      </div>
      <div style={{ position: 'absolute', bottom: 14, left: 22, width: 6, height: 4, background: PIXEL.line }} />
      {/* 책상 */}
      <div style={{ position: 'absolute', bottom: 8, left: 0, right: 0, height: 6, background: '#3a2a1c', border: `1px solid ${PIXEL.line}` }} />
      <div style={{ position: 'absolute', bottom: 0, left: 6, width: 4, height: 8, background: '#3a2a1c' }} />
      <div style={{ position: 'absolute', bottom: 0, right: 6, width: 4, height: 8, background: '#3a2a1c' }} />
      {/* 서류 더미 */}
      <div style={{ position: 'absolute', bottom: 14, right: 6, width: 14, height: 4, background: PIXEL.textMuted, opacity: 0.35 }} />
    </div>
  );
}

function Room({
  id,
  label,
  who,
  role,
  accent,
  state,
  onOpen,
}: {
  id: RoomId;
  label: string;
  who: string;
  role: string;
  accent: string;
  state: RoomState;
  onOpen: () => void;
}) {
  const sprite = SPRITES[id];
  const busy = state.tone === 'ok' || state.tone === 'warn' || state.tone === 'error';
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${label} — ${who}, ${role}. ${state.text}`}
      style={{
        position: 'relative',
        textAlign: 'left',
        height: '100%',
        minHeight: 196,
        padding: 0,
        border: `1px solid ${PIXEL.line}`,
        background: PIXEL.shell,
        cursor: 'pointer',
        overflow: 'hidden',
        display: 'block',
        width: '100%',
      }}
    >
      <div aria-hidden="true" style={{ position: 'absolute', inset: 0, background: '#1a1a26' }} />
      <div aria-hidden="true" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: '58%', backgroundImage: FLOOR_TILE, borderTop: `1px solid ${PIXEL.line}` }} />
      <div aria-hidden="true" style={{ position: 'absolute', left: 0, right: 0, top: 0, height: 3, background: accent, opacity: 0.5 }} />
      <Window accent={accent} />
      <Plant />

      {/* 방 이름 + 직무 */}
      <div style={{ position: 'absolute', top: 6, left: 8, right: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ fontFamily: PIXEL_SANS, fontSize: 12, color: PIXEL.text, textShadow: '1px 1px 0 #000' }}>{label}</span>
        <span style={{ marginLeft: 'auto', fontFamily: PIXEL_MONO, fontSize: 9, color: PIXEL.textMuted }}>{role}</span>
      </div>

      {/* 직원 + 말풍선 */}
      <div style={{ position: 'absolute', left: 10, bottom: 14, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div
          style={{
            maxWidth: 150,
            padding: '3px 6px',
            background: PIXEL.panelAlt,
            border: `1px solid ${toneColour(state.tone)}`,
            fontFamily: PIXEL_MONO,
            fontSize: 9.5,
            lineHeight: 1.5,
            color: toneColour(state.tone),
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}
        >
          {state.text}
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6 }}>
          <div className={busy ? 'px-bob' : undefined} style={{ filter: busy ? 'drop-shadow(0 0 6px rgba(255,255,255,0.08))' : 'none' }}>
            <PixelSprite rows={sprite.rows} palette={sprite.palette} scale={7} label={`${who} 캐릭터`} />
          </div>
          <span style={{ fontFamily: PIXEL_SANS, fontSize: 11, color: PIXEL.text, paddingBottom: 2 }}>{who}</span>
        </div>
      </div>

      <Desk accent={accent} busy={busy} />
      <Lamp tone={state.tone} />
    </button>
  );
}

export function OfficeScene({
  states,
  onOpenRoom,
}: {
  states: Record<RoomId, RoomState>;
  onOpenRoom: (href: string) => void;
}) {
  return (
    <div
      className="pixel-office-grid grid w-full grid-cols-1 gap-2 sm:grid-cols-2"
      style={{ gridAutoRows: '214px', minHeight: 0, alignContent: 'start' }}
    >
      {ROOMS.map((room) => (
        <Room key={room.id} {...room} state={states[room.id]} onOpen={() => onOpenRoom(room.href)} />
      ))}
    </div>
  );
}

/** AGENT CONSOLE — 실제 상태 줄만 쌓는다. */
export function AgentConsole({ lines, empty, style }: { lines: FloorLine[]; empty: string; style?: CSSProperties }) {
  const label = (id: RoomId) => ROOMS.find((room) => room.id === id)?.who ?? '';
  return (
    <PixelPanel
      title="Agent Console"
      right={<span style={{ fontFamily: PIXEL_MONO, fontSize: 10 }}>{lines.length}줄</span>}
      style={{ minHeight: 0, ...style }}
      bodyStyle={{ padding: 0, minHeight: 0, overflowY: 'auto' }}
    >
      {lines.length === 0 ? (
        <p style={{ margin: 0, padding: '10px 12px', fontFamily: PIXEL_MONO, fontSize: 11, color: PIXEL.textMuted }}>{empty}</p>
      ) : (
        <ul style={{ listStyle: 'none', margin: 0, padding: '6px 0' }}>
          {lines.map((line, index) => (
            <li
              key={`${line.room}-${index}`}
              style={{
                display: 'flex',
                gap: 8,
                alignItems: 'baseline',
                padding: '4px 10px',
                fontFamily: PIXEL_MONO,
                fontSize: 11,
                lineHeight: 1.6,
                color: toneColour(line.tone),
              }}
            >
              <span aria-hidden="true" style={{ color: toneColour(line.tone) }}>▸</span>
              <span style={{ color: PIXEL.textMuted, flexShrink: 0 }}>{label(line.room)}</span>
              <span style={{ minWidth: 0, wordBreak: 'break-word' }}>{line.text}</span>
            </li>
          ))}
        </ul>
      )}
    </PixelPanel>
  );
}

export { PixelChip };
