/* Normalize strictly selected fields only. The input may be a local file. */
const Feeds = (() => {
  "use strict";
  const C=typeof module==="undefined"?Campus:require("./campus.js");
  const origin="https://oc.sjtu.edu.cn";
  function number(v){
    if(!(typeof v==="number"||typeof v==="string"&&/^\d+$/.test(v))||!Number.isSafeInteger(+v)||+v<=0)throw Error("项目编号无效，请重新读取");
    return Number(v);
  }
  const clean=(s,max=5600)=>typeof s==="string"?s.trim().slice(0,max):"";
  function dateParts(raw){
    if(!raw)return null;
    if(C.validDate(raw))return {date:raw,time:"",label:raw+"（时刻待核实）"};
    const s=String(raw).replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d(?::\d\d)?)$/,"$1T$2+08:00");
    if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(s)||!C.validDate(s.slice(0,10)))throw Error("来源时间不完整");
    const ms=Date.parse(s);
    if(!Number.isFinite(ms))throw Error("无法识别日期");
    const t=C.localTime(ms);
    return {...t,ms,label:t.date+" "+t.time+":"+C.pad(new Date(ms).getUTCSeconds())};
  }
  function eventFromNotice(title,text,posted) {
    // Only one explicit exam time range qualifies. Keep date inference visible.
    if(!/考试安排|考试通知/.test(title) || /取消|待定|延期|另行通知/.test(text))return null;
    const matches=[...text.matchAll(/(?:(20\d\d)年)?(\d{1,2})月(\d{1,2})日\s*(\d{1,2})[:：](\d\d)\s*[-~至—–]\s*(\d{1,2})[:：](\d\d)/g)];
    if(matches.length!==1)return null;
    const [,year,m,d,h,min,end,em]=matches[0];
    let y=Number(year||posted.date.slice(0,4));
    if(!year && posted.date.slice(5,7)==="12" && +m<=2)y++;
    const date=y+"-"+C.pad(m)+"-"+C.pad(d), time=C.pad(h)+":"+min,endTime=C.pad(end)+":"+em;
    if(!C.validDate(date)||!C.validTime(time)||!C.validTime(endTime)||time>=endTime||
       date<posted.date||date>C.shift(posted.date,120))return null;
    return {date,time,endTime,kind:"exam",inferred:!year};
  }

  const aiOrigin="https://sjtu.aihaoke.net/student/course/";
  const labels={
    ok:"已更新", complete:"已更新", partial:"部分成功", empty:"确认空列表", skipped:"本轮跳过",
    config_missing:"未接入", not_enabled:"确认未开通", discovery_not_run:"未执行发现",
    needs_verification:"对应待核实", ambiguous_mapping:"多个候选，待核实", unmatched:"未关联班级",
    discovery_failed:"课程发现失败", matched:"已关联", network_error:"网络读取失败",
    layout_changed:"返回不完整", permission_denied:"课程权限不足", course_license_expired:"课程授权到期",
    auth_expired:"认证过期，请重新授权", not_returned:"本轮未返回", error:"同步失败"
  };
  const describe=status=>Object.hasOwn(labels,status)?labels[status]:"待核实";
  const cancelled=x=>x.cancelled===true || x.canceled===true || ["cancelled","canceled","deleted"].includes(x.state);
  const recordId=v=>{
    if(typeof v==="number")return String(number(v));
    if(typeof v!=="string"||!/^[\w-]{1,128}$/.test(v))throw Error("来源记录编号无效");
    return v;
  };
  function canvasLink(path){
    if(typeof path!=="string"||!/^\/(?!\/)/.test(path)||/[\\\x00-\x1f]/.test(path))return "";
    const u=new URL(path,origin);
    return u.origin===origin && !u.pathname.startsWith("//")?origin+u.pathname:"";
  }
  const sourceLabels={todo:"个人待办",missing_submissions:"缺交",announcement_details:"旧公告正文"};
  function canvas(d){
    if(!Array.isArray(d.courses)||!d.courses.length||!Array.isArray(d.errors)||d.errors.length||
      d.coverage?.status==="failed"||d.coverage?.gaps?.some(g=>g.required))
      throw Error("Canvas 未完整返回，已保留旧记录。请检查登录状态和课程权限。");
    const names=new Map(d.courses.map(c=>[number(c.id),clean(c.name,160)]));
    const records=new Map(), links=new Map();
    const courseScope=x=>x.course&&!x.groupId&&(!x.contextType||/^course$/i.test(x.contextType));
    const planned=d.planned.concat(d.plannedUnmapped||[]);
    const retainedAt=(x,channel)=>x.retainedAt??d.coverage?.retained?.[channel];
    const supplements=[
      ...(d.todo||[]).map((x,i)=>[x,clean(x.type,100)||"unknown","todo",i]),
      ...(d.missingSubmissions||[]).map((x,i)=>[x,"assignment","missing_submissions",i])
    ];
    // Check both entry points before assigning a quiz to a specific assignment.
    // Conflicting evidence must not transfer completion or reminder state.
    for(const x of planned.concat(d.todo||[])){
      if(x.type==="quiz"&&courseScope(x)&&x.id&&x.assignment&&x.todoType!=="grading"){
        const key=number(x.course)+":"+recordId(x.id), target=number(x.assignment);
        links.set(key,links.has(key)&&links.get(key)!==target?null:target);
      }
    }
    // Merge source evidence before formatting. A missing-submission flag is not a submission state.
    function add(x,type,channel,index){
      const cid=x.course==null?null:number(x.course), groupId=x.groupId==null?null:number(x.groupId);
      const grading=x.todoType==="grading";
      const linked=type==="quiz"||type==="discussion_topic"||type==="assignment";
      const quizLink=type==="quiz"&&courseScope(x)&&x.id&&!grading?links.get(cid+":"+x.id):null;
      const assignment=linked && (x.assignment??quizLink);
      let key=assignment?number(assignment):x.id;
      if(["assignments","notices","events"].includes(channel))key=number(x.id);
      const area=grading?"grading-"+type:assignment||type==="assignment"?"assignments":
        type==="quiz"?"quizzes":type==="announcement"?"discussion_topics":type==="calendar_event"?"calendar_events":
        "other-"+encodeURIComponent(type);
      const url=canvasLink(x.htmlUrl);
      const scope=courseScope(x)?cid:"ctx-"+encodeURIComponent(JSON.stringify([cid,groupId,
        clean(x.contextType,40),x.contextId==null?(groupId?"":clean(x.contextName,160)):clean(String(x.contextId),128)]));
      const uncertain=key==null&&!url;
      const suffix=key!=null?recordId(key):url?"path:"+encodeURIComponent(url):"pending:"+d.time+":"+channel+":"+index;
      const id="cv-"+scope+"-"+area+"-"+suffix;
      const name=names.get(cid)||clean(x.contextName,160)||(cid?"未关联在读课程 "+cid:groupId?"小组 "+groupId:"个人或未关联课程");
      const direct=courseScope(x)&&key!=null&&/^\d+$/.test(suffix);
      const link=direct&&area==="calendar_events"?origin+"/calendar?event_id="+suffix:
        direct&&["assignments","quizzes","discussion_topics"].includes(area)?origin+"/courses/"+cid+"/"+area+"/"+suffix:"";
      const staleAt=retainedAt(x,channel);
      const previous=records.get(id);
      const r=previous||{id,course:name,courseId:cid,groupId,type,area,grading,url:url||link,identityUncertain:uncertain,
        sources:[],source:"Canvas · "+name,lastSuccessAt:staleAt||d.time,stale:!!staleAt};
      const source=channel==="todo"||channel==="missing_submissions"?"users/self/"+channel:channel;
      r.sources=[...new Set(r.sources.concat(source,(x.sources||[]).map(v=>clean(v,80)).filter(Boolean)))];
      if(!r.url&&url)r.url=url;
      if(quizLink){
        const alias="cv-"+cid+"-quizzes-"+recordId(x.id);
        r.aliases??=[];
        if(!r.aliases.includes(alias))r.aliases.push(alias);
      }
      if(x.unmappedReason)r.unmappedReason=clean(x.unmappedReason,80);
      if(!previous||!staleAt){
        for(const field of ["title","text","date","end","place","due","open","close","created","points","quizType","allDay","locked","images","attachments"]){
          if((r[field]==null||r[field]==="")&&x[field]!=null)r[field]=x[field];
        }
        r.read ||= x.read===true;
        r.quiz ||= type==="quiz"||x.quiz===true;
        r.missing ||= channel==="missing_submissions"||x.missing===true;
        r.markedComplete ||= x.markedComplete===true||x.plannerOverride?.markedComplete===true||x.completed===true;
        r.cancelled ||= cancelled(x);
        if(x.submitted===true||x.state==="submitted")r.state="submitted";
        else if(!r.state&&["unsubmitted","exempt"].includes(x.state))r.state=x.state;
      }else{
        r.supplementSuccessAt=timestamp(staleAt);
        if(channel==="missing_submissions")r.oldMissing=true;
      }
      records.set(id,r);
    }
    for(const x of d.assignments){
      if(x.types?.length===1&&x.types[0]==="none")continue;
      add(x,"assignment","assignments");
    }
    for(const x of d.notices)add(x,"announcement","notices");
    for(const x of d.events)add(x,"calendar_event","events");
    planned.forEach((x,i)=>add(x,clean(x.type,100)||"unknown","planner",i));
    // A retained Todo must never overrule current missing-submissions data, or vice versa.
    const freshness=([item,,channel])=>retainedAt(item,channel)??Number.MAX_SAFE_INTEGER;
    supplements.sort((a,b)=>freshness(b)-freshness(a));
    for(const args of supplements)add(...args);

    const rows=[];
    for(const x of records.values()){
      const {id,course,courseId,groupId,source,url,sources,unmappedReason,identityUncertain,stale,lastSuccessAt,missing}=x;
      const title=clean(x.title,300)||"标题待核实 · "+x.type;
      const raw=clean(x.text), t=dateParts(x.date);
      const row={id,course,courseId,groupId,source,url,sources,unmappedReason,identityUncertain,stale,lastSuccessAt,
        title,raw,kind:"resource",date:"",time:"",created:dateParts(x.created)?.ms||d.time,missing:!!missing,
        cancelled:!!x.cancelled,sourceType:x.type,read:!!x.read};
      const facts=[];
      if(x.area==="discussion_topics"){
        const exam=t&&!x.cancelled&&eventFromNotice(title,raw,t);
        Object.assign(row,{kind:"notice",date:t?.date||"",time:t?.time||"",created:t?.ms||d.time,
          source:source+" · 公告",note:course+(t?" · "+C.monthDay(t.date)+" 发布":" · 发布时间未知")});
        if(exam){
          Object.assign(row,exam,{headline:title,place:"考场待核实"});
          facts.push("考试时间来自公告正文。"+(exam.inferred?"年份按公告发布日期推算。":"")+"考场请核对个人考试安排。");
        }
        facts.push(raw?raw.slice(0,160)+(raw.length>160?"…":""):"未取得正文。");
        if(x.images||x.attachments)facts.push("含图片或附件，请打开原文核对。");
      }else if(x.area==="calendar_events"){
        const end=dateParts(x.end);
        Object.assign(row,{kind:t?"event":"resource",place:clean(x.place,200),date:t?.date||"",time:x.allDay?"":t?.time||"",
          endTime:t&&!x.allDay&&end?.date===t.date?end.time:"",source:source+" · 日历活动"});
        if(!t)facts.push("活动时间待核实。");
      }else{
        const due=dateParts(x.due),start=dateParts(x.open),close=dateParts(x.close);
        const task=["assignments","quizzes"].includes(x.area)||x.type==="sub_assignment";
        const done=["submitted","exempt"].includes(x.state)||!!x.markedComplete;
        const extra=x.quizType==="practice_quiz"||/bonus|补交窗口|自愿参加/i.test(title);
        const status=x.state==="submitted"?"已提交":x.state==="exempt"?"已豁免":x.markedComplete?"平台标记完成":
          x.state==="unsubmitted"?"平台显示未提交":task?"提交状态待核实":"状态待核实";
        const label=x.grading?"教师批改":x.quiz?"测验":x.type==="assignment"?"作业":
          x.type==="planner_note"?"个人笔记":x.type==="wiki_page"?"课程页面":x.type==="discussion_topic"?"讨论":x.type;
        Object.assign(row,{kind:due&&!x.grading?"task":"resource",place:course,source:source+" · "+label,
          date:due?.date||t?.date||"",time:due?due.time:t?.time||"",dueMs:due?.ms,done,status,extra,
          submitted:x.state==="submitted",needsDate:!x.grading&&!due&&!done&&task});
        if(x.grading)facts.push("教师侧批改事项，不催交。");
        if(missing)facts.push("缺交清单中有此项，请核对提交情况。");
        if(extra)facts.push("练习、加分或补交入口，请确认是否适用。");
        if(due)facts.push("截止时间 "+due.label);
        else if(task)facts.push("未公布截止时刻。");
        if(t&&!due)facts.push("学习计划时间 "+t.label);
        if(start)facts.push("开放时间 "+start.label);
        if(close)facts.push("关闭时间 "+close.label);
        if(Number.isFinite(x.points)&&x.points>0)facts.push("满分 "+x.points+" 分");
        if(x.locked)facts.push("内容暂不可见，请在课程页面核对。");
      }
      if(x.aliases)row.aliases=x.aliases;
      if(unmappedReason||identityUncertain||!x.title)facts.push("课程、标题或来源编号待核实。");
      if(courseId&&!names.has(courseId))facts.push("不在当前在读课程并集。");
      if(x.supplementSuccessAt){
        row.supplementSuccessAt=x.supplementSuccessAt;
        const previous=C.localTime(x.supplementSuccessAt);
        facts.push((x.oldMissing?"旧缺交记录":"旧待办记录")+"本轮未更新，上次成功 "+previous.date+" "+previous.time+"。");
      }
      row.text=facts.join("\n");
      rows.push(row);
    }
    const issues=(d.coverage?.gaps||[]).map(g=>(Object.hasOwn(sourceLabels,g.id)?sourceLabels[g.id]:"补充来源")+" · "+describe(g.status));
    if(d.plannedUnmapped?.length)issues.push(d.plannedUnmapped.length+" 项关联待核实");
    if(!d.coverage)issues.push("旧格式，补充来源覆盖未知");
    if(d.coverage?.unparsedCount)issues.push(number(d.coverage.unparsedCount)+" 条返回内容待核实");
    for(const c of d.sync?.channels||[]){
      const match=/^learning(-bulletin)?-([1-9]\d*)$/.exec(c.key);
      if(!match)throw Error("无效班级来源");
      if(!["ok","empty"].includes(c.status))issues.push("班 "+number(match[2])+
        (match[1]?" 公告":" 任务")+" · "+describe(c.status));
    }
    const coverage=(d.sync?.coverage||[]).map(c=>{
      const cid=number(c.canvasCourseId);
      return (names.get(cid)||"课程 "+cid)+" · "+describe(c.mappingStatus)+(c.aiClassId?" "+number(c.aiClassId):"");
    });
    return {key:"canvas",label:"Canvas",time:d.time,rows,issues,coverage,
      learningStatus:clean(d.sync?.learningStatus,40),
      info:names.size+" 门课 · "+d.notices.length+" 条公告 · "+planned.length+" 条学习计划 · "+
        (d.todo?.length??0)+" 条个人待办 · "+(d.missingSubmissions?.length??0)+" 条缺交记录"};
  }

  function learning(d){
    const cid=number(d.course), bulletin=d.provider==="learning-bulletin";
    const items=bulletin?d.bulletins:d.tasks;
    if(!Array.isArray(items)||items.length!==d.total||(!d.total&&d.confirmedEmpty!==true)||
      (d.total&&d.confirmedEmpty===true))throw Error("清单缺页或空列表未经确认");
    const name=clean(d.name,160)||"AI 好课", course=name+" · 班 "+cid;
    const label=course+(bulletin?" · 公告":" · Learning Tasks");
    const url=aiOrigin+cid+(bulletin?"/bulletin":"/task");
    const base={course,source:label,url,aiCourseId:cid,canvasCourseId:d.canvasCourseId==null?null:number(d.canvasCourseId)};
    let mandatory=0,completed=0,optional=0;
    const rows=items.map(t=>{
      if(t.course!=null&&number(t.course)!==cid)throw Error("记录班号不一致");
      if(bulletin){
        const id=recordId(t.bulletinId??t.id);
        if(t.id!=null&&recordId(t.id)!==id)throw Error("公告编号不一致");
        const published=dateParts(Object.hasOwn(t,"publishedAt")?t.publishedAt:t.date);
        const updated=dateParts(t.updatedAt),raw=clean(t.text);
        return {...base,id:"ai-"+cid+"-bulletin-"+id,kind:"notice",title:clean(t.title,240),
          raw,read:t.read===true,cancelled:cancelled(t),date:published?.date||"",time:published?.time||"",
          created:published?.ms||updated?.ms||d.time,note:course+(published?" · "+C.monthDay(published.date)+" 发布":" · 发布时间未知"),
          text:[published?"发布 "+published.label:"未提供发布时间",updated?"更新 "+updated.label:"",
            clean(t.author,80),raw?raw.slice(0,160)+(raw.length>160?"…":""):"未取得正文。",
            t.images||t.attachments?"含图片或附件，请打开原文核对。":""].filter(Boolean).join("\n")};
      }
      if([t.requireFlag,t.doneFlag].some(v=>v!=null&&v!==0&&v!==1))throw Error("学习任务状态无效");
      const due=dateParts(t.endTime),start=dateParts(t.beginTime),late=dateParts(t.lateTime);
      const required=t.requireFlag===1,done=t.doneFlag===1;
      if(required){mandatory++;if(done)completed++;}
      if(t.requireFlag===0)optional++;
      const status=done?"平台显示已完成":t.doneFlag===0?"平台暂未显示完成":"完成状态待核实";
      return {...base,id:"ai-"+cid+"-"+number(t.taskId),kind:required&&due?"task":"resource",
        title:clean(t.taskName,240),date:due?.date||"",time:due?.time||"",dueMs:due?.ms,done,cancelled:cancelled(t),
        place:"AI 教学平台",created:start?.ms||d.time,status,needsDate:!due&&required&&!done,
        text:[required?"必做任务":t.requireFlag===0?"选读资料，不计入待办。":"必做属性待核实",
          start?"开始时间 "+start.label:"",due?"正常截止 "+due.label:"未提供截止时间",
          late?"补交期限字段 "+late.label+"，不替代正常截止时间。":""].filter(Boolean).join("\n")};
    });
    const info=!items.length?"确认空列表":bulletin?items.length+" 条公告":
      mandatory+" 项必做，"+completed+" 项已完成 · "+optional+" 项选读";
    const mappingStatus=clean(d.sync?.mappingStatus,40);
    const mapping=mappingStatus?" · "+describe(mappingStatus)+(base.canvasCourseId?" Canvas "+base.canvasCourseId:""):"";
    return {key:d.provider+"-"+cid,label,time:d.time,rows,confirmedEmpty:items.length===0,mappingStatus,info:info+mapping};
  }
  function timestamp(ms){
    if(!Number.isSafeInteger(ms)||ms<1e12||ms>Date.now()+86400000)throw Error("数据时间不正确");
    return ms;
  }
  function parse(raw){
    timestamp(raw?.time);
    const pack=raw.provider==="canvas"?canvas(raw):["learning","learning-bulletin"].includes(raw.provider)?learning(raw):null;
    if(!pack||pack.rows.length>10000||pack.rows.some(r=>!r.title)||new Set(pack.rows.map(r=>r.id)).size!==pack.rows.length)
      throw Error("不支持的校园数据或出现重复编号");
    pack.at=timestamp(raw.sync?.at??pack.time);
    if(pack.at<pack.time)throw Error("读取时间早于来源快照");
    pack.status=clean(raw.sync?.status,40)||(raw.provider==="canvas"?raw.coverage?.status:null)||(pack.confirmedEmpty?"empty":"ok");
    pack.stale=raw.provider!=="canvas"&&!["ok","empty"].includes(pack.status);
    for(const row of pack.rows){
      row.lastSuccessAt=timestamp(row.lastSuccessAt??pack.time);
      row.stale=!!row.stale||pack.stale;
      if(row.cancelled){row.status="已取消";row.needsDate=false;}
    }
    return pack;
  }
  function combine(state,inputs,ms){
    const next={...state.sources},sent={...state.sent};
    const changes=[],alerts=[];
    let imported=false;

    const reminderKey=r=>r.id+"@"+r.date+r.time;
    // Validate the entire import before replacing any source or local reminder state.
    const batch=new Map();
    for(const raw of inputs){
      const pack=parse(raw),other=batch.get(pack.key);
      if(other&&JSON.stringify(other)!==JSON.stringify(pack))throw Error("同一来源含多份不同的清单");
      batch.set(pack.key,pack);
    }
    for(const pack of batch.values()){
      const change=(type,row)=>changes.push({key:pack.key,id:row.id,type,title:row.title,time:ms});
      const last=next[pack.key],previousAt=last?.at??last?.time;
      if(last&&(pack.time<last.time||pack.at<previousAt))throw Error("这份清单比已有数据更早，已保留最新记录");
      if(last?.at===pack.at&&last.time===pack.time&&last.status===pack.status)continue;
      imported=true;
      const past=new Map((last?.rows||[]).map(r=>[r.id,r]));
      // Marks survive an absent row, but cannot bring its content back into the list.
      const marks={...last?.marks};
      for(const row of pack.rows){
        let old=past.get(row.id);
        for(const alias of row.aliases||[]){
          const prior=past.get(alias);
          if(prior){
            const key=reminderKey(prior);
            const dest=row.id+"@"+prior.date+prior.time;
            if(sent[key]&&(!sent[dest]||sent[key].when>sent[dest].when))sent[dest]=sent[key];
            delete sent[key];
            old=old||prior;
            past.delete(alias);
          }
          if(prior?.localDone||marks[alias]?.localDone)row.localDone=true;
          delete marks[alias];
        }
        past.delete(row.id);
        row.synced=true;
        row.remoteDone=!!row.done;
        if(row.localDone)row.done=true;
        const mark=old||marks[row.id];
        delete marks[row.id];
        if(mark&&!row.identityUncertain){
          if(mark.read&&mark.raw===row.raw)row.read=true;
          if(mark.localDone){row.localDone=true;row.done=true;}
        }
        if(!old){
          if(!row.stale)change(row.cancelled?"cancelled":"added",row);
          continue;
        }
        row.created=old.created??row.created;
        const moved=row.date!==old.date||row.time!==old.time||row.dueMs!==old.dueMs||
          (["event","exam"].includes(row.kind)&&row.place!==old.place);
        if(row.stale){row.changed=old.changed;continue;}
        if(row.cancelled&&!old.cancelled)change("cancelled",row);
        if(!row.cancelled){
          if(old.cancelled)change("reopened",row);
          if(row.remoteDone&&!old.remoteDone)change(row.submitted?"submitted":"completed",row);
          if(!row.remoteDone&&old.remoteDone)change("unconfirmed",row);
          if(row.raw!==old.raw&&row.kind==="notice"){row.created=ms;change("updated",row);}
        }
        if(row.cancelled||moved)delete sent[reminderKey(old)];
        if(moved&&!row.cancelled&&["task","event","exam"].some(k=>row.kind===k||old.kind===k)){
          row.changed="原安排 "+(old.date||"时间待定")+" "+(old.time||"")+" "+(old.place||"");
          row.created=ms;
          change("moved",row);
          if(!row.done&&row.date&&row.kind!=="resource"&&state.reminder!=="none"&&
             (row.time?(row.dueMs??C.stamp(row.date,row.time))>ms:row.date>=C.localTime(ms).date)){
            alerts.push({id:"moved-"+row.id,target:row.id,title:"安排变更 · "+row.title,
              text:[row.date,row.time,row.place].filter(Boolean).join(" ")});
          }
        }else if(old.changed)row.changed=old.changed;
      }
      // A confirmed empty channel supersedes its old file. A missing row is not a cancellation.
      for(const old of past.values()){
        if(!old.notReturned)change("not_returned",old);
        if(old.identityUncertain)continue;
        if(old.localDone||old.read)marks[old.id]={localDone:!!old.localDone,read:!!old.read,raw:old.read?old.raw:undefined};
        if(pack.confirmedEmpty||old.cancelled)continue;
        if(!old.done&&["task","exam"].includes(old.kind)&&old.date>=C.localTime(ms).date)
          pack.rows.push({...old,stale:true,notReturned:true,status:"本次未返回，请到原平台核实"});
      }
      if(Object.keys(marks).length)pack.marks=marks;
      next[pack.key]=pack;
    }
    state.sources=next;
    state.sent=sent;
    if(imported)state.changes=changes;
    state.demo=false;
    return alerts;
  }
  return {parse,combine,eventFromNotice,describe};
})();
if(typeof module!=="undefined")module.exports=Feeds;
