// api-server/src/tools/paper-forward-canonical-wiring-run.ts
var entry = process.env.PAPER_FORWARD_RUNTIME_ENTRY ?? "";
if (!entry) {
  console.error("[paper-forward-wiring] PAPER_FORWARD_RUNTIME_ENTRY missing");
  process.exit(66);
}
var mod = await import(entry);
if (typeof mod.runPaperForwardScheduleCli !== "function") {
  console.error("[paper-forward-wiring] runPaperForwardScheduleCli export missing");
  process.exit(66);
}
var result = await mod.runPaperForwardScheduleCli(process.env, {});
if (result && typeof result.then === "function") {
  const settled = await result;
  if (settled?.status) console.log("[paper-forward-wiring] status=" + settled.status);
}
