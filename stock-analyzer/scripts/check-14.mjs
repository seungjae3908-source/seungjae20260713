import { chromium } from '@playwright/test';
const BASE='http://127.0.0.1:8080';
const b=await chromium.launch({executablePath:'/usr/bin/chromium-browser',args:['--no-sandbox']});
const p=await b.newPage({viewport:{width:1600,height:1100}});
await p.goto(`${BASE}/`,{waitUntil:'domcontentloaded'});
const f=p.getByPlaceholder('한글·영문·숫자 2~20자'); await f.waitFor({state:'visible',timeout:60000});
await f.fill('lsj2189'); await p.getByPlaceholder('8자 이상').fill('tmdwo2189!');
await p.locator('button',{hasText:'로그인'}).last().click(); await p.waitForTimeout(12000);
const ids=await p.$$eval('[data-testid^="office-desk-"]',els=>els.map(e=>e.getAttribute('data-testid').replace('office-desk-','')));
console.log('desks',ids.length,ids.join(','));
let empty=[];
for(const id of ids){
  await p.locator(`[data-testid="office-desk-${id}"]`).click();
  await p.waitForTimeout(7000);
  const name=await p.locator('[data-testid="agent-board-name"]').innerText().catch(()=>'?');
  const status=(await p.locator('[data-testid="agent-board-status"]').innerText().catch(()=>'none')).replace(/\n/g,' ');
  const metrics=await p.$$eval('[data-testid^="agent-metric-"]',els=>els.filter(e=>e.getAttribute('data-testid')!=='agent-metric-grid').map(e=>e.innerText.replace(/\n/g,':')));
  const details=await p.locator('[data-testid="agent-board-detail"] li').allInnerTexts().catch(()=>[]);
  console.log(`${id} | ${name} | status="${status.slice(0,55)}" | metrics=${metrics.length} details=${details.length}`);
  if(metrics.length) console.log('   M:',JSON.stringify(metrics.slice(0,5)));
  if(details.length) console.log('   D:',JSON.stringify(details.slice(0,3).map(d=>d.replace(/\n/g,' ').slice(0,60))));
  if(metrics.length===0&&details.length===0) empty.push(id);
}
console.log('EMPTY:',empty.join(',')||'none');
await b.close();
