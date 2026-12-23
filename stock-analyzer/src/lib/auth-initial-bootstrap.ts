import type { Session } from '@supabase/supabase-js';
import {
  AUTH_PROFILE_BOOTSTRAP_TIMEOUT_MS,
  AUTH_SESSION_BOOTSTRAP_TIMEOUT_MS,
  withFiniteDeadline,
} from './auth-bootstrap.ts';
import { getSupabase, isSupabaseConfigured } from './supabase.ts';
import { readCachedProfile } from './profile-cache.ts';
import { hasCanonicalMemberAccessState } from '../../../packages/member-access/src/index.js';

export type InitialMemberProfile = {
  id: string;
  login_name: string;
  display_name: string;
  role: string;
  status: 'pending' | 'approved' | 'rejected' | 'suspended' | 'revoked' | 'withdrawn' | 'disabled' | 'inactive';
  membership_level?: 'pending' | 'associate' | 'regular' | 'admin' | null;
  is_active?: boolean | null;
  membership_expires_at?: string | null;
  permissions_updated_at?: string | null;
  updated_at?: string | null;
};

export type InitialAuthBootstrap = {
  session: Session | null;
  profile: InitialMemberProfile | null;
  profileFromCache?: boolean;
};

let initialBootstrap: Promise<InitialAuthBootstrap> | null = null;
let initialBootstrapClaimed = false;
let initialBootstrapUserId: string | null | undefined;

export function primeInitialAuthBootstrap(): Promise<InitialAuthBootstrap> | null {
  if (!isSupabaseConfigured) return null;
  if (initialBootstrap) return initialBootstrap;

  initialBootstrap = (async () => {
    const { data, error } = await withFiniteDeadline(
      getSupabase().auth.getSession(),
      AUTH_SESSION_BOOTSTRAP_TIMEOUT_MS,
      'AUTH_SESSION_TIMEOUT',
    );
    if (error) throw error;
    const session = data.session;
    initialBootstrapUserId = session?.user.id ?? null;
    if (!session) return { session: null, profile: null };

    const controller = new AbortController();
    try {
      const profile = await withFiniteDeadline(
        (async () => {
          const query = getSupabase().from('profiles').select('*').eq('id', session.user.id);
          const { data: profileData, error: profileError } = await query
            .abortSignal(controller.signal)
            .maybeSingle();
          if (profileError) throw profileError;
          const nextProfile = (profileData as InitialMemberProfile | null) ?? null;
          if (nextProfile && !hasCanonicalMemberAccessState(nextProfile)) {
            throw new Error('MEMBER_SCHEMA_NOT_READY');
          }
          return nextProfile;
        })(),
        AUTH_PROFILE_BOOTSTRAP_TIMEOUT_MS,
        'AUTH_PROFILE_TIMEOUT',
        (deadlineError) => controller.abort(deadlineError),
      );
      if (profile && profile.id !== session.user.id) {
        throw new Error('AUTH_PROFILE_IDENTITY_MISMATCH');
      }
      return { session, profile };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '';
      if (message === 'MEMBER_SCHEMA_NOT_READY' || message === 'AUTH_PROFILE_IDENTITY_MISMATCH') throw cause;
      // 저장소 응답이 느리거나 실패해도 같은 사용자로 세션이 확인됐고 마지막 검증 프로필이 있으면
      // '다시 확인' 화면 대신 그 스냅샷으로 바로 열고, 최신 프로필은 백그라운드에서 다시 읽는다.
      const cached = readCachedProfile<InitialMemberProfile>(session.user.id);
      if (cached) return { session, profile: cached, profileFromCache: true };
      throw cause;
    }
  })();

  return initialBootstrap;
}

export function claimInitialAuthBootstrap(): Promise<InitialAuthBootstrap> | null {
  if (initialBootstrapClaimed) return null;
  initialBootstrapClaimed = true;
  return initialBootstrap;
}

export function getInitialAuthBootstrapUserId(): string | null | undefined {
  return initialBootstrapUserId;
}
