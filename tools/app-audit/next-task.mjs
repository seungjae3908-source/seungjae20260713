/**
 * 3차 이후 자율 루프의 "재실행 인터페이스".
 * docs/app-audit-next-queue.json 을 읽어 지금 집어들 수 있는 작업 1건을 출력한다.
 *
 * 규칙: 승인 불필요(approvalRequired=false) + 상태 OPEN → 우선순위 순.
 *      없으면 exit 2 (승인 대기만 남음), --all 이면 전체 큐를 JSON 으로 출력.
 *
 * 사용: node tools/app-audit/next-task.mjs [--all] [--json]
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const queuePath = resolve(REPO, "docs/app-audit-next-queue.json");
if (!existsSync(queuePath)) {
  console.error("next queue missing — build-next-queue.mjs 는 동결(실행 금지). tools/app-audit/out/queue-backups/ 최신 백업에서 복원하거나 병합 라이터(queue-merge-writer.mjs)를 사용하세요.");
  process.exit(3);
}
const doc = JSON.parse(readFileSync(queuePath, "utf8"));
const args = process.argv.slice(2);
if (args.includes("--all")) {
  process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
  process.exit(0);
}
/**
 * 32차 교훈: OPEN + approvalRequired=false 이지만 blockedOn(외부 조건 대기)이 있는 항목을
 * 그대로 다시 집어들면 같은 실패를 무한 반복한다. blockedOn/blockedReason 이 있는 항목은
 * 승인 대기와 동일하게 "지금 실행 불가"로 취급하고 건너뛴다.
 */
const isBlockedByExternal = (item) =>
  Boolean(String(item.blockedOn ?? item.blockedReason ?? "").trim());
const runnable = (item) => item.status === "OPEN" && item.approvalRequired === false && !isBlockedByExternal(item);
const pick = doc.nextQueue.find(runnable);
if (!pick) {
  const blocked = doc.nextQueue.filter((item) => item.approvalRequired || isBlockedByExternal(item));
  console.error(`no runnable task; approval-gated/externally-blocked: ${blocked.map((b) => b.id).join(", ") || "none"}`);
  process.exit(2);
}
if (args.includes("--json")) process.stdout.write(`${JSON.stringify(pick, null, 2)}\n`);
else {
  process.stdout.write(`${pick.priority} ${pick.id} — ${pick.title}\n`);
  if (pick.runCommand) process.stdout.write(`  run: ${pick.runCommand}\n`);
  for (const a of pick.acceptance ?? []) process.stdout.write(`  - ${a}\n`);
}
