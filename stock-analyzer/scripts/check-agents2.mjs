import { chromium } from '@playwright/test';
const BASE='http://127.0.0.1:8080';
const b=await chromium.launch({executablePath:'/usr/bin/chromium-browser',args:['--no-sandbox']});
const p=await b.newPage({viewport:{width:1600,height:1100}});
p.on('response',async r=>{const u=r.url();
 if(/crypto\/(spot|futures)\/tickers|scanner\/crypto|market\/(alerts|movers)|market\/recommendations/.test(u)){
   const t=await r.text().catch(()=>'');
   console.log('RES',r.status(),u.replace(BASE,'').slice(0,90),'len='+t.length,t.slice(0,70).replace(/\n/g,' '));}});
p.on('requestfailed',r=>{ if(/crypto|scanner|market\/alerts|market\/movers|recommendations/.test(r.url())) console.log('FAIL',r.url().replace(BASE,'').slice(0,90),r.failure()?.errorText);});
await p.goto(`${BASE}/`,{waitUntil:'domcontentloaded'});
const f=p.getByPlaceholder('한글·영문·숫자 2~20자'); await f.waitFor({state:'visible',timeout:60000});
await f.fill('lsj2189'); await p.getByPlaceholder('8자 이상').fill('tmdwo2189!');
await p.locator('button',{hasText:'로그인'}).last().click(); await p.waitForTimeout(20000);
for(const id of ['us','spot','futures','events']){
  await p.locator(`[data-testid="office-desk-${id}"]`).click();
  console.log('--- clicked',id);
  await p.waitForTimeout(16000);
  const st=(await p.locator('[data-testid="agent-board-status"]').innerText().catch(()=>'none')).replace(/\n/g,' ');
  const m=await p.$$eval('[data-testid^="agent-metric-"]',els=>els.filter(e=>e.getAttribute('data-testid')!=='agent-metric-grid').length);
  console.log(id,'=>',st.slice(0,60),'metrics',m);
}
await b.close();
