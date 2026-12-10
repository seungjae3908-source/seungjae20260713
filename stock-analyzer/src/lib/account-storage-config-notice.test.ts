import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { describe } from 'node:test';
import { missingSupabaseEnvKeys, SUPABASE_ENV_KEYS } from './supabase-env-requirements.ts';

const page = readFileSync(new URL('../pages/account.tsx', import.meta.url), 'utf8');

describe('계정 저장소 설정 누락 안내는 값이 아니라 항목 이름만 보여준다', () => {
  test('필수 키 목록은 이름 문자열만 갖는다', () => {
    assert.deepEqual([...SUPABASE_ENV_KEYS], ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY']);
  });

  test('빈 값·공백·누락을 모두 미설정으로 판정한다', () => {
    assert.deepEqual(missingSupabaseEnvKeys({}), ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY']);
    assert.deepEqual(
      missingSupabaseEnvKeys({ VITE_SUPABASE_URL: '   ', VITE_SUPABASE_ANON_KEY: undefined }),
      ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY'],
    );
    assert.deepEqual(
      missingSupabaseEnvKeys({ VITE_SUPABASE_URL: 'http://127.0.0.1:54321', VITE_SUPABASE_ANON_KEY: 'x' }),
      [],
    );
  });

  test('반환값은 값이 아니라 키 이름이며 실제 값이 섞이지 않는다', () => {
    const secretLike = 'super-secret-value-should-never-surface';
    const missing = missingSupabaseEnvKeys({ VITE_SUPABASE_URL: secretLike });
    assert.deepEqual(missing, ['VITE_SUPABASE_ANON_KEY']);
    assert.equal(JSON.stringify(missing).includes(secretLike), false);
  });

  test('화면은 누락 항목 이름 목록과 새로 고침 동작을 제공한다', () => {
    assert.ok(/data-testid="account-storage-not-configured"/u.test(page), '설정 누락 상태에 테스트 가능한 식별자가 필요하다');
    assert.ok(/data-testid="account-storage-missing-keys"/u.test(page), '누락 키 목록 식별자가 필요하다');
    assert.ok(/missingSupabaseEnv\.map/u.test(page), '누락 키는 계산된 목록으로 렌더링해야 한다');
    assert.ok(/window\.location\.reload\(\)/u.test(page), '설정 반영 후 새로 고침 동작이 필요하다');
    assert.ok(/비어 있는 설정 항목\(이름만 표시\)/u.test(page), '값이 아니라 이름만 표시한다는 안내가 필요하다');
  });

  test('화면·소스 어디에도 환경변수 값을 출력하지 않는다', () => {
    // 값 자체를 렌더링하는 형태(중괄호로 변수 직접 삽입)를 금지한다.
    for (const banned of [
      /\{viteEnv\./u,
      /\{import\.meta\.env/u,
      /\{[A-Za-z]*(anonKey|anon_key|serviceRole|SERVICE_ROLE)/u,
      /\{process\.env\./u,
    ]) {
      assert.equal(banned.test(page), false, `금지 패턴: ${banned}`);
    }
  });
});
