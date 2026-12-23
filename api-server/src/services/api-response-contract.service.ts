/**
 * API response contract guard (api-contract-guard v1).
 *
 * The dashboard and external consumers depend on field names, types and the
 * distinction between "unknown" (null) and "zero". A refactor that renames a
 * field, turns `null` into `0`, or drops an error code breaks the UI silently.
 * This module makes those changes fail a test instead.
 *
 * Rules enforced:
 *  1. ADDITIVE ONLY — every field in the baseline must still exist. New fields
 *     are allowed and reported as `addedFields`.
 *  2. TYPE IS STABLE — string/number/boolean/array/object must not change.
 *  3. null != 0 — a baseline `null` may not become `0`/`""`/`false`
 *     (`NULL_TO_ZERO`), and a baseline `0` may not become `null`
 *     (`ZERO_TO_NULL`). Both are data-quality regressions, not cosmetics.
 *  4. ERROR SHAPE IS FIXED — `{ ok: false, code: string, message: string }`
 *     with a non-empty code/message.
 *  5. TIME IS ISO 8601 — timestamps carry an explicit zone (`Z` or ±hh:mm).
 *
 * Pure functions only; no I/O and no knowledge of any specific route.
 */

export const API_CONTRACT_VERSION = 'api-contract-guard-v1' as const;

export type ContractShape = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'null' | 'undefined';

export type ContractViolation = Readonly<{
  path: string;
  rule: 'FIELD_REMOVED' | 'TYPE_CHANGED' | 'NULL_TO_ZERO' | 'ZERO_TO_NULL' | 'ERROR_SHAPE_INVALID' | 'TIMESTAMP_NOT_ISO';
  baseline: string;
  candidate: string;
}>;

export type ContractComparison = Readonly<{
  version: typeof API_CONTRACT_VERSION;
  ok: boolean;
  violations: readonly ContractViolation[];
  warnings: readonly string[];
  addedFields: readonly string[];
  checkedPaths: number;
}>;

export function shapeOf(value: unknown): ContractShape {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'array';
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean' || type === 'object') {
    return type;
  }
  return 'undefined';
}

function isZeroLike(value: unknown) {
  return value === 0 || value === '' || value === false;
}

function joinPath(base: string, key: string) {
  return base ? `${base}.${key}` : key;
}

/**
 * Compares a pinned baseline against a live payload.
 * Baseline keys are the protected subset: anything not in the baseline is not
 * enforced, so a smaller baseline can be introduced incrementally.
 */
