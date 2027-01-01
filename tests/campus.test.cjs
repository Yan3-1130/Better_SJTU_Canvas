const test=require("node:test");
const assert=require("node:assert/strict");
const C=require("../app/campus.js");
const {parse}=require("../app/timetable.js");
const date="2026-12-30";
const at=time=>C.stamp(date,time);
const personal=()=>({...C.initial(at("10:00")),demo:false});
const event=(fields={})=>({kind:"event",date,id:"e-1",title:"小组讨论",time:"18:30",place:"图书馆",text:"",...fields});
test("周一开始，跨年和北京时间",()=>{
  assert.equal(C.monday("2027-01-01"),"2026-12-28");
  assert.equal(C.shift("2026-12-31",1),"2027-01-01");
  assert.deepEqual(C.localTime(Date.parse("2026-12-30T16:00:00Z")),{date:"2026-12-31",time:"00:00"});
});
test("示例与真实日程隔离，不会发送虚假消息",()=>{
  const s=C.initial(at("08:00"));
  assert.equal(s.digestTime,"20:00");
  assert.deepEqual(C.processDue(s,at("20:01")),[]);
  C.apply(s,{type:"save",item:event()},at("20:01"));
  assert.deepEqual(C.active(s).map(x=>x.id),["e-1"]);
  assert.equal(s.reports.length,1);
  assert.equal(s.reports[0].pending.length,0);
});
test("课表开关只隐藏课程，不移除截止或考试",()=>{
  const s=personal();
  C.apply(s,{type:"save",item:event({kind:"course"}),weeks:12},at("10:00"));
  C.apply(s,{type:"save",item:event({id:"t",kind:"task",time:"23:00"})},at("10:00"));
  C.apply(s,{type:"save",item:event({id:"x",kind:"exam",time:"09:00"})},at("10:00"));
  assert.deepEqual(C.schedule(s.items,date,false).map(it=>it.id),["x","t"]);
  assert.equal(C.schedule(s.items,C.shift(date,7*11)).length,1);
  assert.equal(C.schedule(s.items,C.shift(date,7*12)).length,0);
  assert.equal(C.schedule(s.items,date,true).length,3);
});
test("当天只出一份，预览、重开和调整时间不重复生成",()=>{
  const s=personal();
  assert.deepEqual(C.processDue(s,at("19:59")),[]);
  C.summarize(C.active(s),at("19:59"));
  assert.equal(s.reports.length,0);
  assert.equal(C.processDue(s,at("20:00"))[0].target,"digest");
  const newer=structuredClone(s);
  C.apply(newer,{type:"prefs",notifications:false,reminder:"standard",time:"21:35"},at("20:15"));
  assert.deepEqual(C.processDue(newer,at("21:40")),[]);
  assert.deepEqual(C.processDue(newer,C.stamp("2026-12-31","21:34")),[]);
  assert.equal(C.processDue(newer,C.stamp("2026-12-31","22:00")).length,1);
  assert.equal(newer.reports.length,2);
});
test("今晚交的作业当天提醒，已处理不再催，下周作业进入简报",()=>{
  const s=personal();
  const task=event({kind:"task",time:"21:00"});
  assert.equal(C.apply(s,{type:"save",item:task},at("14:00")).length,1);
  assert.equal(C.apply(s,{type:"save",item:{...task,id:"later",date:"2027-01-06"}},at("14:00")).length,0);
  C.apply(s,{type:"toggle",id:task.id},at("17:00"));
  assert.deepEqual(C.processDue(s,at("18:45")),[]);
  C.processDue(s,at("20:00"));
  assert.equal(s.reports[0].pending.length,0);
  assert.ok(s.reports[0].updates.some(it=>it.id==="later"));
});
test("晚于简报的更新进入下一期，明天的课程与跨日安排都可见",()=>{
  const s=personal();
  const multi=event({endDate:"2027-01-02"});
  C.apply(s,{type:"save",item:multi},at("18:00"));
  C.processDue(s,at("20:30"));
  assert.equal(s.reports[0].next[0].id,multi.id);
  C.apply(s,{type:"save",item:event({kind:"notice",id:"notice"})},at("21:00"));
  const tomorrow="2026-12-31";
  C.processDue(s,C.stamp(tomorrow,"20:00"));
  assert.equal(s.reports[0].updates[0].id,"notice");
  assert.equal(C.schedule(s.items,"2027-01-02").length,1);
  assert.equal(C.schedule(s.items,"2027-01-03").length,0);
});
test("无具体时刻的任务在当天提示核实，不推断 23:59",()=>{
  const s=personal();
  const alerts=C.apply(s,{type:"save",item:event({kind:"task",time:""})},at("09:00"));
  assert.match(alerts[0].text,/时间待核实/);
});
function ics(body){return ["BEGIN:VCALENDAR","BEGIN:VEVENT","SUMMARY:工程制图","LOCATION:东上院 101",body,"END:VEVENT","END:VCALENDAR"].join("\r\n");}
test("解析周课表、单次停课、隔周、补课与 UTC",()=>{
  const weekly=parse(ics("DTSTART;TZID=Asia/Shanghai:20261230T080000\nDTEND:20261230T094000\nRRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=3;BYDAY=WE\nEXDATE:20270113T080000\nRDATE:20270116T080000"));
  assert.deepEqual(weekly.rows.map(r=>r.date),[date,"2027-01-16","2027-01-27"]);
  const utc=parse(ics("DTSTART:20261229T230000Z\nDTEND:20261230T014000Z"));
  assert.equal(utc.rows[0].date,date);
  assert.equal(utc.rows[0].time,"07:00");
  assert.equal(utc.rows[0].endTime,"09:40");
});
test("交大课程数据由具体时刻生成，重复课次合并，重新导入保留手动安排",()=>{
  const part={classroom:{name:"东中院"},schedule:{start:at("08:00")/1000,finish:at("09:40")}};
  const parsed=parse(JSON.stringify({entities:[{course:{name:"力学"},classes:[part,part]}]}));
  assert.equal(parsed.rows.length,1);
  assert.equal(parsed.duplicates,1);
  assert.equal(parsed.rows[0].place,"东中院");
  assert.equal(parsed.rows[0].time,"08:00");
  const s=personal();
  C.apply(s,{type:"save",item:event()},at("12:00"));
  for(let i=0;i<2;i++)C.apply(s,{type:"import",rows:parsed.rows},at("13:00"));
  assert.equal(C.active(s).length,2);
  assert.throws(()=>C.apply(s,{type:"import",rows:[]},at("14:00")));
  assert.equal(C.active(s).length,2);
});
test("不接受缺少时间的教务课表、复杂重复及不完整输入",()=>{
  assert.throws(()=>parse(ics("DTSTART:20261230T080000\nRRULE:FREQ=MONTHLY;COUNT=3")));
  assert.throws(()=>parse("BEGIN:VCALENDAR"));
  assert.throws(()=>parse(JSON.stringify({entities:[{course:{name:"力学"},classes:[{schedule:{week:2}}]}]})));
});
