/** proc-table 단위 테스트 — /proc 파싱과 pid 재사용 판별. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

import { parseStat, readProcEntry, isSameProcess, collectTree } from './proc-table.mjs';

test('parseStat 은 comm 의 공백/괄호를 견디고 starttime(22번째)을 읽는다', () => {
  const raw = '4242 (node (worker) x) S 1 4242 4242 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 987654 1000 100 0 0 0 0';
  const parsed = parseStat(raw);
  assert.equal(parsed.pid, 4242);
  assert.equal(parsed.comm, 'node (worker) x');
  assert.equal(parsed.state, 'S');
  assert.equal(parsed.ppid, 1);
  assert.equal(parsed.pgid, 4242);
  assert.equal(parsed.starttime, 987654);
});

test('parseStat 은 잘린 입력에서 null 을 돌려준다(추측 금지)', () => {
  assert.equal(parseStat(''), null);
  assert.equal(parseStat('garbage'), null);
});

test('자기 프로세스는 살아 있고 starttime 이 일치한다', () => {
  const self = readProcEntry(process.pid);
  assert.ok(self && self.pid === process.pid);
  const check = isSameProcess(process.pid, self.starttime);
  assert.equal(check.alive, true);
  assert.equal(check.reused, false);
});

test('starttime 이 다르면 pid 재사용으로 판정해 살아있는 것으로 보지 않는다', () => {
  const self = readProcEntry(process.pid);
  const check = isSameProcess(process.pid, Number(self.starttime) + 12345);
  assert.equal(check.reused, true);
  assert.equal(check.alive, false);
});

test('collectTree 는 자식의 자식까지 수집한다(손자 포함)', async () => {
  // 부모 → 자식 → 손자 구조를 실제로 만든다.
  const script = `
    const { spawn } = require('node:child_process');
    const grand = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    console.log(grand.pid);
    setInterval(()=>{}, 1000);
  `;
  const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const grandPid = await new Promise((done) => {
      parent.stdout.once('data', (chunk) => done(Number(String(chunk).trim())));
      setTimeout(() => done(0), 4000);
    });
    const tree = collectTree([parent.pid]);
    const pids = tree.map((entry) => entry.pid);
    assert.ok(pids.includes(parent.pid), '부모 포함');
    assert.ok(grandPid > 0 && pids.includes(grandPid), '손자 포함');
  } finally {
    parent.kill('SIGKILL');
  }
});
