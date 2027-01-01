"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {getStatus} = require("../collector/sync.cjs");
const builder = require("../collector/build.cjs");
const Feeds = require("../app/feeds.js");
const Campus = require("../app/campus.js");

const {sandbox,campus,start,due,classes}=require("./sync-fixture.cjs");

function checkOutput(sb,run) {
  const {result,callback}=run;
  assert.equal(result.built,true,JSON.stringify(result.lastRun||result.reason));
  assert.equal(result.output,sb.file("我的校园时间轴.html"));
  const inputs=sb.json("校园消息");
  const html=sb.read("我的校园时间轴.html");
  const seed=html.match(/<script id="campusSnapshot" type="application\/json">([\s\S]*?)<\/script>/)[1];
  assert.deepEqual(JSON.parse(seed),inputs);
  assert.deepEqual(JSON.parse(JSON.stringify(callback.packs.map(x=>x.pack))),inputs);
  assert.deepEqual(callback.packs.map(x=>x.key),inputs.map(x=>Feeds.parse(x).key));
  assert.equal(callback.summary.status,result.status);
  assert.equal(getStatus(sb.options).lastRun.status,result.status);
  assert.doesNotMatch(JSON.stringify(result)+JSON.stringify(getStatus(sb.options)),
    /demo-7|同名任务|课程81|公告71|PRIVATE_RAW|FIXTURE|discard|更新正文/);
  assert.doesNotMatch(html,/FIXTURE|discard/);
  return inputs;
}

test("三轮 HTTP → 分班文件 → JSON / HTML → Feeds → Campus，局部回退后恢复不重发",async t=>{
  const sb=campus(t), state=Campus.initial(start);
  state.items=[{id:"mine",kind:"event",title:"预约",date:"2026-12-31"}];
  state.imported=[{id:"class",kind:"course",title:"自习",date:"2026-12-30"}];
  state.showClasses=false; state.digestTime="21:30"; state.reminder="final"; state.notifications=true;
  const row=id=>Campus.active(state).find(x=>x.id===id);
  const first=await sb.run(1);
  assert.equal(first.result.status,"ok");
  const inputs=checkOutput(sb,first);
  assert.deepEqual(inputs.map(x=>Feeds.parse(x).key),["canvas","learning-71","learning-72","learning-bulletin-71","learning-bulletin-72"]);
  assert.equal(sb.json("learning-71").canvasCourseId,81);
  const oldBulletins=sb.read("learning-bulletin-71.json");
  const apply=(inputs,round)=>Campus.apply(state,{type:"sources",inputs},start+round*60000);
  assert.deepEqual(apply(inputs,1).map(a=>a.target).sort(),["ai-71-7","ai-72-7"]);
  assert.deepEqual(Campus.active(state).filter(x=>x.synced).map(x=>x.title).sort(),
    ["同名任务","同名任务","个人计划笔记","独立待办","公告71","公告72"].sort());
  assert.equal(row("ai-71-7").canvasCourseId,81);
  const note=Campus.active(state).find(x=>x.title==="公告71");
  Campus.apply(state,{type:"read",id:note.id},start+60000);
  Campus.apply(state,{type:"toggle",id:"cv-81-assignments-51"},start+60000);
  assert.deepEqual(apply(inputs,1),[]);
  const second=await sb.run(2);
  assert.equal(second.result.status,"partial");
  assert.equal(second.result.learning.discoveryMode,"cached");
  assert.equal(second.result.learning.courses.find(c=>c.aiCourseId===71).bulletinStatus,"network_error");
  assert.equal(sb.read("learning-bulletin-71.json"),oldBulletins);
  assert.equal(sb.json("canvas").todo[0].title,"独立待办");
  const partial=checkOutput(sb,second);
  const alerts=apply(partial,2);
  assert.deepEqual(alerts.map(a=>a.target),["ai-72-7"]);
  assert.equal(row("ai-72-7").time,"12:10");
  assert.equal(Campus.active(state).find(x=>x.title==="公告72").raw,"更新正文");
  for (const id of [note.id,"cv-81-assignments-51"]) {
    assert.ok(row(id).stale);
    assert.equal(row(id).lastSuccessAt,start+60000);
  }
  assert.ok(row(note.id).read && row("cv-81-assignments-51").localDone);
  assert.deepEqual(apply(partial,2),[]);
  const third=await sb.run(3);
  assert.equal(third.result.status,"ok");
  assert.equal(sb.data.discoveries,1);
  const restored=checkOutput(sb,third);
  assert.deepEqual(apply(restored,3),[]);
  assert.deepEqual(apply(restored,3),[]);
  assert.equal(Campus.active(state).length,8);
  assert.ok(Campus.active(state).every(x=>!x.stale));
  assert.ok(row(note.id).read && row("cv-81-assignments-51").localDone);
  assert.ok(row("mine") && row("class"));
  assert.deepEqual([state.showClasses,state.digestTime,state.reminder,state.notifications],[false,"21:30","final",true]);
});

