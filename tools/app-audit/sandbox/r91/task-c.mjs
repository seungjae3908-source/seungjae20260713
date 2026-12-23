/**
 * R91 연속 실행 검증용 격리 픽스처 C — 운영 코드와 분리된 샌드박스 모듈.
 */

/**
 * 행 목록을 size 단위로 나눈다.
 * 규칙: size 가 양의 정수가 아니면 RangeError, 빈 배열은 [], 마지막 조각은 남는 만큼.
 */
export function chunkRows(rows, size) {
  if (!Number.isInteger(size) || size <= 0) {
    throw new RangeError('size must be a positive integer');
  }

  const chunks = [];
  for (let i = 0; i < rows.length; i += size) {
    chunks.push(rows.slice(i, i + size));
  }
  return chunks;
}
