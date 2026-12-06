# 스킬 · MCP 도구 운영 정리

작성: 2026-12-07 · 대상: `~/.agents/skills`(전역 스킬), `tools/ai-skill-*.mjs`, goose MCP 확장

## 1. 스킬이 어디서 오나

| 위치 | 개수(2026-12-07) | 적용 범위 | 비고 |
|---|---|---|---|
| `~/.agents/skills/*/SKILL.md` | 25 | 모든 goose 세션(PC·텔레그램) | 전역 |
| `<repo>/.agents/skills/*/SKILL.md` | 1 (`paper-forward-evidence-audit`) | 이 저장소에서 여는 세션 | 레포 전용 |
| goose 번들 | - | - | `goose-doc-guide`, `web-search` 등 내장 |

- 스킬은 **프롬프트 수준 지침**이다. 도구(MCP)와 다르다. 스킬이 떠도 실행 권한이 생기지 않는다.
- 새 스킬은 `~/.agents/skills/<name>/SKILL.md`(전역) 또는 `<repo>/.agents/skills/<name>/SKILL.md`(레포)에 둔다.
- 스킬 목록 확인: `node tools/ai-skill-cli.mjs list`

## 2. MCP 확장 (goose `config.yaml`)

| 이름 | 상태 | 실행 경로 | 용도 |
|---|---|---|---|
| `developer` | on | 번들 | 파일 수정·셸 |
| `analyze` | on | 번들 | 코드 구조(tree-sitter) |
| `github-readonly` | on | docker(읽기 전용) | GitHub 읽기 |
| `chrome-devtools` | on | `/opt/mcp/chrome-devtools` | 헤드리스 브라우저 디버깅 |
| `memory` | on | `/opt/mcp/memory` | 세션 간 지식그래프 |
| `context7` | on | `/opt/mcp/context7` | 최신 라이브러리 문서 조회 |

### context7 주의(2026-12-07 실측)

- 증상: `npx -y @upstash/context7-mcp@4.9.6` 경로에서 goose 초기화 실패 → 비활성.
- 원인: MCP 서버 자체 문제가 아니라 **npx 콜드스타트**가 goose 초기화 시간을 넘김.
  로컬 설치본으로 stdio 핸드셰이크(`initialize` → `tools/list`)를 직접 확인하면 4.7.3·4.9.6 모두 정상.
- 조치: `cmd: /usr/bin/node`, `args: /opt/mcp/context7/node_modules/@upstash/context7-mcp/dist/index.js` 로 교체.
- 검증: `goose run --with-extension "context7:/usr/bin/node /opt/mcp/context7/..." -t "context7=있음/없음"` → `context7=있음`.
- **텔레그램 세션은 세션에 저장된 확장 목록을 쓴다.** `sessions.db` 의 `extension_data` 에도 추가해야 한다
  (백업: `<stateRoot>/ai-dev-loop/control/session-<id>-extensions-*.json`).

## 3. `tools/ai-skill-cli.mjs` — 스킬을 무료 AI에 단발 주입

```bash
node tools/ai-skill-cli.mjs doctor          # 경로·키 존재 여부(값 미출력)·모델 allowlist
node tools/ai-skill-cli.mjs list [--json]   # 스킬 발견 결과
node tools/ai-skill-cli.mjs show <skill>    # SKILL.md 본문
node tools/ai-skill-cli.mjs ask --skill four-market-research \
     --provider groq|gemini --question "..." [--live]
```

안전 경계:
- **기본 dry-run.** `--live` 없이는 네트워크 호출 없음.
- 무료 승인 모델 allowlist 밖이면 fail-closed(유료 폴백 없음).
- 무료 쿼터 게이트(`research-production/src/free-ai-quota-gate-v1.mjs`) 사용: 인터벌당 1회, 429 백오프.
- API 키는 출력·기록하지 않는다.

## 3-1. `route` — 스킬 트리거(라우팅) 평가

