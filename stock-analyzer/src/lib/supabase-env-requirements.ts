/**
 * Supabase 연결에 필요한 환경변수 "이름"만 다루는 순수 모듈.
 *
 * 원칙: 화면·로그·테스트 어디에도 값(value)을 노출하지 않는다.
 * 여기서는 어떤 키가 비어 있는지만 계산한다.
 */
export const SUPABASE_ENV_KEYS = ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY'] as const;

export type SupabaseEnvKey = (typeof SUPABASE_ENV_KEYS)[number];

/** 값의 존재 여부만 검사한다(빈 문자열/공백은 미설정으로 본다). 값은 반환하지 않는다. */
export function missingSupabaseEnvKeys(env: Record<string, string | undefined>): SupabaseEnvKey[] {
  return SUPABASE_ENV_KEYS.filter((key) => {
    const value = env[key];
    return typeof value !== 'string' || value.trim().length === 0;
  });
}
