/* Runs as the logged-in student in the Canvas tab or in the extension worker.
   No access to credentials, scores, submitted answers or attachment bodies. */
async function readCanvas() {
  "use strict";
  const origin="https://oc.sjtu.edu.cn";
  const now=Date.now();
  const errors=[];
  const ymd=days=>new Date(now+28800000+days*86400000).toISOString().slice(0,10);
  const from=ymd(-30), to=ymd(60);
  function plain(html) {
    // Keep text only. Don't follow images or retain signed links in copied notices.
    return String(html||"").replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,"")
      .replace(/<(?:br|hr|\/p|\/div|\/tr|\/li|\/h\d)\b[^>]*>/gi,"\n")
      .replace(/<[^>]*>/g," ").replace(/&(?:nbsp|ensp|emsp);/gi," ")
      .replace(/&amp;/gi,"&").replace(/&quot;/gi,'"').replace(/&#39;/gi,"'")
      .replace(/&lt;/gi,"<").replace(/&gt;/gi,">")
      .replace(/https?:\/\/[^\s<>]+/gi,"[链接见原文]")
      .replace(/[^\S\n]+/g," ").replace(/\s*\n\s*/g,"\n").trim().slice(0,5500);
  }
  async function list(path) {
    const first=new URL("/api/v1/"+path,origin);
    first.searchParams.set("per_page","100");
    const rows=[];
    let url=first;
    for(let i=0;i<15;i++){
      const req=await fetch(url.href,{headers:{Accept:"application/json"},credentials:"include",
        redirect:"error",cache:"no-store",signal:AbortSignal.timeout(14000)});
      if(!req.ok)throw Error("HTTP "+req.status);
      const payload=JSON.parse((await req.text()).replace(/^while\(1\);/,""));
      if(!Array.isArray(payload))throw Error("登录或响应格式异常");
      rows.push(...payload);
      const link=req.headers.get("Link")||"";
      const next=link.match(/<([^>]+)>;\s*rel="?next"?/i);
      if(!next)return rows;
      url=new URL(next[1],origin);
      if(url.origin!==origin || url.pathname!==first.pathname || url.username || url.password)throw Error("分页地址异常");
    }
    throw Error("分页超过上限");
  }
  async function part(label,path){
    try{return await list(path);}
    catch{errors.push(label);return [];}
  }
  const cards=await list("dashboard/dashboard_cards");
  const courses=cards.filter(c=>c.enrollmentType==="StudentEnrollment" && c.published!==false && /^\d+$/.test(c.id))
    .map(c=>({id:Number(c.id),name:plain(c.shortName||c.originalName||c.courseCode).slice(0,120)}));
  if(!courses.length)throw Error("没有读到在读课程，请核实 Canvas 登录状态");
  const assignments=[],notices=[],events=[],planned=[];
  for(const course of courses) {
    const path="courses/"+course.id+"/assignments?include[]=submission";
    const rows=await part(course.name+"作业",path);
    for(const x of rows) {
      if(x.published===false)continue;
      const types=x.submission_types||[];
      const sub=x.submission||{};
      const state=sub.excused?"exempt":sub.submitted_at||["submitted","pending_review"].includes(sub.workflow_state)
        ?"submitted":sub.workflow_state==="unsubmitted"?"unsubmitted":"unknown";
      assignments.push({id:x.id,course:course.id,title:plain(x.name),due:x.due_at||null,open:x.unlock_at||null,
        close:x.lock_at||null,created:x.created_at,quiz:!!x.is_quiz_assignment,types,state,
        text:x.locked_for_user?"":plain(x.description),locked:!!x.locked_for_user,points:x.points_possible??null});
    }
  }
  for(let i=0;i<courses.length;i+=10){
    const batch=courses.slice(i,i+10);
    const refs=batch.map(c=>"context_codes[]=course_"+c.id).join("&");
    const n=await part("课程公告 "+(i/10+1),"announcements?"+refs+"&start_date="+from+"&end_date="+ymd(1));
    for(const x of n) {
      const course=Number(String(x.context_code).replace(/^course_/,""));
      const published=x.posted_at||x.delayed_post_at||x.created_at;
      if(!batch.some(c=>c.id===course)||!published||Date.parse(published)>now||x.published===false)continue;
      notices.push({course,id:x.id,title:plain(x.title),date:published,text:plain(x.message),
        updated:x.updated_at,read:x.read_state==="read",attachments:(x.attachments||[]).length,
        images:(x.message?.match(/<img\b/gi)||[]).length});
    }
    const e=await part("课程日历 "+(i/10+1),"calendar_events?type=event&"+refs+"&start_date="+from+"&end_date="+to);
    for(const x of e) {
      const course=Number(String(x.context_code).replace(/^course_/,""));
      if(!batch.some(c=>c.id===course)||x.workflow_state==="deleted"||!x.start_at)continue;
      events.push({course,id:x.id,title:plain(x.title),date:x.start_at,end:x.end_at,allDay:!!x.all_day,place:plain(x.location_name)});
    }
  }
  const planner=await part("学习计划","planner/items?start_date="+from+"&end_date="+to);
  for(const x of planner) {
    if(!courses.some(c=>c.id===x.course_id)||!["assignment","quiz","announcement"].includes(x.plannable_type))continue;
    const p=x.plannable||{};
    planned.push({course:x.course_id,id:x.plannable_id,type:x.plannable_type,title:plain(p.title),
      assignment:p.assignment_id||null,due:p.due_at||null,date:x.plannable_date,
      submitted:x.submissions?.submitted??null,created:p.created_at});
  }
  for(const id of new Set(planned.filter(p=>p.type==="quiz"&&!p.assignment).map(p=>p.course))) {
    const quizzes=await part("独立测验","courses/"+id+"/quizzes");
    for(const q of quizzes){
      const p=planned.find(p=>p.id===q.id&&p.type==="quiz"&&p.course===id);
      if(p)Object.assign(p,{close:q.lock_at,open:q.unlock_at,quizType:q.quiz_type});
    }
  }
  return {provider:"canvas",time:now,from,to,courses,assignments,notices,events,planned,errors};
}
if(typeof module!=="undefined")module.exports=readCanvas;
