import { chromium } from '@playwright/test';
const BASE='https://lsj119.com';
const b=await chromium.launch({executablePath:'/usr/bin/chromium-browser',args:['--no-sandbox','--disable-dev-shm-usage']});
const ctx=await b.newContext(); const p=await ctx.newPage();
await p.goto(BASE+'/',{waitUntil:'domcontentloaded'}); await p.waitForTimeout(3500);
await p.getByLabel('아이디').first().fill('test');
await p.getByLabel('비밀번호').first().fill('12341234');
await p.getByRole('button',{name:'로그인',exact:true}).first().click();
await p.waitForTimeout(6000);
const keys=await p.evaluate(()=>Object.keys(localStorage));
const tok=await p.evaluate(()=>{for(const k of Object.keys(localStorage)){if(k.includes('auth-token')){try{const v=JSON.parse(localStorage.getItem(k));return v.access_token||v.currentSession?.access_token||''}catch{return localStorage.getItem(k)}}}return ''});
console.log('keys=',keys.join(','),'token_len=',tok.length);
const paths=['/api/market-intelligence/news-disclosure','/api/news/market-intelligence/news-disclosure','/api/scanner/market-intelligence/news-disclosure','/api/news/005930'];
const out=await p.evaluate(async({paths,tok})=>{
  const r=[];
  for(const path of paths){
    const res=await fetch(path+'?market=KR&ticker=005930',{headers:tok?{Authorization:'Bearer '+tok}:{}});
    r.push(`${res.status} ${path} :: ${(await res.text()).slice(0,1200)}`);
  }
  return r;
},{paths,tok});
console.log(out.join('\n'));
await b.close();