test("缺交和旧公告详情逐项回退，必需来源失败保护整份可信导出",async t=>{
  const sb=campus(t);
  sb.data.missing=true;
  sb.data.notes=[{course_id:81,plannable_type:"announcement",plannable:{id:80,title:"旧公告"},plannable_date:"2026-09-10T08:00:00Z"}];
  checkOutput(sb,await sb.run(1));
  const partial=await sb.run(2);
  assert.equal(partial.result.status,"partial");
  const rows=Feeds.parse(checkOutput(sb,partial)[0]).rows;
  assert.ok(rows.find(r=>r.title==="缺交任务"&&r.missing&&r.stale));
  assert.ok(rows.find(r=>r.title==="旧公告"&&r.raw==="旧公告可信正文"&&r.stale));
  const old=sb.read("校园消息.json");
  sb.data.requiredFail=true;
  const failed=await sb.run(3);
  assert.equal(failed.result.status,"network_error");
  assert.equal(failed.callback,undefined);
  assert.equal(sb.read("校园消息.json"),old);
});

test("单课授权和异常空页不覆盖任务，合法空清单不会从旧 learning.json 复活",async t=>{
  const sb=campus(t);
  checkOutput(sb,await sb.run(1));
  const trusted=sb.read("learning-71.json");
  sb.write("learning",sb.json("learning-71"));
  sb.data.license=true;
  const denied=await sb.run(3);
  assert.equal(denied.result.needsReauth,false);
  assert.equal(denied.result.status,"partial");
  assert.equal(denied.result.learning.courses[0].taskStatus,"course_license_expired");
  assert.equal(sb.read("learning-71.json"),trusted);
  sb.data.license=false;
  sb.data.badTasks={pageNo:2,pageCount:3,totalRowCount:0,rowList:[]};
  assert.equal((await sb.run(4)).result.status,"partial");
  assert.equal(sb.read("learning-71.json"),trusted);
  sb.data.badTasks=null;sb.data.empty=true;
  const inputs=checkOutput(sb,await sb.run(5));
  assert.equal(inputs.filter(p=>p.provider==="learning"&&p.course===71).length,1);
  const task=inputs.find(p=>p.course===71&&p.provider==="learning");
  assert.equal(task.confirmedEmpty,true);
  assert.deepEqual(Feeds.parse(task).rows,[]);
  assert.equal(inputs.flatMap(p=>Feeds.parse(p).rows).filter(r=>r.title==="公告71").length,1);
  builder.build(sb.options);
  assert.deepEqual(sb.json("校园消息"),inputs);
  sb.data.badList={teachClassResponseList:[{instanceName:"X"}]};
  const invalid=await sb.run(6);
  assert.equal(invalid.result.status,"partial");
  assert.equal(Feeds.parse(checkOutput(sb,invalid).find(p=>p.course===72)).rows[0].stale,true);
});

test("旧单课与旧 Canvas 兼容，文件身份核验与构建失败保护",async t=>{
  const sb=sandbox(t);
  sb.write("canvas",{provider:"canvas",time:start,courses:[{id:81,name:"任意课"}],assignments:[],planned:[],events:[],notices:[],errors:[]});
  const pack={provider:"learning",course:71,name:"任意名",time:start,total:1,
    tasks:[{taskId:7,taskName:"</script><img src=x onerror=bad>",requireFlag:0,doneFlag:null,endTime:due}]};
  sb.write("learning",pack);
  sb.write("learning-72",{...pack,course:72});
  builder.build(sb.options);
  const exported=sb.json("校园消息");
  const html=sb.read("我的校园时间轴.html");
  assert.equal(exported.length,3);
  assert.ok(!html.includes("</script><img"));
  const s=Campus.initial(start);
  assert.deepEqual(Campus.apply(s,{type:"sources",inputs:exported},start),[]);
  assert.equal(Campus.active(s).length,2);
  sb.write("learning-73",pack);
  assert.throws(()=>builder.build(sb.options));
  assert.equal(sb.read("我的校园时间轴.html"),html);
  assert.deepEqual(sb.json("校园消息"),exported);
});

