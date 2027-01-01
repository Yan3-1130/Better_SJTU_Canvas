// Optional end-to-end checks. Use a temporary Chromium profile, never the user's browser.
const { chromium } = require('playwright');
const { pathToFileURL } = require('node:url');
const { resolve } = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const folder = resolve(__dirname, '../app');

test('时间轴、跨日事项、定时简报和导入', async t => {
  const browser = await chromium.launch({channel:process.env.CAMPUS_TEST_BROWSER||'chromium',headless:true});
  t.after(()=>browser.close());
  const p = await browser.newPage({timezoneId:'Asia/Shanghai', locale:'zh-CN',viewport:{width:1340,height:860}});
  const url = pathToFileURL(resolve(folder, 'index.html')).href;
  const errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  const c=async sel=>{await p.locator(sel).first().click();await p.evaluate(()=>navigator.locks.request("campus.timeline.v1",()=>null))}, press=act=>c('[data-act="'+act+'"]');
  const fill=(name,v)=>p.locator('[name="'+name+'"]').fill(v);
  const submit=()=>c('#panel [type=submit]'); const dismiss=()=>p.keyboard.press('Escape');
  const until=async selector=>p.locator(selector).first().waitFor();
  const data=()=>p.evaluate(()=>JSON.parse(localStorage.getItem("campus.timeline.v1")));
  await p.clock.install({time:new Date("2026-12-30T19:58:01+08:00")});
  await p.goto(url);
  await until('.slot');
  assert.equal(await p.locator('.slot').count(),4);
  await c('#classes');assert.equal(await p.locator('.course').count(),0);await p.reload();await until('.slot');
  assert.equal(await p.locator('#classes').isChecked(),false);
  await c('#classes');
  await c('.event-card[data-id=example-hw]');await c('summary');assert.ok(await p.locator('details p').isVisible());
  await c('dialog [data-act=toggle]');await until('.slot.completed');await c('#toast [data-act=toggle]');
  assert.equal(await p.locator('.slot.completed').count(),0);
  await press("next");assert.equal(await p.locator('#picker').inputValue(),'2027-01-06');await press("today");
  await press('add');await fill('title','跨年讨论');await c('.extras summary');await fill('endDate','2027-01-02');await fill('time','20:00');await fill('place','图书馆');await submit();await until('.event-card');assert.ok(!((await data()).demo));
  await c('.event-card');await press('edit');await fill('title','改后讨论');await submit();
  assert.equal((await data()).items[0].title,'改后讨论');
  await press('add');await p.locator('#kind').selectOption('course');await fill('title','机械设计');await fill('time','08:00');await fill('weeks','9');await submit();
  assert.equal((await data()).items.length,10);
  await press("add");await p.locator('#kind').selectOption('task');await fill('title','数学作业');await fill('time','21:00');await submit();await until('#feed .mark');
  assert.equal(Object.keys((await data()).sent).length,1);
  await press("brief");await until('#panel .facts');assert.equal((await data()).reports.length,0);await dismiss();
  await p.clock.fastForward(122000);
  await p.waitForFunction(()=>JSON.parse(localStorage.getItem("campus.timeline.v1")).reports.length===1);
  await p.reload();await until('.slot');assert.equal((await data()).reports.length,1);
  await press("settings");await p.locator('#prefs [type="time"]').fill('21:00');await submit();await p.reload();await until('.slot');assert.equal((await data()).digestTime,'21:00');
  await p.clock.fastForward(3650000);assert.equal((await data()).reports.length,1);
  await press("import");
  await p.locator('#courseFile').setInputFiles({name:"schedule.ics",mimeType:"text/calendar",buffer:Buffer.from('BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:导入课程\nLOCATION:东上院 101\nDTSTART:20270105T080000\nDTEND:20270105T094000\nRRULE:FREQ=WEEKLY;COUNT=4\nEND:VEVENT\nEND:VCALENDAR')});
  await until('#inspection b');await press('importSave');await until('[data-id="import-0"]');assert.equal((await data()).imported.length,4);assert.equal((await data()).items.length,11);
  await press("import");await p.locator('#courseFile').setInputFiles({name:'bad.json',mimeType:'application/json',buffer:Buffer.from('[{]')});
  await p.locator('#message').filter({hasText:'JSON'}).waitFor();assert.ok(await p.locator('#importSave').isDisabled());assert.equal((await data()).imported.length,4);await dismiss();
  await press('today');await c('.slot.gather button');await press("remove");await press('delete');assert.equal((await data()).items.length,10);
  await press('import');await press('clearAsk');await press('clear');assert.equal((await data()).imported.length,0);
  await press('inbox');await c('[data-act=filter][data-id=tasks]');await c('#panel .mark');await dismiss();
  assert.ok((await data()).items.at(-1).done);
  await p.setViewportSize({width:393,height:852});await press('add');await fill('title','<svg onload="bad">');await submit();await until('.slot.gather');assert.ok((await p.locator('.slot.gather').innerText()).includes('<svg'));
  assert.equal(await p.locator('svg[onload]').count(),0);
  for (const width of [320,393,768,1340]) {
    await p.setViewportSize({width,height:850});
    const spill=await p.evaluate(()=>document.documentElement.scrollWidth > document.documentElement.clientWidth);
    assert.equal(spill,false);
  }
  assert.deepEqual(errors,[]);
});

