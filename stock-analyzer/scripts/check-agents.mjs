import { chromium } from '@playwright/test';
const BASE='http://127.0.0.1:8080';
const b=await chromium.launch({executablePath:'/usr/bin/chromium-browser',args:['--no-sandbox']});
const p=await b.newPage({viewport:{width:1600,height:1100}});
p.on('response',async r=>{ if(r.url().includes('/api/')) console.log('RES',r.status(),r.url().replace(BASE,''),(await r.text().catch(()=>'')).slice(0,90).replace(/\n/g,' ')); });
p.on('requestfailed',r=>{ if(r.url().includes('/api/')) console.log('FAIL',r.url().replace(BASE,''),r.failure()?.errorText); });
await p.goto(`${BASE}/`,{waitUntil:'domcontentloaded'});
const f=p.getByPlaceholder('한글·영문·숫자 2~20자'); await f.waitFor({state:'visible',timeout:60000});
await f.fill('lsj2189'); await p.getByPlaceholder('8자 이상').fill('tmdwo2189!');
await p.locator('button',{hasText:'로그인'}).last().click(); await p.waitForTimeout(4000);
console.log('--- after login ---');
for (let i=0;i<8;i++){
  await p.waitForTimeout(5000);
  const st=await p.locator('[data-testid="agent-board-status"]').innerText().catch(()=>'none');
  const m=await p.$$eval('[data-testid^="agent-metric-"]',els=>els.filter(e=>e.getAttribute('data-testid')!=='agent-metric-grid').length);
  console.log(`t+${(i+1)*5}s status="${st.replace(/\n/g,' ').slice(0,50)}" metrics=${m}`);
}
await b.close();
