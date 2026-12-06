/**
 * work-lease.mjs — "한 번에 한 실행자" 보장(중복 작업 차단).
 *
 * 왜 필요한가(2026-12-06 사용자 우려):
 *   PC(쉘)와 폰(텔레그램)이 **동시에** 같은 세션에서 작업을 시작하면 같은 요청이 두 번 실행되고
 *   세션 기록도 깨진다. 채널은 2개여도 실행자는 1명이어야 한다.
 *
 * 원칙:
 *   - 소유자(owner)는 'telegram' | 'cli' 같은 문자열. pid 로 생존을 확인한다.
 *   - heartbeat 가 ttl 을 넘겼거나 pid 가 죽었으면 **stale** 로 보고 빼앗을 수 있다(좀비 락 금지).
 *   - 같은 owner 가 다시 잡는 것은 재진입(ok:true, renewed:true).
 *   - 이 모듈은 판단만 한다. 실제 실행 차단/양보 문구는 호출측이 만든다.
 */
import { existsSync, readFileSync } from 'node:fs';

import { controlDir, writeJsonAtomic } from './state-store.mjs';

export const LEASE_CONTRACT = 'goose-gateway-work-lease/v1';
export const LEASE_FILE = 'work-lease.json';
export const DEFAULT_LEASE_TTL_MS = 90_000;

export function leasePath(stateRoot) {
  return `${controlDir(stateRoot)}/${LEASE_FILE}`;
}

/** 기본 생존 확인: /proc/<pid> 존재. */
export function defaultIsAlive(pid) {
  const value = Number(pid);
  if (!Number.isSafeInteger(value) || value <= 0) return false;
  return existsSync(`/proc/${value}`);
}

export function readLease(stateRoot) {
  try {
    const doc = JSON.parse(readFileSync(leasePath(stateRoot), 'utf8'));
    if (!doc || typeof doc !== 'object') return null;
    return {
      contract: LEASE_CONTRACT,
      owner: String(doc.owner ?? ''),
      pid: Number(doc.pid ?? 0),
      label: String(doc.label ?? ''),
      acquiredAtMs: Number(doc.acquiredAtMs ?? 0),
      heartbeatAtMs: Number(doc.heartbeatAtMs ?? 0),
      ttlMs: Number(doc.ttlMs ?? DEFAULT_LEASE_TTL_MS),
    };
  } catch { return null; }
}

export function isLeaseStale(lease, { nowMs = Date.now(), isAlive = defaultIsAlive, ttlMs = null } = {}) {
  if (!lease) return true;
  const ttl = Number(ttlMs ?? lease.ttlMs ?? DEFAULT_LEASE_TTL_MS);
  if (!isAlive(lease.pid)) return true;
  const beat = Number(lease.heartbeatAtMs ?? lease.acquiredAtMs ?? 0);
  if (!Number.isFinite(beat) || beat <= 0) return true;
  return (Number(nowMs) - beat) > ttl;
}

export function leaseStatus(stateRoot, { nowMs = Date.now(), isAlive = defaultIsAlive } = {}) {
  const lease = readLease(stateRoot);
  if (!lease) return { held: false, stale: true, lease: null, owner: null };
  const stale = isLeaseStale(lease, { nowMs, isAlive });
  return { held: !stale, stale, lease, owner: lease.owner };
}

/**
 * 리스를 잡는다.
 * @returns {{ok:boolean, renewed?:boolean, reason?:string, lease?:object, holder?:string|null}}
 */
export function acquireLease(stateRoot, { owner, pid = process.pid, label = '', ttlMs = DEFAULT_LEASE_TTL_MS, nowMs = Date.now(), isAlive = defaultIsAlive } = {}) {
  const nextOwner = String(owner ?? '').trim();
  if (!nextOwner) return { ok: false, reason: 'OWNER_REQUIRED' };
  const current = readLease(stateRoot);
  if (current && !isLeaseStale(current, { nowMs, isAlive })) {
    if (current.owner === nextOwner && Number(current.pid) === Number(pid)) {
      const renewed = { ...current, heartbeatAtMs: Number(nowMs), ttlMs: Number(ttlMs), ...(label ? { label: String(label).slice(0, 200) } : {}) };
      writeJsonAtomic(leasePath(stateRoot), renewed);
      return { ok: true, renewed: true, lease: renewed };
    }
    return { ok: false, reason: 'HELD_BY_OTHER', holder: current.owner, lease: current };
  }
  const lease = {
    contract: LEASE_CONTRACT,
    owner: nextOwner,
    pid: Number(pid),
    label: String(label).slice(0, 200),
    acquiredAtMs: Number(nowMs),
    heartbeatAtMs: Number(nowMs),
    ttlMs: Number(ttlMs),
  };
  writeJsonAtomic(leasePath(stateRoot), lease);
  return { ok: true, renewed: false, tookOver: Boolean(current), lease };
}

export function heartbeatLease(stateRoot, { owner, pid = process.pid, nowMs = Date.now() } = {}) {
  const current = readLease(stateRoot);
  if (!current) return { ok: false, reason: 'NO_LEASE' };
  if (current.owner !== String(owner ?? '') || Number(current.pid) !== Number(pid)) return { ok: false, reason: 'NOT_OWNER' };
  const next = { ...current, heartbeatAtMs: Number(nowMs) };
  writeJsonAtomic(leasePath(stateRoot), next);
  return { ok: true, lease: next };
}

export function releaseLease(stateRoot, { owner = null, pid = null, force = false } = {}) {
  const current = readLease(stateRoot);
  if (!current) return { ok: true, released: false, reason: 'NO_LEASE' };
  if (!force) {
    if (owner !== null && current.owner !== String(owner)) return { ok: false, reason: 'NOT_OWNER', holder: current.owner };
    if (pid !== null && Number(current.pid) !== Number(pid)) return { ok: false, reason: 'NOT_OWNER', holder: current.owner };
  }
  writeJsonAtomic(leasePath(stateRoot), { contract: LEASE_CONTRACT, owner: '', pid: 0, releasedAtIso: new Date().toISOString() });
  return { ok: true, released: true, previous: current };
}