test("两端模拟 HTTP 的三轮导出由原网页导入，逐条核对变化与恢复",async t=>{
  const {campus}=require("./sync-fixture.cjs");
  const fixture=campus(t);
  const browser=await chromium.launch({channel:process.env.CAMPUS_TEST_BROWSER||'chromium',headless:true});
  t.after(()=>browser.close());
  const p=await browser.newPage({timezoneId:'Asia/Shanghai'});
  p.setDefaultTimeout(5000);
  await p.goto(pathToFileURL(resolve(folder,"index.html")).href);
  const panel=p.locator('#panel'),sources=p.locator('[data-act=sources]');
  for(const round of [1,2,3]){
    const {result}=await fixture.run(round);
    assert.equal(result.status,round===2?"partial":"ok");
    await sources.click();
    await p.locator('#messagesFile').setInputFiles(fixture.file("校园消息.json"));
    await p.locator('#acceptMessages').click();
    await panel.waitFor({state:"hidden"});
    await sources.click();
    const status=await panel.innerText();
    assert.equal(status.includes("部分成功"),round===2);
    assert.equal(status.includes("沿用旧数据"),round===2);
    assert.equal(await panel.locator(".source-block").count(),5);
    if(round===2){
      await panel.getByText(/最近一次导入的变化/).click();
      assert.match(await panel.innerText(),/改期.*同名任务/);
    }
    await p.keyboard.press("Escape");
    const visible=[];
    for(const key of ["canvas","learning-71","learning-72","learning-bulletin-71","learning-bulletin-72"]){
      await sources.click();
      await panel.locator('[data-act=source-list][data-id="'+key+'"]').click();
      visible.push(...await panel.locator(".feed-item .title").allInnerTexts());
      await p.keyboard.press("Escape");
    }
    assert.deepEqual(visible.sort(),["个人计划笔记","独立待办","同名任务","同名任务","公告71","公告72"].sort());
  }
});

