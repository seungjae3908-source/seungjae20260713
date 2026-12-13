import { createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getSupabase, getUserSupabase, isSupabaseConfigured } from '../lib/supabase';
import {
  deriveMemberTier,
  hasCanonicalMemberAccessState,
  hasCapability,
  type MemberCapability,
  type MemberTier,
} from '../../../packages/member-access/src/index.js';

export type MemberProfile = {
  id: string;
  login_name: string;
  display_name: string;
  role: string;
  status: 'pending' | 'approved' | 'rejected' | 'suspended' | 'revoked' | 'withdrawn' | 'disabled' | 'inactive';
  membership_level?: MemberTier | null;
  is_active?: boolean | null;
  membership_expires_at?: string | null;
  permissions_updated_at?: string | null;
  updated_at?: string | null;
};

export type AuthenticatedRequest = Request & {
  member?: MemberProfile;
  accessToken?: string;
  membershipLevel?: MemberTier;
};

type AuthDependencies = {
  isSupabaseConfigured: typeof isSupabaseConfigured;
  getSupabase: typeof getSupabase;
  getUserSupabase: typeof getUserSupabase;
};

const defaultAuthDependencies: AuthDependencies = {
  isSupabaseConfigured,
  getSupabase,
  getUserSupabase,
};

function bearerToken(req: Request): string | null {
  const value = req.header('authorization') ?? '';
  return value.toLowerCase().startsWith('bearer ') ? value.slice(7).trim() : null;
}

/**
 * JWT 검증(getUser) 결과의 짧은 캐시. 화면 한 장이 API 를 10~20번 부르면 매번 Supabase
 * 인증 서버로 왕복해, 인증이 몰릴 때 응답이 수십 초로 늘었다(실측 12/13: /api/auth/profile
 * 15초 초과). 검증된 사용자 ID만 30초 재사용하고, 프로필·권한은 요청마다 DB 에서 새로 읽는다.
 * 테스트처럼 의존성을 주입한 호출에는 캐시를 쓰지 않는다(호출 순서 계약 보존).
 */
const VERIFIED_SESSION_CACHE_TTL_MS = 30_000;
const VERIFIED_SESSION_CACHE_MAX = 512;
const verifiedSessions = new Map<string, { userId: string; expiresAt: number }>();

function verifiedSessionKey(token: string): string {
  return createHash('sha256').update(token).digest('base64url');
}

function readVerifiedSession(token: string): string | null {
  const hit = verifiedSessions.get(verifiedSessionKey(token));
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    verifiedSessions.delete(verifiedSessionKey(token));
    return null;
  }
  return hit.userId;
}

function rememberVerifiedSession(token: string, userId: string): void {
  if (verifiedSessions.size >= VERIFIED_SESSION_CACHE_MAX) {
    const oldest = verifiedSessions.keys().next();
    if (!oldest.done) verifiedSessions.delete(oldest.value);
  }
  verifiedSessions.set(verifiedSessionKey(token), {
    userId,
    expiresAt: Date.now() + VERIFIED_SESSION_CACHE_TTL_MS,
  });
}

function unverifiedJwtSubject(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    const subject = (payload as { sub?: unknown }).sub;
    return typeof subject === 'string' && subject.length > 0 && subject.length <= 256
      ? subject
      : null;
  } catch {
    return null;
  }
}

function isDisabledMemberSession(member: MemberProfile): boolean {
  return member.status === 'suspended'
    || member.status === 'revoked'
    || member.status === 'withdrawn'
    || member.status === 'disabled'
    || member.status === 'inactive'
    || (member.status === 'approved' && member.is_active === false);
}

function applyAuthenticatedProfile(
  req: AuthenticatedRequest,
  res: Response,
  token: string,
  authenticatedUserId: string,
  profile: unknown,
  profileError: unknown,
): boolean {
  if (
    profileError
    || !profile
    || typeof profile !== 'object'
    || (profile as MemberProfile).id !== authenticatedUserId
  ) {
    res.status(403).json({ error: 'PROFILE_NOT_FOUND' });
    return false;
  }

  const member = profile as MemberProfile;
  // Approved/suspended profiles are authorization-bearing rows. If the
  // canonical membership columns have not been migrated yet, returning a
  // synthetic pending tier hides the real schema drift and can lock out every
  // approved member. Fail closed with an explicit service-state error instead.
  if (!hasCanonicalMemberAccessState(member)) {
    res.status(503).json({ error: 'MEMBER_SCHEMA_NOT_READY' });
    return false;
  }
  if (isDisabledMemberSession(member)) {
    res.status(403).json({ error: 'MEMBER_SESSION_DISABLED' });
    return false;
  }

  req.member = member;
  req.accessToken = token;
  req.membershipLevel = deriveMemberTier(member);
  return true;
}