export function compareResponseContract(
  baseline: unknown,
  candidate: unknown,
  path = '',
  state: { violations: ContractViolation[]; addedFields: string[]; warnings: string[]; checked: number } = {
    violations: [], addedFields: [], warnings: [], checked: 0,
  },
): ContractComparison {
  state.checked += 1;
  const baselineShape = shapeOf(baseline);
  const candidateShape = shapeOf(candidate);

  if (baselineShape === 'object') {
    if (candidateShape !== 'object') {
      state.violations.push({
        path: path || '(root)', rule: 'TYPE_CHANGED', baseline: baselineShape, candidate: candidateShape,
      });
    } else {
      const base = baseline as Record<string, unknown>;
      const live = candidate as Record<string, unknown>;
      for (const key of Object.keys(base)) {
        const childPath = joinPath(path, key);
        if (!(key in live)) {
          state.violations.push({
            path: childPath, rule: 'FIELD_REMOVED', baseline: shapeOf(base[key]), candidate: 'absent',
          });
          continue;
        }
        compareResponseContract(base[key], live[key], childPath, state);
      }
      for (const key of Object.keys(live)) {
        if (!(key in base)) state.addedFields.push(joinPath(path, key));
      }
    }
  } else if (baselineShape === 'array') {
    if (candidateShape !== 'array') {
      state.violations.push({
        path: path || '(root)', rule: 'TYPE_CHANGED', baseline: baselineShape, candidate: candidateShape,
      });
    } else {
      const base = baseline as unknown[];
      const live = candidate as unknown[];
      if (base.length > 0 && live.length === 0) {
        state.warnings.push(`${path}[0] 관측 표본이 비었습니다(EMPTY). 실패(FAILED)와 구분해 표시해야 합니다.`);
      }
      if (base.length > 0 && live.length > 0) {
        compareResponseContract(base[0], live[0], `${path}[0]`, state);
      }
    }
  } else if (baselineShape === 'null') {
    state.checked += 0;
    if (isZeroLike(candidate)) {
      state.violations.push({
        path: path || '(root)', rule: 'NULL_TO_ZERO', baseline: 'null', candidate: String(candidate),
      });
    }
  } else if (baselineShape === 'number' && (baseline as number) === 0) {
    if (candidateShape === 'null') {
      state.violations.push({
        path: path || '(root)', rule: 'ZERO_TO_NULL', baseline: '0', candidate: 'null',
      });
    } else if (candidateShape !== 'number') {
      state.violations.push({
        path: path || '(root)', rule: 'TYPE_CHANGED', baseline: 'number', candidate: candidateShape,
      });
    }
  } else if (baselineShape !== candidateShape) {
    state.violations.push({
      path: path || '(root)', rule: 'TYPE_CHANGED', baseline: baselineShape, candidate: candidateShape,
    });
  }

  if (path !== '' || baselineShape === 'object' || baselineShape === 'array') {
    const result: ContractComparison = Object.freeze({
      version: API_CONTRACT_VERSION,
      ok: state.violations.length === 0,
      violations: Object.freeze([...state.violations]),
      warnings: Object.freeze([...state.warnings]),
      addedFields: Object.freeze([...state.addedFields]),
      checkedPaths: state.checked,
    });
    return result;
  }
  return Object.freeze({
    version: API_CONTRACT_VERSION,
    ok: state.violations.length === 0,
    violations: Object.freeze([...state.violations]),
    warnings: Object.freeze([...state.warnings]),
    addedFields: Object.freeze([...state.addedFields]),
    checkedPaths: state.checked,
  });
}

/** `{ ok:false }` responses must keep a machine code and a human message. */
export function validateErrorResponse(body: unknown): readonly ContractViolation[] {
  const violations: ContractViolation[] = [];
  if (shapeOf(body) !== 'object') {
    violations.push({ path: '(root)', rule: 'ERROR_SHAPE_INVALID', baseline: 'object', candidate: shapeOf(body) });
    return Object.freeze(violations);
  }
  const value = body as Record<string, unknown>;
  if (value.ok !== false) {
    violations.push({ path: 'ok', rule: 'ERROR_SHAPE_INVALID', baseline: 'false', candidate: String(value.ok) });
  }
  if (typeof value.code !== 'string' || value.code.trim() === '') {
    violations.push({ path: 'code', rule: 'ERROR_SHAPE_INVALID', baseline: 'string', candidate: shapeOf(value.code) });
  } else if (!/^[A-Z][A-Z0-9_]*$/u.test(value.code)) {
    violations.push({ path: 'code', rule: 'ERROR_SHAPE_INVALID', baseline: 'UPPER_SNAKE_CASE', candidate: value.code });
  }
  if (typeof value.message !== 'string' || value.message.trim() === '') {
    violations.push({ path: 'message', rule: 'ERROR_SHAPE_INVALID', baseline: 'string', candidate: shapeOf(value.message) });
  }
  return Object.freeze(violations);
}

/** ISO 8601 with an explicit zone. A naive local time is not a timestamp. */
export function isIsoTimestamp(value: unknown) {
  if (typeof value !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

export function validateTimestamps(
  body: Record<string, unknown>,
  keys: readonly string[] = ['checkedAt', 'updatedAt', 'createdAt', 'observedAt', 'calculatedAt'],
): readonly ContractViolation[] {
  const violations: ContractViolation[] = [];
  for (const key of keys) {
    const value = body[key];
    if (typeof value === 'string' && !isIsoTimestamp(value)) {
      violations.push({ path: key, rule: 'TIMESTAMP_NOT_ISO', baseline: 'ISO8601+zone', candidate: value.slice(0, 40) });
    }
  }
  return Object.freeze(violations);
}
