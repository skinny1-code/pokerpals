import {chromium} from "playwright";
import assert from "node:assert/strict";
const browser=await chromium.launch({headless:true});
try {
 const pages=[],errors=[];
 for(let i=0;i<8;i++){
  const c=await browser.newContext(),p=await c.newPage();p.on("pageerror",e=>errors.push(e.message));pages.push(p);
  await p.goto(i?pages[0].url():"http://127.0.0.1:4663/?server=http%3A%2F%2F127.0.0.1%3A4663");
  await p.waitForSelector(".seat.self",{timeout:30000});
 }
 for(const p of pages)await p.waitForFunction(()=>document.querySelector(".felt")?.textContent?.includes("8/8"),{},{timeout:30000});
 for(const p of pages){
  await p.locator('button[data-act="4"]').click();
  await p.waitForFunction(()=>document.querySelector('button[data-act="4"]')?.disabled,{},{timeout:10000});
 }
 for(const p of pages){
  await p.waitForFunction(()=>document.querySelector("#app")?.getAttribute("data-stage")==="preflop",{},{timeout:15000});
  assert.equal(await p.locator(".seat").count(),8);
  assert.equal(await p.locator(".seat:not(.self) .card.back").count(),14);
  assert.equal(await p.locator(".seat.self .card:not(.back)").count(),2);
 }
 for(let i=0;i<32;i++){
  const rev=await pages[0].locator("#app").getAttribute("data-rev");
  for(const p of pages)await p.waitForFunction(r=>document.querySelector("#app")?.getAttribute("data-rev")===r,rev,{timeout:10000});
  const active=[];for(const p of pages)if((await p.locator("#notice").innerText()).startsWith("Your turn"))active.push(p);
  assert.equal(active.length,1);
  await active[0].locator('button[data-act="2"]').click();
  for(const p of pages)await p.waitForFunction(r=>document.querySelector("#app")?.getAttribute("data-rev")!==r,rev,{timeout:10000});
 }
 for(const p of pages){
  await p.waitForFunction(()=>document.querySelector("#app")?.getAttribute("data-stage")==="result",{},{timeout:10000});
  assert.equal(await p.locator(".felt .card").count(),5);
  assert.equal(await p.locator(".seat .card.back").count(),0);
  assert.equal(await p.locator(".seat .card").count(),16);
 }
 assert.deepEqual(errors,[]);
 console.log("PASS: eight isolated clients, all 32 actions, private hole cards, five-card showdown.");
} finally {await browser.close()}
