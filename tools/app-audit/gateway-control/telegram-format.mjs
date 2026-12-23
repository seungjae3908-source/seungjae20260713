/**
 * telegram-format.mjs — 텔레그램 평문 레이아웃 정리(단일 규칙).
 *
 * 왜 모듈로 뺐나(사용자 요구 2026-12-07: "줄바꿈. 글씨정렬해서 보내게 해줘"):
 *   - 답변이 나가는 경로가 두 개다. ①게이트웨이 답변(own-gateway) ②PC 세션 미러(mirror-tap).
 *   - 두 경로가 서로 다른 정리를 하면 같은 방에서 보기가 달라진다. 그래서 **한 함수**만 쓴다.
 *
 * 규칙:
 *   - 마크다운 기호(`**`, 백틱, `#`, `|`)는 텔레그램 일반 텍스트에서 글자로 노출되므로 걷어낸다.
 *   - 구조는 살린다: 제목 → `■`, 목록 → `•`/`1.`(들여쓰기 유지), 표 → 항목 줄.
 *   - 줄바꿈: 한 줄이 너무 길면 문장 단위로 끊고, 섹션 사이는 빈 줄 1개로 띄운다.
 *   - 길면 한 화면(기본 3,400자)에 맞춰 자르고, 잘린 사실을 알린다.
 *
 * 정렬에 대한 정직한 한계:
 *   - 텔레그램은 비례폭 폰트라 공백 패딩으로 열을 맞출 수 없다(모바일에서 어긋난다).
 *     그래서 표는 "항목: 값" 한 줄씩으로 편다. 이게 어떤 화면에서도 깨지지 않는다.
 */

/** 이 길이를 넘는 문장 뭉치는 문장 단위로 줄을 끊는다. */
const SENTENCE_SPLIT_MIN = 120;
/** 코드/경로가 섞인 줄은 함부로 자르지 않는다. */
const NON_BREAKABLE = /(^|\s)(```|`|\/|~\/|\$ |sudo |systemctl |node |git )/u;