test("缓存发现按变化重新核对，已知未匹配班级继续读取，未返回班级沿用旧记录",async t=>{
  const sb=campus(t);
  sb.data.classes=[...classes,{classId:73,instanceName:"复习班"}];
  checkOutput(sb,await sb.run(1));
  const stable=await sb.run(3);
  assert.equal(stable.result.learning.needsRediscovery,false);
  assert.equal(stable.result.learning.unmatchedCount,1);
  assert.equal(stable.result.status,"ok");
  sb.data.classes=[...classes,{classId:74,instanceName:"另一个班"}];
  const changed=await sb.run(4);
  assert.equal(changed.result.status,"partial");
  assert.equal(changed.result.learning.needsRediscovery,true);
  const inputs=checkOutput(sb,changed);
  assert.equal(Feeds.parse(inputs.find(p=>p.course===73)).status,"not_returned");
  assert.ok(inputs.some(p=>p.course===74&&!p.canvasCourseId));
  assert.equal(sb.data.discoveries,1);
  const refreshed=await sb.run(5);
  assert.equal(refreshed.result.learning.discoveryMode,"full");
  assert.equal(sb.data.discoveries,2);
  const dry=await sb.run(6,{dryRun:true});
  assert.equal(dry.callback,undefined);
  assert.equal(sb.json("canvas").time,start+5*60000);
});

test("未接入、跳过和无公告首次失败各自保留状态，脱敏且不伪造空清单",async t=>{
  const sb=campus(t);
  const first=await sb.run(2);
  assert.equal(first.result.status,"partial");
  const inputs=checkOutput(sb,first);
  assert.ok(!inputs.some(p=>p.provider==="learning-bulletin"&&p.course===71));
  const canvas=Feeds.parse(inputs[0]);
  assert.ok(canvas.issues.some(s=>s.includes("公告")&&s.includes("71")));
  const missing=await sb.run(3,{credentials:{canvasToken:"CANVAS_FIXTURE"}});
  assert.equal(Feeds.parse(checkOutput(sb,missing)[0]).learningStatus,"config_missing");
  const skip=await sb.run(4,{skipLearning:true});
  assert.equal(Feeds.parse(checkOutput(sb,skip)[0]).learningStatus,"skipped");
  const bad=await sb.run(5,{learningCollector:async()=>{throw Error("PRIVATE_RAW ?token=discard");}});
  assert.equal(bad.result.status,"partial");
  checkOutput(sb,bad);
});

test("状态与保留标记冲突、单班坏包时不覆盖旧文件，另一班正常更新",async t=>{
  const sb=campus(t);
  checkOutput(sb,await sb.run(1));
  const trusted=sb.read("learning-71.json");
  const old=sb.read("learning-bulletin-71.json");
  const result=await sb.run(3,{learningCollector:async opts=>{
    const c=await require("../collector/aihaoke-http.cjs").collectAllAihaokeHttp(opts);
    c.courses[0].keepPreviousTasks=true;
    c.bulletinPacks[0].pack.total=2;
    return c;
  }});
  assert.equal(result.result.status,"partial");
  const inputs=checkOutput(sb,result);
  assert.ok(inputs.filter(p=>p.course===71).every(p=>Feeds.parse(p).stale));
  assert.equal(sb.read("learning-71.json"),trusted);
  assert.equal(sb.read("learning-bulletin-71.json"),old);
  assert.equal(sb.json("learning-72").tasks[0].endTime,"2026-12-29 12:10:00");
});

test("提交中断后回滚整轮，禁止向回调发送未发布的内容",async t=>{
  const sb=campus(t);
  checkOutput(sb,await sb.run(1));
  const before=fs.readdirSync(sb.options.outputDir).map(f=>[f,sb.read(f)]);
  const rename=fs.renameSync;
  let interrupted=false;
  t.mock.method(fs,"renameSync",(from,to)=>{
    if(!interrupted && to===sb.file("我的校园时间轴.html")){
      interrupted=true;throw Error("PRIVATE_RAW");
    }
    return rename(from,to);
  });
  const failed=await sb.run(3);
  assert.ok(interrupted);
  assert.equal(failed.result.status,"error");
  assert.equal(failed.result.built,false);
  assert.equal(failed.callback,undefined);
  assert.equal(failed.result.canvas.saved,false);
  assert.deepEqual(fs.readdirSync(sb.options.outputDir).map(f=>[f,sb.read(f)]),before);
});