async function authenticate(
  req: AuthenticatedRequest,
  res: Response,
  dependencies: AuthDependencies = defaultAuthDependencies,
): Promise<boolean> {
  if (req.member && req.accessToken) {
    req.membershipLevel = deriveMemberTier(req.member);
    return true;
  }
  if (!dependencies.isSupabaseConfigured()) {
    res.status(503).json({ error: 'AUTH_NOT_CONFIGURED' });
    return false;
  }

  const token = bearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'LOGIN_REQUIRED' });
    return false;
  }

  // 최근 30초 안에 검증된 토큰이면 GoTrue 왕복을 건너뛴다(주입 의존성=테스트에서는 미사용).
  const cachedUserId = dependencies === defaultAuthDependencies ? readVerifiedSession(token) : null;
  const authPromise = cachedUserId
    ? Promise.resolve({ data: { user: { id: cachedUserId } }, error: null })
    : dependencies.getSupabase().auth.getUser(token);
  const subjectCandidate = cachedUserId ?? unverifiedJwtSubject(token);
  const readOwnProfile = (userId: string, concurrent = false) => {
    const query = dependencies.getUserSupabase(token)
      .from('profiles')
      .select('*')
      .eq('id', userId);
    return concurrent ? query.maybeSingle() : query.single();
  };

  // The profile lookup is independent I/O, so overlap it with the remote JWT
  // verification when the token carries a bounded subject. The subject is only
  // a query-narrowing hint: access is still denied unless getUser() verifies the
  // token and the returned profile has the exact same ID. This avoids adding two
  // Supabase round trips on every authenticated API request without caching
  // revocation-sensitive authorization state.
  const concurrentProfilePromise = subjectCandidate
    ? Promise.resolve(readOwnProfile(subjectCandidate, true)).catch((error: unknown) => ({ data: null, error }))
    : null;
  const { data: auth, error: authError } = await authPromise;
  if (authError || !auth.user) {
    res.status(401).json({ error: 'INVALID_SESSION' });
    return false;
  }
  if (!cachedUserId) rememberVerifiedSession(token, auth.user.id);

  // Always resolve authorization from the current database profile. Client role
  // claims and request bodies are never authoritative.
  const { data: profile, error } = concurrentProfilePromise
    ? await concurrentProfilePromise
    : await readOwnProfile(auth.user.id);
  return applyAuthenticatedProfile(req, res, token, auth.user.id, profile, error);
}

export async function requireAuthenticated(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
  dependencies: AuthDependencies = defaultAuthDependencies,
) {
  if (!(await authenticate(req, res, dependencies))) return;
  return next();
}

/**
 * The first browser profile read is on the application startup critical path.
 * Verify the GoTrue user and perform the user-scoped RLS profile read in
 * parallel, then require both results and their identities to agree before
 * granting any capability. This removes additive network latency without
 * trusting an unverified token claim or caching authorization state.
 */
export async function requireAuthenticatedProfileBootstrap(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
  dependencies: AuthDependencies = defaultAuthDependencies,
) {
  if (req.member && req.accessToken) {
    req.membershipLevel = deriveMemberTier(req.member);
    return next();
  }
  if (!dependencies.isSupabaseConfigured()) {
    return res.status(503).json({ error: 'AUTH_NOT_CONFIGURED' });
  }

  const token = bearerToken(req);
  if (!token) return res.status(401).json({ error: 'LOGIN_REQUIRED' });

  // 최근 30초 안에 검증된 토큰이면 GoTrue 왕복을 건너뛴다(주입 의존성=테스트에서는 미사용).
  // 프로필·권한은 아래에서 요청마다 DB 에서 새로 읽으므로 권한 상태를 캐시하는 것이 아니다.
  const cachedUserId = dependencies === defaultAuthDependencies ? readVerifiedSession(token) : null;
  const authPromise = cachedUserId
    ? Promise.resolve({ data: { user: { id: cachedUserId } }, error: null })
    : dependencies.getSupabase().auth.getUser(token);
  const subjectCandidate = cachedUserId ?? unverifiedJwtSubject(token);
  const readOwnProfile = (userId: string) => dependencies.getUserSupabase(token)
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .maybeSingle();

  // The unverified JWT subject is only a query-narrowing hint. Authorization
  // still requires getUser() to verify the token and an exact identity match.
  // Narrowing is required for admins because their RLS policy may expose more
  // than one profile, which would make an unfiltered maybeSingle() fail.
  const [authResult, concurrentProfileResult] = await Promise.all([
    authPromise,
    subjectCandidate ? readOwnProfile(subjectCandidate) : Promise.resolve(null),
  ]);
  const authUser = authResult.data?.user;
  if (authResult.error || !authUser) {
    return res.status(401).json({ error: 'INVALID_SESSION' });
  }
  if (!cachedUserId) rememberVerifiedSession(token, authUser.id);
  const profileResult = concurrentProfileResult ?? await readOwnProfile(authUser.id);
  if (!applyAuthenticatedProfile(
    req,
    res,
    token,
    authUser.id,
    profileResult.data,
    profileResult.error,
  )) return;
  return next();
}

export function requireCapability(capability: MemberCapability) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.member) return res.status(401).json({ error: 'LOGIN_REQUIRED' });
    const membershipLevel = req.membershipLevel ?? deriveMemberTier(req.member);
    if (!hasCapability(req.member, capability)) {
      return res.status(403).json({
        error: 'CAPABILITY_REQUIRED',
        capability,
        membershipLevel,
      });
    }
    return next();
  };
}

// Backward-compatible member guard: associate, regular and admin may proceed.
export async function requireMember(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!(await authenticate(req, res))) return;
  return requireCapability('canAccessBasicInfo')(req, res, next);
}

export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.member || !hasCapability(req.member, 'canManageMembers')) {
    return res.status(403).json({ error: 'ADMIN_REQUIRED' });
  }
  return next();
}