/** 마크다운 인라인 기호 제거(별표·백틱이 글자로 보이지 않게). */
function stripInlineMarks(text) {
  return String(text)
    .replace(/\*\*([^*\n]+)\*\*/gu, '$1')
    .replace(/__([^_\n]+)__/gu, '$1')
    .replace(/~~([^~\n]+)~~/gu, '$1')
    .replace(/`([^`\n]+)`/gu, '$1');
}

function normalizeIndent(ws) {
  const width = Math.min(6, String(ws ?? '').replace(/\t/gu, '  ').length);
  return ' '.repeat(Math.round(width / 2) * 2);
}

/** `| a | b |` 한 줄을 셀로 나눈다(구분선이면 null). */
function parseTableRow(line) {
  if (!line.includes('|')) return null;
  const cells = line.trim().replace(/^\|/u, '').replace(/\|$/u, '').split('|').map((cell) => cell.trim());
  if (cells.length < 2) return null;
  if (cells.every((cell) => /^:?-{2,}:?$/u.test(cell))) return { separator: true, cells: [] };
  return { separator: false, cells };
}

/**
 * 마크다운 표를 텔레그램 줄로 편다.
 * 헤더는 `■ 항목 → 항목`, 각 행은 `• 값: 값`(2열) 또는 `• 값 · 값`(3열 이상).
 */
function tableToLines(headerCells, rows) {
  const out = [];
  if (headerCells.length > 0) out.push(`■ ${headerCells.join(' → ')}`);
  for (const cells of rows) {
    if (cells.length === 0) continue;
    out.push(cells.length === 2 ? `• ${cells[0]}: ${cells[1]}` : `• ${cells.join(' · ')}`);
  }
  return out;
}

/**
 * 한 줄이 긴 문장 뭉치면 문장 단위로 끊는다.
 * (모델이 한 문단으로 몰아 쓸 때 텔레그램에서 벽처럼 보이는 문제)
 */
function breakLongLine(line) {
  const text = line.trimEnd();
  if (text.length < SENTENCE_SPLIT_MIN) return [text];
  if (/^\s*(•|\d+\.)\s/u.test(text)) return [text];          // 목록은 그대로
  if (/:\s*$/u.test(text) || NON_BREAKABLE.test(text)) return [text];
  const parts = text.split(/(?<=[.!?。])\s+/u).filter(Boolean);
  return parts.length > 1 ? parts : [text];
}

/** 목록 블록 앞뒤로 빈 줄 1개를 둔다(문단과 섞여 뭉개지는 문제). */
function spaceLists(lines) {
  const out = [];
  const isBullet = (line) => /^\s*(•|\d+\.)\s/u.test(line);
  for (const line of lines) {
    const prev = out[out.length - 1];
    const blank = line.trim() === '';
    if (!blank && prev !== undefined && prev.trim() !== '') {
      const prevBullet = isBullet(prev);
      const curBullet = isBullet(line);
      const curHeading = /^■\s/u.test(line);
      if ((curBullet && !prevBullet) || (prevBullet && !curBullet) || curHeading) out.push('');
    }
    out.push(line);
  }
  return out;
}

/**
 * 텔레그램 표시용 정리.
 * @param {string} raw
 * @param {{maxChars?: number}} [options]
 * @returns {string}
 */
export function formatTelegramText(raw, { maxChars = 3_400 } = {}) {
  let text = String(raw ?? '');
  if (!text.trim()) return '';
  text = text.replace(/\r\n/gu, '\n');

  // 코드펜스는 내용만 남긴다(펜스 기호가 그대로 보이면 지저분하다).
  text = text.replace(/^\s*```[\w-]*\s*$/gmu, '');

  const source = text.split('\n');
  const lines = [];
  for (let i = 0; i < source.length; i += 1) {
    const line = source[i];
    // 표: 헤더 + 구분선 + 행들
    const head = parseTableRow(line);
    if (head && !head.separator) {
      const next = parseTableRow(source[i + 1] ?? '');
      if (next?.separator) {
        const rows = [];
        let j = i + 2;
        for (; j < source.length; j += 1) {
          const row = parseTableRow(source[j]);
          if (!row || row.separator) break;
          rows.push(row.cells);
        }
        lines.push(...tableToLines(head.cells, rows));
        i = j - 1;
        continue;
      }
      // 구분선이 없는 파이프 줄은 한 줄로 접는다(파이프 노출 금지).
      lines.push(`• ${head.cells.join(' · ')}`);
      continue;
    }

    // 제목: `## 제목` → `■ 제목`
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/u);
    if (heading) {
      lines.push(`■ ${stripInlineMarks(heading[1]).trim()}`);
      continue;
    }

    // 목록 기호 통일(중첩 들여쓰기 유지)
    let normalized = stripInlineMarks(line);
    normalized = normalized.replace(/^(\s*)[-*+]\s+/u, (_all, ws) => `${normalizeIndent(ws)}• `);
    normalized = normalized.replace(/^(\s*)(\d+)[.)]\s+/u, (_all, ws, num) => `${normalizeIndent(ws)}${num}. `);
    normalized = normalized.replace(/[ \t]+$/u, '');
    lines.push(normalized);
  }

  const broken = lines.flatMap((line) => (line.trim() === '' ? [''] : breakLongLine(line)));
  const spaced = spaceLists(broken);
  let out = spaced.join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .replace(/[ \t]+$/gmu, '')
    .trim();

  if (out.length > maxChars) {
    const cut = out.slice(0, maxChars);
    const at = Math.max(cut.lastIndexOf('\n'), Math.floor(maxChars * 0.8));
    out = `${cut.slice(0, at).trim()}\n\n… (길어서 ${out.length - at}자 생략 · 전문은 서버 로그)`;
  }
  return out;
}
