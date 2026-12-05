// 제어 평면 실측용 장기 작업(SIGTERM 무시 + 손자 프로세스 생성).
// 목적: /stop 이 프로세스 그룹 전체를 실제로 종료하는지 확인한다. 실거래/자금 코드 없음.
import { spawn } from 'node:child_process';

const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], { stdio: 'ignore' });
process.stdout.write(`grandchild ${child.pid}\n`);
process.on('SIGTERM', () => { /* 일부러 무시 → SIGKILL 경로 강제 */ });
setInterval(() => { process.stdout.write('tick\n'); }, 5000);
