const test=require("node:test");
const assert=require("node:assert/strict");
const Campus=require("../app/campus.js");
const Feeds=require("../app/feeds.js");
const now=Date.parse("2025-12-29T10:00:00+08:00");
function canvas(){
  return {provider:"canvas",time:now,courses:[{id:1,name:"测试课"}],errors:[],
    assignments:[{id:5,course:1,title:"作业一",types:["online_upload"],state:"unsubmitted",
      due:"2025-12-30T15:59:59Z",open:null,close:"2025-12-31T04:00:00Z"},
      {id:6,course:1,title:"无日期练习",types:["online_upload"],due:null},
      {id:7,course:1,title:"期中成绩",types:["none"],due:null}],
    events:[],notices:[{id:8,course:1,title:"闭卷考试安排",text:"1月7日13:10-15:10，请核对考场。",date:"2025-12-29T01:00:00Z"}],
    planned:[{id:55,assignment:5,course:1,type:"quiz",title:"作业一",due:"2025-12-30T15:59:59Z"},
      {id:56,course:1,type:"quiz",title:"专题练习",due:"2026-01-03T15:59:00Z",submitted:null,quizType:"practice_quiz"}]};
}
function ai(){
  return {provider:"learning",course:2,name:"微积分",time:now,total:2,tasks:[
    {taskId:9,taskName:"积分作业",requireFlag:1,doneFlag:1,endTime:"2025-12-30 00:00:00",lateTime:"2026-01-03 00:00:00"},
    {taskId:10,taskName:"阅读材料.pdf",requireFlag:0,doneFlag:0,endTime:"2026-01-04 00:00:00"}]};
}
test("作业与学习计划去重，保留独立测验及未明确状态",()=>{
  const {rows}=Feeds.parse(canvas());
  assert.equal(rows.length,4);
  assert.equal(rows.filter(r=>r.title==="作业一").length,1);
  assert.equal(rows.find(r=>r.title==="专题练习").status,"提交状态待核实");
  assert.equal(rows.find(r=>r.title==="无日期练习").kind,"resource");
  assert.ok(!rows.find(r=>r.title==="期中成绩"));
  assert.equal(rows[0].time,"23:59");
  assert.match(rows[0].text,/23:59:59/);
  assert.match(rows[0].text,/12:00:00/);
});
test("公告发布时刻不作考试时间，跨年推断带标识，歧义只留原文",()=>{
  const exam=Feeds.parse(canvas()).rows.find(r=>r.kind==="exam");
  assert.equal(exam.date,"2026-01-07");
  assert.equal(exam.endTime,"15:10");
  assert.ok(exam.inferred);
  const ambiguous=canvas();
  ambiguous.notices[0].text+="另一个考场 1月8日10:00-11:00";
  assert.ok(!Feeds.parse(ambiguous).rows.find(r=>r.kind==="exam"));
});
test("高数补交不覆盖正常截止，选读不催，平台已完成不被本地撤销",()=>{
  const s=Campus.initial(now);
  assert.deepEqual(Campus.apply(s,{type:"sources",inputs:[ai()]},now),[]);
  const items=Campus.active(s);
  assert.equal(items[0].date,"2025-12-30");
  assert.equal(items[0].time,"00:00");
  assert.match(items[0].text,/2026-01-03/);
  assert.equal(Campus.inbox(items)[0].length,1);
  Campus.apply(s,{type:"toggle",id:items[0].id},now);
  assert.ok(items[0].done);
  assert.equal(Campus.schedule(items,"2026-01-04").length,0);
});
test("缺页、接口失败或旧数据不覆盖上次记录，个人日程不受影响",()=>{
  const s=Campus.initial(now);
  s.items.push({id:"local",kind:"event",title:"讨论",date:"2025-12-30",time:"09:00"});
  Campus.apply(s,{type:"sources",inputs:[canvas(),ai()]},now);
  const prev=structuredClone(s);
  assert.throws(()=>Campus.apply(s,{type:"sources",inputs:[{...ai(),total:4}]},now));
  assert.throws(()=>Campus.apply(s,{type:"sources",inputs:[{...canvas(),errors:["作业"]}]},now));
  assert.throws(()=>Campus.apply(s,{type:"sources",inputs:[{...canvas(),time:now-100}]},now));
  assert.deepEqual(s,prev);
  assert.equal(Campus.active(s).length,7);
});
test("保留本地标记，未完成项改期后重新提醒，重复导入去重",()=>{
  const s=Campus.initial(now);
  Campus.apply(s,{type:"sources",inputs:[canvas()]},now);
  const id=Campus.active(s)[0].id;
  Campus.apply(s,{type:"toggle",id},now);
  const next=canvas();next.time+=3600000;
  Campus.apply(s,{type:"sources",inputs:[next]},next.time);
  assert.equal(Campus.active(s)[0].done,true);
  Campus.apply(s,{type:"toggle",id},next.time);
  next.time+=3600000;
  next.assignments[0].due="2025-12-29T12:01:00Z";
  const notifications=Campus.apply(s,{type:"sources",inputs:[next]},next.time);
  assert.equal(notifications.filter(n=>n.target===id).length,1);
  assert.equal(Campus.active(s)[0].done,false);
  assert.equal(Campus.apply(s,{type:"sources",inputs:[next]},next.time).length,0);
});
test("不允许快照注入任意网址或伪造来源编号",()=>{
  const v=canvas();v.assignments[0].url="javascript:alert(1)";
  assert.equal(Feeds.parse(v).rows[0].url,"https://oc.sjtu.edu.cn/courses/1/assignments/5");
  v.assignments[0].id="2/../../login";
  assert.throws(()=>Feeds.parse(v));
});

