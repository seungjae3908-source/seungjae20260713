// 회원 프로필 마지막 성공 스냅샷 캐시(브라우저 localStorage).
//
// 회원 정보 저장소 응답이 지연될 때 '다시 확인' 화면을 띄우지 않고, 같은 사용자로
// 세션이 확인된 경우 마지막으로 검증된 프로필로 화면을 먼저 열고 백그라운드에서
// 다시 읽어 최신 권한으로 덮어쓴다. 서버 API 권한 검사는 그대로 서버가 수행한다.
import { hasCanonicalMemberAccessState } from '../../../packages/member-access/src/index.js';

const STORAGE_KEY = 'stock-analyzer:profile-cache:v1';
const MAX_ENTRIES = 4;

type CachedEntry = { profile: unknown; savedAt: number };

type CacheMap = Record<string, CachedEntry>;

function storage(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    const candidate = window.localStorage;
    return candidate && typeof candidate.getItem === 'function' ? candidate : null;
  } catch {
    return null;
  }
}

function readMap(): CacheMap {
  const store = storage();
  if (!store) return {};
  try {
    const parsed = JSON.parse(store.getItem(STORAGE_KEY) ?? '{}') as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as CacheMap;
  } catch {
    return {};
  }
}

export function readCachedProfile<T extends { id: string }>(userId: string | null | undefined): T | null {
  if (!userId) return null;
  const entry = readMap()[userId];
  if (!entry || typeof entry !== 'object') return null;
  const profile = entry.profile as T | null;
  if (!profile || typeof profile !== 'object' || profile.id !== userId) return null;
  try {
    if (!hasCanonicalMemberAccessState(profile as Parameters<typeof hasCanonicalMemberAccessState>[0])) return null;
  } catch {
    return null;
  }
  return profile;
}

export function writeCachedProfile(profile: { id: string } | null | undefined): void {
  if (!profile || typeof profile !== 'object' || typeof profile.id !== 'string' || !profile.id) return;
  const store = storage();
  if (!store) return;
  try {
    const next: CacheMap = { [profile.id]: { profile, savedAt: Date.now() } };
    const previous = Object.entries(readMap())
      .filter(([id]) => id !== profile.id)
      .sort((a, b) => (b[1]?.savedAt ?? 0) - (a[1]?.savedAt ?? 0));
    for (const [id, entry] of previous.slice(0, MAX_ENTRIES - 1)) next[id] = entry;
    store.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 저장 공간 부족/차단 환경은 무시한다(캐시는 있으면 좋은 것).
  }
}

export function clearCachedProfile(userId?: string | null): void {
  const store = storage();
  if (!store) return;
  try {
    if (!userId) {
      store.removeItem(STORAGE_KEY);
      return;
    }
    const next = readMap();
    if (!(userId in next)) return;
    delete next[userId];
    store.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
}
