import { NOTIFICATION_PREFERENCE_KEYS } from '../features/user-broker-telegram/user-broker-telegram.types';

/**
 * 텔레그램 개인 알림 설정은 `notification_preferences.enabled_types` 배열 하나에
 * 마커(`telegram_preferences_v1`) + 이벤트 키 목록으로 함께 저장된다.
 *
 * 푸시 알림 설정 저장(PUT /notifications/preferences)이 배열을 통째로 교체하면
 * 텔레그램 설정이 사라지고, 읽기 측은 마커 부재 시 전부 true 인 기본값을 반환한다.
 * 그 결과 사용자가 끈 알림이 다시 켜지는 데이터 손실이 발생한다(D6).
 *
 * 이 모듈은 푸시 UI가 관리하지 않는 항목(텔레그램 마커·이벤트 키)을 보존하는
 * 순수 병합 함수만 제공한다. DB/네트워크 의존성이 없어 단위 테스트가 가능하다.
 */
export const TELEGRAM_NOTIFICATION_PREFERENCES_MARKER = 'telegram_preferences_v1';

const telegramManagedTypes = new Set<string>(NOTIFICATION_PREFERENCE_KEYS);

export function isTelegramManagedNotificationType(value: string): boolean {
  return value === TELEGRAM_NOTIFICATION_PREFERENCES_MARKER || telegramManagedTypes.has(value);
}

export interface MergePushEnabledTypesInput {
  /** 푸시 설정 화면이 보낸 값(이미 DEFAULT_NOTIFICATION_TYPES 로 필터링된 목록) */
  incoming: readonly string[];
  /** DB 에 저장되어 있던 enabled_types (형식을 신뢰하지 않는다) */
  existing: unknown;
  /** 푸시 알림 타입 allowlist */
  defaultTypes: readonly string[];
}

/**
 * 푸시 타입 목록만 교체하고, 기존 배열에서 푸시 UI가 관리하지 않는 항목
 * (텔레그램 마커·텔레그램 이벤트 키, 향후 추가될 미지의 키)은 그대로 승계한다.
 */
export function mergePushEnabledTypes(input: MergePushEnabledTypesInput): string[] {
  const defaults = new Set<string>(input.defaultTypes);

  const incoming = input.incoming
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0);

  const preserved = Array.isArray(input.existing)
    ? input.existing
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
        .filter((item) => !defaults.has(item))
    : [];

  const merged: string[] = [];
  const seen = new Set<string>();
  for (const item of [...incoming, ...preserved]) {
    if (seen.has(item)) continue;
    seen.add(item);
    merged.push(item);
  }

  return merged;
}