test("采集层保留学期冲突及明确取消、完成证据，真实解析覆盖取代旧缺口计数", async t=>{
  const sb=campus(t);
  sb.data.term="2026-2027-2";
  sb.data.assignment={id:38,name:"实验报告",due_at:"2026-12-29T03:20:00Z",submission:{workflow_state:"unsubmitted"}};
  const s=Campus.initial(start);
  const first=await sb.run(1);
  const inputs=checkOutput(sb,first);
  assert.equal(inputs.find(p=>p.course===71).canvasCourseId,null);
  assert.equal(first.result.learning.courses[0].mappingStatus,"needs_verification");
  assert.equal(inputs[0].coverage.feedsCoverage.complete,true);
  Campus.apply(s,{type:"sources",inputs},start+60000);
  sb.data.assignment.workflow_state="deleted";
  sb.data.done=true;sb.data.cancelled=true;
  const next=checkOutput(sb,await sb.run(3));
  Campus.apply(s,{type:"sources",inputs:next},start+180000);
  assert.deepEqual(s.changes.filter(c=>c.type==="cancelled").map(c=>c.id).sort(),["ai-72-7","cv-81-assignments-38"]);
  assert.ok(s.changes.some(c=>c.type==="completed"&&c.id==="ai-71-7"));
  s.sent={};
  assert.deepEqual(Campus.processDue(s,start+240000),[]);
});

test("旧记录与当前作业有明确关联时保留缺交来源时间，不覆盖当前提交证据",async t=>{
  const sb=campus(t);
  sb.data.assignment={id:52,name:"可核对提交的作业",due_at:"2026-12-29T03:20:00Z"};
  sb.data.missing=true;
  checkOutput(sb,await sb.run(1));
  sb.data.assignment.submission={workflow_state:"submitted"};
  const row=Feeds.parse(checkOutput(sb,await sb.run(2))[0]).rows.find(r=>r.id==="cv-81-assignments-52");
  assert.ok(row.done&&row.submitted);
  assert.equal(row.supplementSuccessAt,start+60000);
  assert.match(row.text,/旧.*缺交|缺交.*旧/);
});

test("首次发现失败要提示并跨轮重试，缓存不记入失败响应",async t=>{
  const sb=campus(t);
  const fail=await sb.run(1,{discoverer:async()=>{throw Error("PRIVATE_RAW");}});
  assert.equal(fail.result.status,"partial");
  assert.ok(checkOutput(sb,fail).some(p=>p.course===71&&!p.canvasCourseId));
  const recovery=await sb.run(3);
  assert.equal(recovery.result.learning.discoveryMode,"full");
  assert.equal(sb.data.discoveries,1);
  assert.equal(sb.json("learning-71").canvasCourseId,81);
});

test("首次确认无班级与未接入分开，明确未开通和未匹配班级均可查询",async t=>{
  const sb=campus(t);
  sb.data.classes=[];
  const discoverer=async()=>[81,82].map(canvasCourseId=>({canvasCourseId,hasAihaoke:false,status:"not_enabled",entries:[]}));
  const first=await sb.run(1,{discoverer});
  assert.equal(first.result.status,"ok");
  assert.equal(first.result.learning.status,"empty");
  const current=Feeds.parse(checkOutput(sb,first)[0]);
  assert.ok(current.coverage.every(v=>v.includes("确认未开通")));
  assert.equal(current.learningStatus,"empty");
  sb.data.classes=classes;
  const next=await sb.run(3);
  const packs=checkOutput(sb,next);
  assert.equal(Feeds.parse(packs[1]).mappingStatus,"unmatched");
  assert.equal(Feeds.parse(packs[1]).rows[0].canvasCourseId,null);
});

test("两端实际抓取时间不同仍传递当前映射和同轮状态",async t=>{
  const sb=campus(t);
  const late=await sb.run(1,{learningCollector:async opts=>{
    const api=require("../collector/aihaoke-http.cjs");
    return api.collectAllAihaokeHttp({...opts,now:opts.now+3500});
  }});
  const inputs=checkOutput(sb,late), packs=inputs.map(Feeds.parse);
  assert.equal(packs[1].mappingStatus,"matched");
  assert.equal(packs[1].time-packs[0].time,3500);
  assert.equal(new Set(packs.map(p=>p.at)).size,1);
  assert.equal(packs[0].status,"ok");
});

