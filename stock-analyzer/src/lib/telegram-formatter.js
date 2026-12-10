const SHORT = new Set(["조회","삭제","취소","저장","테스트","해제","연결","수정","확인","대표 해제"]);
function formatTelegramMessage(raw) {
  if (!raw || typeof raw !== "string") return "";
  const lines = raw.replace(/\r\n?/g, "\n").replace(/\t+/g, " ").replace(/ {2,}/g, " ").split("\n").map((s) => s.trim());
  const out = [];
  let buf = [];
  const flush = () => { if (buf.length) { out.push("- " + buf.join(" · ")); buf = []; } };
  for (const line of lines) {
    if (!line) { flush(); if (out.length && out[out.length - 1] !== "") out.push(""); continue; }
    const m = line.match(/^(?:\* -|\*+|•|-)\s*(.*)$/);
    if (m) {
      const c = m[1].trim();
      if (!c) continue;
      if (SHORT.has(c)) { buf.push(c); continue; }
      flush(); out.push("- " + c); continue;
    }
    if (SHORT.has(line) || (line.length <= 4 && !/[.!?。:]$/.test(line) && !line.includes(" "))) { buf.push(line); continue; }
    flush();
    const p = out.length - 1;
    if (p >= 0 && out[p] !== "" && !/^(?:\[|---|✓|⏰|💡)/.test(out[p]) && !/^(?:\[|---|✓|⏰|💡|- )/.test(line) && !/[.!?。…]$/.test(out[p])) {
      out[p] = (out[p] + " " + line).replace(/ {2,}/g, " ");
      continue;
    }
    out.push(line);
  }
  flush();
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
function escapeTelegramMarkdownV1(t) { return t ? String(t).replace(/([_*`\[])/g, "\\$1") : ""; }
module.exports = { formatTelegramMessage, escapeTelegramMarkdownV1 };
