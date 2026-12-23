import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { webGridDataDir } from './futures-web-grid-store';

/**
 * AI 제공자/모델 쿨다운 — 13인 파이프라인과 보유 포지션 관리 AI가 같은 메모리 맵·같은 파일을 공유한다.
 * 이전에는 모듈별로 맵이 따로 있어, 한쪽이 성공해 해제한 모델을 다른 쪽이 다시 429로 잠그거나
 * 한쪽이 확인한 한도 초과를 다른 쪽이 매 호출 다시 시도해 무료 한도를 낭비했다.
 */
export const webGridAiCooldown = new Map<string, number>();
let loaded = false;

function cooldownPath(): string {
  return path.join(webGridDataDir(), 'ai_provider_cooldown.json');
}

export function loadWebGridAiCooldown(): void {
  if (loaded) return;
  loaded = true;
  try {
    const parsed = JSON.parse(readFileSync(cooldownPath(), 'utf8')) as Record<string, unknown>;
    const now = Date.now();
    for (const [key, value] of Object.entries(parsed)) {
      const until = Number(value);
      if (Number.isFinite(until) && until > now && until < now + 7 * 86_400_000) {
        const existing = webGridAiCooldown.get(key) ?? 0;
        if (until > existing) webGridAiCooldown.set(key, until);
      }
    }
  } catch { /* 파일 없음/깨짐 → 메모리만 사용 */ }
}

export function saveWebGridAiCooldown(): void {
  try {
    const now = Date.now();
    for (const [key, until] of [...webGridAiCooldown.entries()]) {
      if (!(until > now)) webGridAiCooldown.delete(key);
    }
    const rows = Object.fromEntries(webGridAiCooldown.entries());
    const target = cooldownPath();
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(rows), 'utf8');
  } catch { /* 디스크 쓰기 실패가 분석을 막지 않는다 */ }
}
