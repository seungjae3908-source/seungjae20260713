import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * 설정 팝업(모달) UI 통일 계약.
 * - 자동매매/계좌연동/환경설정 팝업은 같은 헤더(좌: 뒤로가기, 우: X)를 공용 컴포넌트로 쓴다.
 * - 팝업 배경은 화이트(daylight) 테마 토큰만 쓴다 → 하드코딩 다크 색상 금지.
 * - 저장 성공은 공통 "저장되었습니다." + [확인] 팝업으로 알린다.
 */
function resolveRepositoryRoot(): string {
  let dir = process.cwd();
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(path.join(dir, 'stock-analyzer/package.json')) && existsSync(path.join(dir, 'api-server/package.json'))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error(`repository root not found from ${process.cwd()}`);
}

const repositoryRoot = resolveRepositoryRoot();
const read = (relative: string) => readFileSync(path.join(repositoryRoot, relative), 'utf8');

const MODALS = [
  'stock-analyzer/src/components/auto-trade-modal.tsx',
  'stock-analyzer/src/components/account-link-modal.tsx',
  'stock-analyzer/src/components/settings-modal.tsx',
];

test('세 설정 팝업이 모두 공용 헤더(뒤로가기·X)를 사용한다', () => {
  for (const file of MODALS) {
    const source = read(file);
    assert.match(source, /from '@\/components\/ui\/modal-header'/, `${file} 가 공용 헤더를 쓰지 않는다`);
    assert.match(source, /<ModalHeader/, `${file} 에 <ModalHeader> 가 없다`);
    assert.match(source, /backTestId=/, `${file} 에 뒤로가기 버튼 testId 가 없다`);
    assert.match(source, /closeTestId=/, `${file} 에 닫기 버튼 testId 가 없다`);
  }
});

test('공용 헤더는 뒤로가기와 X 를 같은 클래스로 렌더한다', () => {
  const header = read('stock-analyzer/src/components/ui/modal-header.tsx');
  assert.match(header, /MODAL_HEADER_BUTTON_CLASS =/);
  assert.match(header, /<ArrowLeft/);
  assert.match(header, /<X/);
  // 두 버튼이 같은 상수를 쓴다(디자인·크기 동일 보장)
  const uses = header.match(/className=\{MODAL_HEADER_BUTTON_CLASS\}/g) ?? [];
  assert.equal(uses.length, 2, '뒤로가기·X 두 버튼 모두 공용 클래스를 써야 한다');
});

test('자동매매 팝업에 하드코딩 다크 색상이 남아있지 않다', () => {
  const source = read('stock-analyzer/src/components/auto-trade-modal.tsx');
  for (const forbidden of ['#0A0C11', '#101319', '#171B23', '#141822', '#12161F', 'text-white', 'border-white/10']) {
    assert.equal(source.includes(forbidden), false, `다크 하드코딩 색상이 남아 있다: ${forbidden}`);
  }
  assert.match(source, /bg-card/);
});

test('팝업은 화면 정중앙 정렬을 쓴다', () => {
  for (const file of MODALS) {
    assert.match(read(file), /fixed inset-0[^"]*items-center justify-center/, `${file} 팝업이 중앙 정렬이 아니다`);
  }
});

test('저장 성공은 공통 "저장되었습니다." + [확인] 팝업으로 알린다', () => {
  const dialog = read('stock-analyzer/src/components/ui/save-confirm-dialog.tsx');
  assert.match(dialog, /SAVE_CONFIRM_TITLE = '저장되었습니다\.'/);
  assert.match(dialog, /data-testid="save-confirm-ok"/);
  assert.match(dialog, />\s*확인\s*</);
  assert.match(read('stock-analyzer/src/components/auto-trade-modal.tsx'), /<SaveConfirmDialog/);
});

test('팝업 표면은 불투명하고 헤더 제목은 가운데 정렬이다', () => {
  const settings = read('stock-analyzer/src/lib/settings.tsx');
  assert.match(settings, /--card-alpha', '1'/, '팝업·카드 표면이 반투명이면 뒤 차트가 비친다');
  const header = read('stock-analyzer/src/components/ui/modal-header.tsx');
  assert.match(header, /grid-cols-\[44px_minmax\(0,1fr\)_44px\]/);
  assert.match(header, /text-center/);
  for (const file of ['stock-analyzer/src/components/auto-trade-modal.tsx', 'stock-analyzer/src/components/account-link-modal.tsx']) {
    assert.match(read(file), /data-testid="[^"]*-modal"[\s\S]{0,200}bg-card|rounded-\[22px\] border border-card-border bg-card/);
    assert.equal(read(file).includes('rounded-[22px] border border-card-border bg-background'), false, `${file} 팝업이 투명 배경이다`);
  }
});

test('첫 로딩 빈 화면·MTF 그리드 틀어짐·말풍선 단어 잘림 방지', () => {
  const dataState = read('stock-analyzer/src/components/data-state.tsx');
  assert.match(dataState, /화면을 불러오는 중입니다\./);
  assert.equal(dataState.includes("bg-muted/40"), false);
  const console = read('stock-analyzer/src/components/pixel/trading-console.tsx');
  assert.match(console, /repeat\(auto-fit, minmax\(160px, 1fr\)\)/);
  const office = read('stock-analyzer/src/components/pixel/research-office.tsx');
  assert.match(office, /wordBreak: 'keep-all'/);
});