test("补充源缺失或返回不可解析项不得声称完整，不把外部原始错误传入网页",async t=>{
  const sb=campus(t);
  const first=await sb.run(1);
  checkOutput(sb,first);
  const partial=await sb.run(3,{canvasReader:async opts=>({
    ...sb.json("canvas"),sync:undefined,time:opts.now,todo:[],coverage:{status:"partial",gaps:[
      {id:"todo",required:false,status:"network_error",reason:"PRIVATE_RAW ?token=discard"}],
      warnings:[{code:"planner-item-invalid",source:"planner:sidebar"}]}
  })});
  assert.equal(partial.result.status,"partial");
  const canvas=checkOutput(sb,partial)[0];
  assert.equal(canvas.coverage.feedsCoverage.complete,false);
  assert.equal(canvas.coverage.unparsedCount,1);
  assert.equal(canvas.todo.length,1);
  assert.doesNotMatch(sb.read("校园消息.json"),/PRIVATE_RAW|discard/);
});

test("补充来源单行异常只回退缺失行，跨轮保留各行最后成功时间",async t=>{
  const sb=campus(t);
  const todo=(id,title)=>({type:"submitting",course_id:81,assignment:{id,name:title}});
  const run=async(round,items)=>{
    const fetch=(url,init)=>new URL(url).pathname.endsWith("/users/self/todo")?
      (items?Response.json(items):new Response("",{status:503})):sb.options.fetch(url,init);
    const outcome=await sb.run(round,{fetch});
    assert.equal(outcome.result.status,round===1||round===5?"ok":"partial");
    const rows=Feeds.parse(checkOutput(sb,outcome)[0]).rows;
    return rows.filter(r=>r.id.startsWith("cv-81-assignments-")).map(r=>[r.title,r.stale,r.lastSuccessAt]).sort();
  };
  const t1=start+60000,t2=start+120000;
  assert.deepEqual(await run(1,[todo(1,"甲"),todo(2,"乙")]),[["乙",false,t1],["甲",false,t1]]);
  assert.deepEqual(await run(2,[todo(1,"甲新"),null]),[["乙",true,t1],["甲新",false,t2]]);
  assert.deepEqual(await run(3,null),[["乙",true,t1],["甲新",true,t2]]);
  assert.deepEqual(await run(5,[todo(1,"甲新"),todo(2,"乙")]),[["乙",false,start+300000],["甲新",false,start+300000]]);
});

test("发现成功但班级列表失败时保留入口证据，恢复后不必重新扫描",async t=>{
  const sb=campus(t);
  sb.data.badList={pageNo:2,pageCount:3,totalRowCount:0,rowList:[]};
  const first=await sb.run(1);
  assert.equal(first.result.status,"partial");
  const pack=Feeds.parse(checkOutput(sb,first)[0]);
  assert.equal(pack.coverage.length,2);
  assert.ok(pack.coverage.every(c=>c.includes("对应待核实")));
  sb.data.badList=null;
  const recovered=await sb.run(3);
  assert.equal(recovered.result.status,"ok");
  assert.equal(recovered.result.learning.discoveryMode,"cached");
  assert.equal(sb.data.discoveries,1);
  const inputs=checkOutput(sb,recovered);
  assert.equal(inputs.find(d=>d.course===71).canvasCourseId,81);
});

test("发现请求失败与未执行发现分别显示，已授权班级仍可独立读取",async t=>{
  const sb=campus(t);
  const first=await sb.run(1,{discoverer:async()=>{throw Error("PRIVATE_RAW");}});
  const inputs=checkOutput(sb,first);
  assert.equal(first.result.status,"partial");
  assert.ok(Feeds.parse(inputs[0]).coverage.every(c=>c.includes("课程发现失败")));
  assert.ok(inputs.some(p=>p.course===72&&p.total===1));
  const unscanned=campus(t);
  const plain=checkOutput(unscanned,await unscanned.run(3));
  assert.ok(Feeds.parse(plain[0]).coverage.every(c=>c.includes("未执行发现")));
});

test("发布后意外终止遗留恢复记录，下次构建自动恢复同一批源文件",async t=>{
  const sb=campus(t);
  checkOutput(sb,await sb.run(1));
  const snapshot=sb.read("校园消息.json"),html=sb.read("我的校园时间轴.html");
  const before=sb.read("learning-71.json");
  sb.write(".campus-rollback",[["learning-71.json",before],["learning-73.json",null]]);
  sb.write("learning-71",{...sb.json("learning-71"),tasks:[],total:0,confirmedEmpty:true});
  sb.write("learning-73",{...sb.json("learning-71"),course:73});
  builder.build(sb.options);
  assert.equal(sb.read("learning-71.json"),before);
  assert.equal(fs.existsSync(sb.file("learning-73.json")),false);
  assert.equal(fs.existsSync(sb.file(".campus-rollback.json")),false);
  assert.equal(sb.read("校园消息.json"),snapshot);
  assert.equal(sb.read("我的校园时间轴.html"),html);
});