test('扩展在关闭时间轴页面后由真实浏览器闹钟生成简报，重复检查不再生成', async t => {
  const context = await chromium.launchPersistentContext('', {
    channel:'chromium', headless:true,
    args:['--disable-extensions-except='+folder, '--load-extension='+folder]
  });
  t.after(()=>context.close());
  const worker=context.serviceWorkers()[0] || await context.waitForEvent('serviceworker',{timeout:10000});
  const p=await context.newPage();
  await p.goto(new URL('index.html',worker.url()).href);
  await p.locator('#mode').click();
  await p.locator('#mode').filter({hasText:'我的日程'}).waitFor();
  const access = await worker.evaluate(async()=>{
    const allowed=await chrome.permissions.contains({origins:['https://oc.sjtu.edu.cn/*']});
    return {allowed,reader:typeof readCanvas,parser:typeof Feeds.parse};
  });
  assert.deepEqual(access,{allowed:false,reader:'function',parser:'function'});
  const denied=await p.evaluate(()=>chrome.runtime.sendMessage({action:{type:'canvas-pull'}}));
  assert.match(denied.error,/尚未允许/);
  await p.locator('[data-act=sources]').click();
  assert.ok(await p.locator('button[data-act=pull]').isVisible());
  const item={provider:'learning',total:1,time:Date.now(),course:91,name:'测试课',tasks:[
    {taskId:10,taskName:'示例材料',requireFlag:0,doneFlag:0,endTime:'2026-12-23 00:00:00'}
  ]};
  await p.locator('#messagesFile').setInputFiles({name:'test.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify([item]))});
  await p.locator('#acceptMessages').click();
  await p.locator('#panel').waitFor({state:'hidden',timeout:5000});
  await p.locator('[data-act=sources]').click();
  assert.equal(await p.locator('.source-block').count(),1);
  await p.close();
  const alarm=await worker.evaluate(()=>chrome.alarms.get('check-due'));
  assert.equal(alarm.periodInMinutes,1);
  await worker.evaluate(async()=>{
    const s=Campus.initial();
    s.demo=false;s.digestTime='00:00';s.notifications=false;
    await chrome.storage.local.set({"campus.timeline.v1":s});
    await chrome.alarms.create('check-due',{when:Date.now()+1100,periodInMinutes:1});
  });
  let reports=0;
  for(let i=0;i<12 && !reports;i++){
    await new Promise(r=>setTimeout(r,500));
    reports=await worker.evaluate(async()=>(await chrome.storage.local.get('campus.timeline.v1'))['campus.timeline.v1'].reports.length);
  }
  assert.equal(reports,1);
  const repeat=await worker.evaluate(async()=>{const a=await Local.send({type:'tick'});return [a.state.reports.length,a.alerts.length]});
  assert.deepEqual(repeat,[1,0]);
});

test('生成页可见两班任务和公告、补充待办及回退，刷新解除旧标记并保留已读和完成', async t=>{
  const fs=require('node:fs'),os=require('node:os');
  const {syncOnce}=require('../collector/sync.cjs');
  const root=fs.mkdtempSync(resolve(os.tmpdir(),'timeline-page-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(resolve(root,'app'));
  for(const f of ['index.html','mark.svg','screen.css','campus.js','feeds.js','timetable.js','local.js','page.js']){
    fs.copyFileSync(resolve(folder,f),resolve(root,'app',f));
  }
  const now=Date.now()-60000;
  async function sync(round) {
    const time=now+round*1000;
    const bad=round===2;
    const courses=[71,72].map(aiCourseId=>({aiCourseId,taskStatus:'ok',bulletinStatus:bad&&aiCourseId===71?'network_error':'ok'}));
    return syncOnce({stateDir:resolve(root,'state'),outputDir:resolve(root,'out'),env:{},loadDotEnv:false,
      canvasReader:async()=>({provider:'canvas',time,courses:[{id:81,name:'示例'}],errors:[],assignments:[],notices:[],events:[],
        planned:[{id:1,type:'planner_note',title:'个人笔记'}],
        todo:bad?[]:[{course:81,id:3,type:'assignment',title:'独立待办',due:'2030-01-07T01:00:00Z'}],
        coverage:{status:bad?'partial':'complete',gaps:bad?[{id:'todo',status:'network_error'}]:[]}}),
      learningCollector:async()=>({courses,
        packs:courses.map(({aiCourseId:id})=>({key:'learning-'+id,pack:{time,provider:'learning',course:id,name:'班级'+id,total:1,
          tasks:[{taskId:1,taskName:'课堂练习'+id,endTime:'2030-01-07 12:00:00',requireFlag:1,doneFlag:0}]}})),
        bulletinPacks:courses.filter(c=>c.bulletinStatus==='ok').map(({aiCourseId:id})=>({key:'learning-bulletin-'+id,
          pack:{time,provider:'learning-bulletin',course:id,name:'班级'+id,total:1,bulletins:[{bulletinId:1,title:'课堂公告'+id,text:'正文</script><img src=x onerror=bad>'}]}}))
      })});
  }
  const browser=await chromium.launch({channel:process.env.CAMPUS_TEST_BROWSER||'chromium',headless:true});
  t.after(()=>browser.close());
  const p=await browser.newPage({timezoneId:'Asia/Shanghai',viewport:{width:393,height:852}});
  p.setDefaultTimeout(4500);
  const errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  const click=sel=>p.locator(sel).first().click();
  const sources=()=>click('[data-act=sources]');
  const panel=p.locator('#panel');
  const close=()=>p.keyboard.press('Escape');
  const run1=await sync(1);
  assert.equal(run1.status,'ok');
  await p.goto(pathToFileURL(run1.output).href);
  await sources();
  assert.equal(await p.locator('.source-block').count(),5);
  await click('[data-act=source-list][data-id=canvas]');
  assert.match(await panel.innerText(),/个人笔记/);
  // Delay the real local commit until the user has dismissed the dialog.
  await p.evaluate(()=>new Promise(ready=>{
    navigator.locks.request("campus.timeline.v1",()=>new Promise(release=>{
      window.finishSave=release;
      ready();
    }));
  }));
  await click('#panel .mark');await close();
  await panel.waitFor({state:'hidden'});
  await p.evaluate(async()=>{
    window.finishSave();
    await navigator.locks.request("campus.timeline.v1",()=>null);
    await new Promise(requestAnimationFrame);
  });
  assert.equal(await panel.isVisible(),false,"完成写入不应重新打开已关闭的清单");
  assert.equal(await p.evaluate(()=>JSON.parse(localStorage.getItem("campus.timeline.v1")).sources.canvas.rows
    .find(r=>r.title==="独立待办").localDone),true);
  for(const id of [71,72]){
    await sources();
    await click('[data-act=source-list][data-id=learning-'+id+']');
    assert.match(await panel.innerText(),new RegExp('课堂练习'+id)); await close();
    await sources();
    await click('[data-act=source-list][data-id=learning-bulletin-'+id+']');
    assert.match(await panel.innerText(),new RegExp('课堂公告'+id));
    await click('#panel .detail');
    await panel.locator('summary').click();
    assert.match(await panel.innerText(),/正文<\/script>/);
    assert.equal(await panel.locator('img').count(),0);await close();
  }
  assert.equal((await sync(2)).status,'partial');
  await p.reload();await sources();
  assert.match(await panel.innerText(),/部分成功/);
  assert.match(await panel.innerText(),/个人待办.*网络读取失败/);
  assert.match(await panel.innerText(),/沿用旧数据/);
  await click('[data-act=source-list][data-id=learning-bulletin-71]');
  assert.match(await panel.innerText(),/待核实|旧数据/);
  await close();
  assert.equal((await sync(3)).status,'ok');
  await p.reload();await sources();
  assert.doesNotMatch(await panel.innerText(),/部分成功|沿用旧数据/);
  const rows=await p.evaluate(()=>Object.values(JSON.parse(localStorage.getItem("campus.timeline.v1")).sources).flatMap(pack=>pack.rows));
  assert.equal(rows.length,6);assert.ok(rows.every(r=>!r.stale));
  assert.ok(rows.find(r=>r.title==="独立待办").localDone);
  assert.ok(rows.find(r=>r.title==="课堂公告71").read);
  assert.deepEqual(errors,[]);
});