test("区分新增、改期、已提交、暂未返回和明确取消，取消不继续催交",()=>{
  const s=Campus.initial(now), id="cv-1-assignments-5";
  const p=canvas();
  const run=()=>Campus.apply(s,{type:"sources",inputs:[structuredClone(p)]},p.time);
  const changed=kind=>s.changes.some(c=>c.id===id&&c.type===kind);
  run();assert.ok(changed("added"));
  p.time+=1000;p.assignments[0].due="2025-12-29T03:59:00Z";
  assert.equal(run().filter(x=>x.target===id).length,1);
  assert.ok(changed("moved"));
  assert.deepEqual(run(),[]);
  const item=p.assignments.shift();p.planned.shift();p.time+=1000;
  run();assert.ok(changed("not_returned"));
  const find=()=>Campus.active(s).find(x=>x.id===id);
  assert.ok(find().stale&&!find().done&&!find().cancelled);
  p.time+=1000;item.state="submitted";p.assignments.unshift(item);
  run();assert.ok(changed("submitted"));
  assert.ok(find().remoteDone&&!find().localDone);
  p.time+=1000;item.state="unknown";
  run();assert.ok(changed("unconfirmed"));
  p.time+=1000;item.cancelled=true;
  run();assert.ok(changed("cancelled"));
  assert.equal(find().cancelled,true);
  assert.equal(Campus.inbox(Campus.active(s))[0].some(x=>x.id===id),false);
  assert.ok(!Campus.schedule(Campus.active(s),"2025-12-29").some(x=>x.id===id));
  s.sent={};
  assert.ok(!Campus.processDue(s,p.time).some(a=>a.target===id));
});
test("本地完成与远端状态独立，改期保留个人标记，选读与教师待办不催交",()=>{
  const s=Campus.initial(now), p=canvas(), id="cv-1-assignments-5";
  const run=()=>Campus.apply(s,{type:"sources",inputs:[structuredClone(p)]},p.time);
  run();Campus.apply(s,{type:"toggle",id},now);
  p.time+=1000;p.assignments[0].due="2025-12-29T04:00:00Z";
  p.todo=[{id:98,course:1,type:"assignment",title:"批改",todoType:"grading",due:p.assignments[0].due}];
  assert.deepEqual(run(),[]);
  const r=Campus.active(s).find(x=>x.id===id);
  assert.ok(r.localDone&&r.done&&!r.remoteDone);
  assert.ok(!Campus.inbox(Campus.active(s))[0].some(x=>x.title==="批改"));
  assert.ok(Campus.active(s).some(x=>x.title==="批改"));
  const a=ai();a.time=p.time;a.tasks[1].endTime="2025-12-29 11:00:00";
  assert.deepEqual(Campus.apply(s,{type:"sources",inputs:[a]},p.time),[]);
});
test("同编号跨来源隔离，只有明确关联才合并，保留缺交、未知和无日期项",()=>{
  const p=canvas();
  p.planned.push({type:"discussion_topic",id:42,course:1,assignment:5,title:"评分讨论"},
    {type:"future",id:"k-1",title:"未知",htmlUrl:"//evil.com/run"},
    {type:"planner_note",id:5,course:1,title:"作业一",htmlUrl:"/planner_notes/5?ticket=x"});
  p.missingSubmissions=[{course:1,type:"assignment",id:5,title:"作业一",missing:true}];
  p.plannedUnmapped=[{type:"quiz",id:9,title:"孤立测验",unmappedReason:"course-missing"}];
  p.todo=[{type:"assignment",course:1,id:5,title:"作业一",todoType:"submitting"}];
  const a=ai();a.tasks[0].taskName="作业一";
  const s=Campus.initial(now);
  Campus.apply(s,{type:"sources",inputs:[p,a]},now);
  const rows=Campus.active(s);
  assert.equal(rows.filter(r=>r.title==="作业一").length,3);
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
  assert.ok(rows.find(r=>r.id==="cv-1-assignments-5").missing);
  assert.ok(rows.find(r=>r.title==="孤立测验").needsDate);
  assert.equal(rows.find(r=>r.title==="未知").date,"");
  assert.ok(rows.every(r=>!r.url||/^https:\/\/(oc\.sjtu\.edu\.cn|sjtu\.aihaoke\.net)\//.test(r.url)));
  assert.ok(rows.every(r=>!r.url?.includes("ticket=")));
});
test("公告编号、归属与时间校验，旧输入与伪造空包不可覆盖新数据",()=>{
  const p={provider:"learning-bulletin",course:42,name:"示例课",time:now,total:1,
    bulletins:[{bulletinId:"a-1",title:"公告",text:"原文",publishedAt:null,updatedAt:"2025-12-28 09:00:00",url:"javascript:bad"}]};
  const s=Campus.initial(now);
  Campus.apply(s,{type:"sources",inputs:[p]},now);
  const row=Campus.active(s)[0];
  assert.equal(row.date,"");assert.equal(row.url,"https://sjtu.aihaoke.net/student/course/42/bulletin");
  const before=structuredClone(s);
  for(const patch of [{total:0,bulletins:[]},{time:now-1},{total:2,bulletins:[...p.bulletins,...p.bulletins]},
    {bulletins:[{...p.bulletins[0],course:999}]},{bulletins:[{bulletinId:"../x",title:"x"}]}]){
    assert.throws(()=>Campus.apply(s,{type:"sources",inputs:[ai(),{...p,...patch}]},now));
    assert.deepEqual(s,before);
  }
});

test("确认空与暂未返回不混淆，恢复后仍沿用同一编号的本地标记",()=>{
  const s=Campus.initial(now),p=ai();
  p.tasks[0].doneFlag=0;
  const id="ai-2-9";
  Campus.apply(s,{type:"sources",inputs:[p]},now);
  Campus.apply(s,{type:"toggle",id},now);
  const empty={...p,total:0,tasks:[],time:now+1,confirmedEmpty:true};
  Campus.apply(s,{type:"sources",inputs:[empty]},now+1);
  assert.deepEqual(Campus.active(s),[]);
  assert.ok(s.changes.some(c=>c.type==="not_returned"&&c.id===id));
  assert.ok(!s.changes.some(c=>["completed","cancelled"].includes(c.type)));
  Campus.apply(s,{type:"sources",inputs:[{...p,time:now+2}]},now+2);
  assert.ok(Campus.active(s).find(x=>x.id===id).localDone);
  Campus.apply(s,{type:"remove-source",id:"learning-2"},now+3);
  assert.ok(!JSON.stringify(s.changes).includes("积分作业"));
});
test("无编号跨组及无标识同名项不共享本地完成，日期不补造时刻",()=>{
  const p=canvas(),s=Campus.initial(now);
  const item={type:"planner_note",title:"待核对",due:"2025-12-30",contextType:"Group"};
  p.planned.push(...[61,62].map(groupId=>({...item,groupId,htmlUrl:"/groups/"+groupId+"/todo/1"})),item,item);
  const run=()=>Campus.apply(s,{type:"sources",inputs:[p]},p.time);
  run();
  const group=id=>Campus.active(s).find(r=>r.groupId===id);
  assert.equal(group(61).time,"");assert.equal(group(61).dueMs,undefined);
  assert.match(group(61).text,/时刻待核实/);
  Campus.apply(s,{type:"toggle",id:group(61).id},now);
  const uncertain=Campus.active(s).filter(r=>r.identityUncertain);
  assert.equal(uncertain.length,2);
  Campus.apply(s,{type:"toggle",id:uncertain[0].id},now);
  assert.ok(uncertain.every(r=>!r.localDone));
  p.time++;
  run();
  assert.ok(group(61).localDone&&!group(62).done);
  assert.equal(Campus.active(s).filter(r=>r.title==="待核对").length,4);
});
test("正文相同的已读公告跨暂未返回仍已读，正文更新后重新提示",()=>{
  const s=Campus.initial(now),p=canvas();
  p.notices[0].title="普通通知";
  const run=()=>Campus.apply(s,{type:"sources",inputs:[p]},p.time++);
  run();
  const notice=p.notices[0],find=()=>Campus.active(s).find(r=>r.id==="cv-1-discussion_topics-8");
  Campus.apply(s,{type:"read",id:find().id},now);
  p.notices=[];run();
  p.notices=[notice];run();
  assert.equal(find().read,true);
  notice.text="正文更新";run();assert.equal(find().read,false);
});

test("Todo 补齐测验的明确作业号后沿用同一条记录、完成标记和已发送提醒",()=>{
  for(const done of [false,true]){
    const p=canvas(),s=Campus.initial(now);
    p.assignments=[];p.notices=[];
    const quiz={course:1,type:"quiz",id:44,title:"随堂测验",due:"2025-12-29T03:40:00Z"};
    p.planned=[quiz];
    const run=()=>Campus.apply(s,{type:"sources",inputs:[structuredClone(p)]},p.time);
    assert.deepEqual(run().map(a=>a.target),["cv-1-quizzes-44"]);
    if(done)Campus.apply(s,{type:"toggle",id:"cv-1-quizzes-44"},now);
    p.time+=60000;
    p.todo=[{...quiz,assignment:9,todoType:"submitting"}];
    p.assignments=[{id:9,course:1,title:"本周测验",due:quiz.due,state:"unsubmitted"}];
    assert.equal(Feeds.parse(p).rows.length,1);
    assert.deepEqual(run(),[]);
    assert.deepEqual(Campus.active(s).map(r=>r.id),["cv-1-assignments-9"]);
    assert.equal(!!Campus.active(s)[0].localDone,done);
    assert.ok(!s.changes.some(c=>c.type==="added"||c.type==="not_returned"));
    p.time+=60000;
    p.planned[0].assignment=9;p.todo=[];
    assert.deepEqual(run(),[]);
    assert.equal(Campus.active(s).length,1);
  }
});

test("旧公告正文回退保留可信考试安排，恢复不误发改期",()=>{
  const s=Campus.initial(now),p=canvas();
  p.assignments=[];p.planned=[];
  const apply=()=>Campus.apply(s,{type:"sources",inputs:[p]},p.time);
  apply();
  p.notices[0].retainedAt=now;
  p.time+=60000;
  assert.deepEqual(apply(),[]);
  assert.ok(Campus.active(s)[0].stale);
  assert.deepEqual(Campus.schedule(Campus.active(s),"2026-01-07").map(r=>r.time),["13:10"]);
  delete p.notices[0].retainedAt;
  p.time+=60000;
  assert.deepEqual(apply(),[]);
  assert.ok(!s.changes.some(c=>c.type==="moved"));
});

test("同一作业有旧 Todo 和新缺交时，当前来源的截止和状态优先",()=>{
  const p=canvas();
  p.assignments=[];p.planned=[];p.notices=[];
  p.coverage={status:"partial",retained:{todo:now-1000}};
  p.todo=[{type:"assignment",course:1,id:9,title:"旧待办",state:"submitted",due:"2025-12-30T01:00:00Z"}];
  p.missingSubmissions=[{type:"assignment",course:1,id:9,title:"新缺交",missing:true,due:"2025-12-31T01:00:00Z"}];
  const {rows}=Feeds.parse(p);
  assert.equal(rows.length,1);
  assert.equal(rows[0].date,"2025-12-31");
  assert.ok(rows[0].missing&&!rows[0].done&&!rows[0].stale);
  assert.equal(rows[0].supplementSuccessAt,now-1000);
});

test("重放同一份来源不清空已记录的改期详情",()=>{
  const p=canvas(),s=Campus.initial(now);
  const apply=()=>Campus.apply(s,{type:"sources",inputs:[p]},p.time);
  apply();
  p.time+=60000;p.assignments[0].due="2025-12-29T04:00:00Z";
  apply();
  assert.ok(s.changes.some(c=>c.type==="moved"));
  const before=structuredClone(s.changes);
  assert.deepEqual(apply(),[]);
  assert.deepEqual(s.changes,before);
});
