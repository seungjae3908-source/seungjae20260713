import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const run = (cmd, cmdArgs) => execFileSync(cmd, cmdArgs, { stdio: "inherit" });

mkdirSync("docs/research-loop", { recursive: true });
run("node", ["scripts/run-research-loop.js", ...args]);

let hyp = "";
let cycleMeta = {};
try {
  const cycle = JSON.parse(readFileSync("docs/research-loop/latest-cycle.json", "utf8"));
  hyp = String(cycle?.suggestion?.hypothesis || cycle?.hypothesis || "").trim();
  cycleMeta = {
    generatedAt: cycle?.generatedAt || null,
    target: cycle?.suggestion?.target || null,
    model: cycle?.suggestion?.model || null,
  };
} catch {}

if (hyp) {
  execFileSync("node", ["scripts/apply-hypothesis-params.js", "apply", hyp], { stdio: "inherit" });
} else {
  execFileSync("node", ["scripts/apply-hypothesis-params.js", "apply"], { stdio: "inherit" });
}

let gate = "PASS";
try {
  run("npm", ["run", "check"]);
  run("npm", ["run", "test:temporal"]);
  console.log("AUTO_LOOP_GATE: PASS");
} catch {
  gate = "ROLLBACK";
  console.error("AUTO_LOOP_GATE: FAIL -> rolling back");
  try {
    execFileSync("node", ["scripts/apply-hypothesis-params.js", "rollback"], { stdio: "inherit" });
  } catch {}
  appendFileSync("docs/research-loop/history.jsonl", JSON.stringify({ ts: new Date().toISOString(), gate, ...cycleMeta }) + "\n");
  process.exit(1);
}

let activeParams = null;
try {
  activeParams = JSON.parse(readFileSync("docs/research-loop/active-params.json", "utf8"));
} catch {}
appendFileSync("docs/research-loop/history.jsonl", JSON.stringify({ ts: new Date().toISOString(), gate, ...cycleMeta, activeParams }) + "\n");
