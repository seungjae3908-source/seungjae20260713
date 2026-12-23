/**
 * R91 연속 실행 검증용 격리 픽스처 A — 운영 코드와 완전히 분리된 샌드박스 모듈.
 *
 * 이 파일은 앱 런타임에서 import 되지 않는다. ai-dev-loop 의
 * 선택 → 구현 → 테스트 → 교차검토 → 기록 → 다음 작업 흐름을
 * "실제 코드 변경"으로 검증하기 위한 최소 대상일 뿐이다.
 */

/** 숫자 목록의 산술 평균. 빈 배열은 null(0 으로 속이지 않는다). */
export function average(values) {
  if (values.length === 0) {
    return null;
  }

  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