스킬이 **엉뚱한 요청에 불리지 않는지**를 설명(description) 기준으로 측정한다.
질문 묶음을 한 번의 무료 모델 호출로 보내고, 응답 JSON을 채점한다(쿼터 1회).

```bash
node tools/ai-skill-cli.mjs route \
  --skills chart-analysis,signal-search,cost-model-approval,repo-preflight \
  --evals data/skill-cli/eval/skill-routing-4.v1.json \
  --provider gemini|groq --live
```

- 평가셋: `{id, query, expect}` 배열. `expect` 는 스킬명 또는 `none`(목록에 없는 스킬/일반 답변이 맞는 요청).
- 채점: 정확도, 부정 케이스 오탐(FP), 스킬별 hit/missed/falsePositive, 오답 목록.
- 증거: `data/skill-cli/routing/<시각>-<provider>.json`(예측+채점) + `routing.jsonl`(요약).
- 결과(2026-12-07, 4개 스킬 × 16문항 = 긍정 8 / 근접 오답 8):

| provider | model | 정확도 | 부정 오탐 | 비고 |
|---|---|---|---|---|
| gemini | gemini-3.5-flash-lite | 16/16 (1.000) | 0/8 | 4개 스킬 모두 hit 2/2 |
| groq | openai/gpt-oss-20b | - | - | 추론 토큰 소진으로 빈 응답(1차) → max_tokens 2000 상향 후 재시도 필요 |

- 한계: 설명 기반 라우팅 1회 측정이다. 실제 goose는 문맥·도구까지 보므로 완전한 대체는 아니다.

## 4. `tools/ai-skill-agent.mjs` — 읽기 전용 도구 루프

```bash
node tools/ai-skill-agent.mjs doctor
node tools/ai-skill-agent.mjs run --skill signal-search --provider groq \
     --task "tests/... 를 읽고 실행해 요약" [--live] [--max-steps 4]
```

허용 도구(그 외 없음): 파일 읽기, 디렉터리 목록, `rg` 검색, `node --test <repo 내 테스트>`, `node --check <repo 내 js/mjs>`.
- 쓰기·삭제 없음. 경로는 repo 밖으로 못 나가고 `.env`/`.git`/`node_modules` 접근 금지.
- 명령은 셸 문자열이 아니라 인자 배열로만 실행한다(주입 불가).

## 5. 상태·증거 파일

| 경로 | 내용 |
|---|---|
| `data/skill-cli/ledger.jsonl` | 요청/응답 해시·상태·응답 본문(append-only) |
| `data/skill-cli/agent-ledger.jsonl` | 에이전트 스텝 도구 호출·결과 요약 |
| `data/skill-cli/*/latest/free-ai-quota-gate-v1.json` | 무료 쿼터 게이트 현재 상태 |

- 원문 질문/스킬 본문은 **sha256** 으로 남긴다(비밀·대화 원문을 그대로 쌓지 않기 위해).
- `SKILL_CLI_STATE` 로 상태 경로를 바꿀 수 있다(테스트/격리 실행).

## 6. 점검 절차(문제 생겼을 때)

1. `node tools/ai-skill-cli.mjs doctor` — 키·모델·스킬 발견 상태.
2. `node tools/ai-skill-cli.mjs list` — 25개 전역 + 레포 스킬이 보이는지.
3. 특정 MCP가 안 붙으면: 로컬 설치본으로 stdio 핸드셰이크를 직접 확인
   (`initialize` → `tools/list`) 후, `config.yaml` 경로가 로컬인지 확인.
4. 텔레그램 세션만 안 붙으면: `sessions.db` 의 `extension_data` 를 확인(세션 저장 확장이 우선).

## 7. 남은 일

- 대표 스킬 3~5개 트리거 평가(`skill-creator`): 엉뚱한 요청에 불리는지/안 불리는지.
- 스킬별 "근거 파일" 링크 점검: 스킬이 인용하는 스크립트·문서가 실제로 존재하는지.
