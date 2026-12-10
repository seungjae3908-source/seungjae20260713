# 타입체크 규칙 (서버 메모리 4GB 제한 대응)

## 절대 금지
- `tsc -p tsconfig.json` (전체 검사) — 서버가 1시간+ 멈춤
- `npx tsc --noEmit` (옵션 없이) — 동일

## 허용
- 단일 파일만: `npx tsc --noEmit <파일경로>` (약 5~30초)
- 증분 컴파일: `npx tsc -p tsconfig.json --incremental` (한 번만, 5~10분)
- 스킵: 코드를 읽고 논리만 검토

## 대표님 명령 예시
- ❌ "타입체크 다 돌려"
- ✅ "수정한 파일만 npx tsc --noEmit <파일>로 확인해"
