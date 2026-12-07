/**
 * 개발 전용 — `/__floor-preview`. 로그인·권한 없이 PIXEL FLOOR 배치만 확인한다.
 * 프로덕션 번들에는 라우트가 없다(import.meta.env.DEV).
 */
import { useState } from 'react';
import FloorPage from '@/pages/floor';
import { PIXEL_MONO } from '@/lib/pixel-floor';

export default function FloorPreviewPage() {
  const [tab, setTab] = useState<'office' | 'trading'>('office');
  return (
    <div style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ padding: '4px 8px', background: '#221a05', color: '#d5a72b', fontFamily: PIXEL_MONO, fontSize: 11 }}>
        미리보기 · 예시 화면 · 실제 상태는 로그인 후 표시
        <button type="button" onClick={() => setTab('office')} style={{ marginLeft: 10 }}>office</button>
        <button type="button" onClick={() => setTab('trading')} style={{ marginLeft: 4 }}>trading</button>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        <FloorPage forceTab={tab} />
      </div>
    </div>
  );
}
