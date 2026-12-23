import assert from 'node:assert/strict';
import test from 'node:test';
import { clearCachedProfile, readCachedProfile, writeCachedProfile } from './profile-cache.ts';

function installFakeStorage() {
  const map = new Map<string, string>();
  const fake = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
  (globalThis as unknown as { window?: unknown }).window = { localStorage: fake };
}

const approvedProfile = {
  id: 'user-1',
  login_name: 'tester',
  display_name: '테스터',
  role: 'member',
  status: 'approved' as const,
  membership_level: 'regular' as const,
  is_active: true,
  permissions_updated_at: '2026-12-01T00:00:00.000Z',
};

test('프로필 캐시: 저장한 프로필을 같은 사용자 id 로만 되읽고 다른 사용자/로그아웃 id 는 null 이다', () => {
  installFakeStorage();
  writeCachedProfile(approvedProfile);
  const readBack = readCachedProfile<typeof approvedProfile>('user-1');
  assert.equal(readBack?.id, 'user-1');
  assert.equal(readBack?.membership_level, 'regular');
  assert.equal(readCachedProfile('user-2'), null);
  assert.equal(readCachedProfile(null), null);

  clearCachedProfile('user-1');
  assert.equal(readCachedProfile('user-1'), null);
});

test('프로필 캐시: 손상된 저장값이나 스키마가 어긋난 프로필은 무시한다', () => {
  installFakeStorage();
  globalThis.window.localStorage.setItem('stock-analyzer:profile-cache:v1', '{broken');
  assert.equal(readCachedProfile('user-1'), null);

  writeCachedProfile({ ...approvedProfile, membership_level: null });
  assert.equal(readCachedProfile('user-1'), null);
});
