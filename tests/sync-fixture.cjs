"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {syncOnce} = require("../collector/sync.cjs");

const start = Date.parse("2026-12-29T10:00:00+08:00");
const due = "2026-12-29 11:30:00";
const page = rowList => ({pageNo:1, pageCount:1, totalRowCount:rowList.length, rowList});
const classes = [71,72].map(classId => ({classId, instanceName:"demo-"+classId, semester:"2026-2027-1"}));
const entries = classes.map(({classId,semester}) => ({
  canvasCourseId:classId+10, status:"enabled", hasAihaoke:true,
  entries:[{classParam:String(classId),semester}]
}));
function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"campus-d-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const outputDir = path.join(root,"output"), stateDir = path.join(root,"state");
  fs.mkdirSync(outputDir);
  const file = name => path.join(outputDir,name);
  const read = name => fs.readFileSync(file(name),"utf8");
  const json = name => JSON.parse(read(name+".json"));
  const write = (name,raw) => fs.writeFileSync(file(name+".json"),JSON.stringify(raw));
  const options = {outputDir,stateDir,env:{},loadDotEnv:false,useRotatedStore:false,
    credentials:{canvasToken:"CANVAS_FIXTURE",aihaokeToken:"AI_FIXTURE"},now:start};
  return {options,file,read,json,write};
}

// Only replace the wire. Both HTTP readers, syncOnce, disk builder and app modules are real.
function campus(t) {
  const sb = sandbox(t);
  const data = {round:1,classes,discoveries:0};
  const fetch = async (url,init={}) => {
    const p = new URL(url).pathname;
    const failed = () => new Response("PRIVATE_RAW ?token=discard",{status:503});
    if(p.startsWith("/api/v1/")) {
      assert.equal(init.method||"GET","GET");
      if(p.endsWith("/users/self"))return Response.json({id:999});
      if(p.endsWith("/courses"))return Response.json([81,82].map(id=>({id,name:"课程"+id,semester:data.term})));
      if(p.endsWith("/courses/81/assignments") && data.assignment)return Response.json([data.assignment]);
      if(p.endsWith("/planner/items"))return Response.json([{
        plannable_type:"planner_note",plannable:{id:31,title:"个人计划笔记"},
        html_url:"/planner_notes/31?token=discard"
      },...(data.notes||[])]);
      if(p.endsWith("/users/self/todo"))return data.round===2 ? failed() : Response.json([{
        course_id:81,type:"submitting",assignment:{id:51,name:"独立待办",due_at:"2026-12-30T15:00:00Z"}
      }]);
      if(p.endsWith("/missing_submissions") && data.missing)return data.round===2 ? failed() :
        Response.json([{id:52,course_id:81,name:"缺交任务"}]);
      if(p.endsWith("/discussion_topics/80"))return data.round===2 ? failed() :
        Response.json({id:80,message:"旧公告可信正文"});
      if(p.endsWith("/assignments") && data.requiredFail)return failed();
      return Response.json([]);
    }
    const ok = result => Response.json({code:200,data:result});
    const id = JSON.parse(init.body||"{}").classId;
    if(p.endsWith("/queryCurrentUserInfo"))return ok({roles:["student"],ticket:"TICKET_FIXTURE"});
    if(p.endsWith("/listMyClass"))return ok(data.badList||{teachClassResponseList:data.classes});
    if(p.endsWith("/listTask")) {
      if(id===71 && data.license)return Response.json({code:500,msg:"本课程已超出授权运行时长 PRIVATE_RAW"});
      if(id===71 && data.badTasks)return ok(data.badTasks);
      return ok(page(id===71 && data.empty ? [] : [{taskId:7, taskName:"同名任务", requireFlag:1,
        doneFlag:data.done&&id===71?1:0,cancelled:data.cancelled&&id===72,endTime:id===72 && data.round>=2 ? "2026-12-29 12:10:00":due}]));
    }
    if(p.endsWith("/queryClassBulletin")) {
      if(id===71 && data.round===2)return failed();
      return ok(page([{bulletinId:7,title:"公告"+id,content:id===72 && data.round>=2 ? "更新正文" : "原文",
        publishTime:"2026-12-29 08:00:00"}]));
    }
    throw Error("意外请求 " + p);
  };
  sb.options.fetch = fetch;
  sb.options.discoverer = async () => { data.discoveries++; return entries; };
  const run = async (round,extra={}) => {
    data.round=round;
    let callback;
    const result=await syncOnce({...sb.options,now:start+round*60000,discoverAihaoke:round===1,
      onPacks:(packs,summary)=>{callback={packs,summary};}, ...extra});
    return {result,callback};
  };
  return {...sb,data,run};
}
module.exports={sandbox,campus,start,due,classes};
