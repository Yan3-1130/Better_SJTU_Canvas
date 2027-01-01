(() => {
  "use strict";
  const C=Campus;
  const $=selector=>document.querySelector(selector);
  const panel=$("#panel");
  let state, day=C.localTime().date, today=day, dialogReturn=null, pendingImport=null;
  let inboxFilter="all", toastId, editId="", selectedReport=0;
  const icons={
    left:"M15 5l-7 7 7 7",right:"M9 5l7 7-7 7",down:"M6 9l6 6 6-6",
    plus:"M12 4v16M4 12h16",close:"M5 5l14 14M5 19L19 5",
    check:"M5 12l4 4 10-10",complete:"M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6",
    calendar:"M4 5h16v16H4zM4 10h16M8 3v4m8-4v4M8 14h1m3 0h1m3 0h1m-9 3h1m3 0h1",
    bell:"M5 16l1-7a6 6 0 0 1 6-6m6 7 1 6 2 2H3zM10 21q2 2 4 0M21 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
    clock:"M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 3",
    pin:"M12 22S4 15 4 10a8 8 0 1 1 16 0c0 5-8 12-8 12zM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
    people:"M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 20q0-6 7-6t7 6m0-16q6 3 0 7m2 3q4 1 4 6",
    task:"M18 12v8H5V3h8M3 7h4m-4 5h4m-4 5h4m3-2 1-4 9-9 2 2-9 10z",
    school:"M2 9l10-5 10 5-10 5zM5 11v6q7 6 14 0v-6m3-2v7",
    news:"M6 20a3 3 0 0 1-3-3V7h4m-1 13h12a3 3 0 0 0 3-3V3H7v14q0 3-2 2.7M11 7h6m-6 4h6m-6 4h3",
    settings:"M3 6h3m4 0h11M3 12h10m4 0h4M3 18h5m4 0h9M10 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0M12 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
    info:"M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0M12 8h.01M11 11h1v5h1",
    book:"M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5Q16 3 12 6v14",
    timer:"M12 6v6l4 2m-4-12v1m10 9h-1m-9 10v-1M2 12h1M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0",
    swap:"M3 8h17l-4-4M21 16H4l4 4",
    computer:"M2 4h20v13H2zM12 17v4m-4 0h8"
  };
  const icon=name=>`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${icons[name]}"/></svg>`;
  document.querySelectorAll("[data-ico]").forEach(el=>el.outerHTML=icon(el.dataset.ico));
  const esc=text=>String(text??"").replace(/[&<>"']/g,c=>"&#"+c.charCodeAt(0)+";");
  const list=()=>C.active(state);
  const find=id=>list().find(it=>it.id===id);
  const btn=(action,text,cls="subtle",id="")=>`<button type="button" class="${cls}" data-act="${action}" data-id="${esc(id)}">${text}</button>`;
  const oneLine=(name,text)=>`<span class="line">${icon(name)}${esc(text)}</span>`;
  const title=it=>esc(it.headline||it.title);
  const empty=(text,action="")=>`<div class="empty">${icon("calendar")}<p>${text}</p>${action}</div>`;
  function style(it){
    return it.kind==="event" && !it.headline?"gather":it.kind;
  }
  function itemIcon(it){
    return {event:"pin",gather:"people",course:"book",task:"task",exam:"school",notice:"bell"}[style(it)];
  }
  function slot(it){
    const start=it.date<day?"跨日":it.time||"全天";
    const end=it.endTime && (!it.endDate||it.endDate===day)?it.endTime:"";
    const suffix=it.kind==="task"?(it.done?"已完成":it.time?"截止":"当天截止 · 时刻待定"):it.kind==="course"?"课程":it.kind==="exam"?"考试":"";
    const meta=[suffix,it.extra?"按需核对":"",it.place].filter(Boolean).join(" · ")||it.source;
    return `<div class="slot ${style(it)} ${it.done?"completed":""} ${it.extra?"optional":""}">
      <span class="when">${start}${end?`<small>${end}</small>`:""}</span>
      <span class="thread" aria-hidden="true"></span>
      <button class="event-card" data-act="open" data-id="${esc(it.id)}">
        ${icon(itemIcon(it))}
        <span class="grow"><span class="title">${esc(it.title)}</span>
        <span class="meta">${icon(it.done?"check":it.kind==="task"?"clock":it.place?"pin":"calendar")}${esc(meta)}</span></span>
        ${icon("right")}
      </button>
    </div>`;
  }
  function feedItem(it){
    const task=it.kind==="task", complete=it.done;
    const overdue=it.date<today || (it.date===today && it.time && it.time<C.localTime().time);
    const due=[C.relative(it.date,today),it.time,"截止"].filter(Boolean).join(" ");
    const caption=it.kind==="resource"?(it.needsDate?"未标截止 · 请核对 · ":"")+it.source:task?(complete?(it.status&&!it.localDone?it.status:"已完成"):
      due+(overdue?" · 已过期":"")+(it.extra?" · 按需核对":"")+(it.course?" · "+it.course:"")):it.kind==="notice"?(it.note||it.source):
      [C.relative(it.date,today),it.time,"·",it.place].filter(Boolean).join(" ");
    const tag=[it.cancelled?"已取消":"",it.stale?"沿用旧数据，待核实":"",it.missing?"缺交记录":"",
      it.unmappedReason||it.identityUncertain?"关联待核实":"",it.changed?"安排变更":""].filter(Boolean).join(" · ");
    const mark=it.cancelled||it.identityUncertain?"":it.remoteDone?icon("complete"):task?`<button class="mark" data-act="toggle" data-id="${esc(it.id)}" aria-label="${complete?"撤销完成":"标记完成"} ${title(it)}" aria-pressed="${!!complete}">${complete?icon("complete"):""}</button>`:"";
    return `<div class="feed-item ${complete?"completed":""}">${mark}
      <button class="detail" data-act="open" data-id="${esc(it.id)}">
        <span class="grow"><span class="title">${title(it)}</span>
        <span class="meta ${task&&!complete&&it.date<=today?"hot":""}">${esc([tag,caption].filter(Boolean).join(" · "))}</span></span>
        ${!task&&it.kind!=="resource"&&!it.read?'<span class="unread" aria-label="未读"></span>':""}${icon("right")}
      </button></div>`;
  }
  function feedRows(){
    const [tasks,notices]=C.inbox(list());
    const pending=tasks.filter(it=>!it.done);
    const fresh=pending.filter(it=>!it.synced||it.date>=today);
    const soon=fresh.filter(it=>it.date<=C.shift(today,4));
    return [...soon,...notices.filter(it=>!it.read&&it.date>=C.shift(today,-3)),...list().filter(it=>it.needsDate),...fresh.filter(it=>!soon.includes(it)),
      ...notices.filter(it=>!it.read&&it.date<C.shift(today,-3)),...pending.filter(it=>!fresh.includes(it)),
      ...notices.filter(it=>it.read),...tasks.filter(it=>it.done)];
  }
  function paint(){
    const now=C.localTime().date;
    if (now!==today && day===today)day=now;
    today=now;
    document.title="校园时间轴 · "+C.monthDay(day);
    $("#mode").innerHTML=(state.demo?"示例模式":"我的日程")+icon("swap");
    $("#mode").setAttribute("aria-label",state.demo?"示例模式，切换到我的日程":"我的日程，切换到示例模式");
    $("#timeLabel").textContent=state.digestTime;
    $("#selectedDate").textContent=day.slice(5).replace("-",".");
    $("#dayLabel").textContent=(day===today?"今天 · ":day.slice(0,4)+" · ")+C.dayName(day);
    $("#picker").value=day;
    $("#today").hidden=day===today;
    $("#classes").checked=state.showClasses;
    const items=list(),first=C.monday(day);
    $("#week").innerHTML=Array.from({length:7},(_,i)=>{
      const d=C.shift(first,i);
      const has=items.some(it=>(state.showClasses||it.kind!=="course")&&C.occurs(it,d));
      return `<button class="day ${d===today?"is-today":""}" data-act="day" data-id="${d}"
        aria-label="${C.monthDay(d)} ${C.dayName(d)}${has?"，有安排":""}" aria-pressed="${day===d}">
        ${"一二三四五六日"[i]}<b>${+d.slice(-2)}</b><i class="${has?"":"blank"}"></i></button>`;
    }).join("");
    $("#planTitle").textContent=C.relative(day,today)+"的安排";
    const plan=C.schedule(items,day,state.showClasses);
    const hidden=!state.showClasses && items.some(it=>it.kind==="course"&&C.occurs(it,day));
    const next=items.filter(it=>it.synced&&!it.cancelled&&!it.done&&["task","exam"].includes(it.kind)&&it.date>day)
      .sort((a,b)=>(a.date+a.time).localeCompare(b.date+b.time)).slice(0,6);
    const upcoming=day===today&&next.length&&!plan.length&&!hidden?
      '<div class="next-head">今天暂无已录入的安排 · 以下为近期事项</div>'+
      [...new Set(next.map(it=>it.date))].map(date=>'<div class="next-item"><span>'+C.monthDay(date)+' · '+C.dayName(date)+'</span>'+
        next.filter(x=>x.date===date).map(slot).join("")+'</div>').join(""):"";
    $("#agenda").innerHTML=plan.map(slot).join("")||upcoming||empty(hidden?"这一天的课程已隐藏":"这天还没有安排",hidden?btn("show","显示课表"):btn("add","添加日程"));
    const rows=feedRows();
    $("#feed").innerHTML=rows.slice(0,4).map(feedItem).join("")||empty("当前没有待办或通知",btn("addTask","添加待办"));
    const latest=state.demo?null:state.reports[0];
    const ready=latest?.date===today;
    const brief=ready?C.digestLine(latest):"每天 "+state.digestTime+" · "+(state.demo?"预览示例简报":"查看今日预览");
    $("#digestBar").innerHTML=icon("news")+`<span class="grow"><span class="title">${ready?"今日简报已生成":"每日简报"}</span><span class="meta">${esc(brief)}</span></span>`+icon("right");
    const packs=Object.values(state.sources||{});
    const sourceNote=state.demo?"当前为虚构示例，不会发送提醒":packs.length?
      "本机快照 · "+(state.sources.canvas?.status==="partial"?"部分成功 · ":"")+
      syncTime(Math.max(...packs.map(p=>p.at||p.time)))+" · 在校园消息中查看各来源":state.imported.length?"已导入 "+state.imported.length+" 节课 · "+C.monthDay(state.importDate)+" 更新":"本机日程 · 未连接学校系统";
    const msg=state.deliveryError&&!state.demo?"上次桌面通知发送失败，请检查权限":sourceNote;
    const modeLabel=Local.companion
      ? (Local.getDaemonInfo()?.sseConnected===false?"本机后台连接中断 · 提醒设置":"本机后台自动运行中 · 提醒设置")
      : (Local.extension?"扩展版 · 提醒设置":"网页版 · 打开页面时检查提醒");
    $("#context").innerHTML=`<div class="footer-line">${oneLine("info",msg)}
      ${state.demo?btn("mode","使用我的日程 "+icon("right"),"text"):btn("settings",modeLabel,"text")}</div>`;
  }
  function toast(message,action,label,id) {
    const node=$("#toast");
    clearTimeout(toastId);
    node.innerHTML=esc(message)+(action?btn(action,label,"",id):"");
    node.hidden=false;
    toastId=setTimeout(()=>node.hidden=true,action?9000:3200);
  }
  function modal(heading,html) {
    $("#toast").hidden=true;
    if(!panel.open)dialogReturn=document.activeElement;
    panel.innerHTML=`<div class="dialog-head"><h2 id="panelTitle">${esc(heading)}</h2>
      <button class="icon-btn" data-act="dismiss" aria-label="关闭">${icon("close")}</button></div><div class="content">
      <div role="alert" class="message" id="message"></div>${html}</div>`;
    if(!panel.open)panel.showModal();
    panel.scrollTop=0;
    (panel.querySelector("[autofocus]")||panel.querySelector(".icon-btn"))?.focus({preventScroll:true});
  }
  function problem(error) {
    const msg=error.name==="QuotaExceededError"?"存储空间不足，未保存本次修改":error.message||"无法保存，请检查浏览器的本地存储设置";
    if(panel.open){$("#message").textContent=msg;panel.scrollTop=0;}
    else {$("#err").hidden=false;$("#err").textContent=msg;}
  }
  function onTickAlerts(alerts) {
    if(!alerts.length || panel.open || state.demo)return;
    const latest=alerts.at(-1);
    toast(alerts.length>1?"有 "+alerts.length+" 条新提醒":latest.title+" · "+latest.text,alerts.length>1?"inbox":latest.target==="digest"?"brief":"open","查看",latest.target);
  }
  async function change(action) {
    const result=await Local.send(action);
    const changed=!state||action.type!=="tick"||result.state.demoDate!==state.demoDate||result.alerts.length||today!==C.localTime().date;
    state=result.state;
    $("#err").hidden=true;
    if(changed)paint();
    if(action.type==="tick")onTickAlerts(result.alerts);
    return result;
  }
  function showDetails(it){
    if(!it) return toast("此条目已更新");
    const canEdit=!it.sample&&!it.imported&&!it.synced;
    const date=it.date?C.monthDay(it.date)+" "+C.dayName(it.date):"";
    const multi=it.endDate&&it.endDate!==it.date;
    const when=it.date?[date,it.time||"未指定时间",multi?"至 "+C.monthDay(it.endDate):it.endTime?"–":"",it.endTime,it.kind==="task"?"截止":it.kind==="notice"?"发布":""].filter(Boolean).join(" "):it.kind==="notice"?"发布时间未知":"未提供日期";
    const task=it.kind==="task";
    const links=[];
    if(canEdit)links.push(btn("remove","删除","danger",it.id),btn("edit","编辑","subtle",it.id));
    if(it.synced&&it.url)links.push(`<a class="subtle origin-link" rel="noopener noreferrer" target="_blank" href="${esc(it.url)}">打开来源 ↗</a>`);
    if(task&&!it.remoteDone&&!it.cancelled&&!it.identityUncertain)links.push(btn("toggle",it.done?"撤销完成":icon("check")+"标记完成","primary",it.id));
    else if(!it.cancelled&&it.date&&!["notice","resource"].includes(it.kind))links.push(btn("jump","查看当天","primary",it.date));
    modal(C.kindNames[it.kind],`<h3 class="dialog-title">${title(it)}</h3>
      <p class="desc">${esc(it.source)}${it.sample?" · 示例内容":""}${it.status?" · "+esc(it.status):task?(it.done?" · 已完成":" · 未完成"):""}${it.localDone?" · 本地标记完成":""}</p>
      ${it.lastSuccessAt?'<p class="note">'+(it.stale?"沿用旧数据，":"")+"上次成功 "+syncTime(it.lastSuccessAt)+'</p>':""}
      ${it.sources?.length?'<p class="note">来源记录 · '+esc(it.sources.join(" / "))+'</p>':""}
      ${it.changed?'<p class="hot">'+esc(it.changed)+'</p>':""}
      <div class="facts ${style(it)}">${oneLine("clock",when)}${it.place?oneLine(task?"computer":"pin",it.place):""}</div>
      ${it.text?`<p class="body-copy">${esc(it.text)}</p>`:""}
      ${it.raw?`<details class="original"><summary>展开原文</summary><p>${esc(it.raw)}</p></details>`:""}
      <div class="form-actions">${links.join("")}</div>`);
  }
  function showInbox(){
    const rows=inboxFilter==="resource"?list().filter(x=>x.kind==="resource"):
      feedRows().filter(it=>inboxFilter==="all"||(inboxFilter==="tasks"?it.kind==="task"||it.needsDate:it.kind==="notice"||it.headline));
    modal("待办与通知",`<div class="choice">${[["all","全部"],["tasks","待办"],["news","通知"],["resource","资料与无截止项"]].map(([k,n])=>
      `<button class="chip" data-act="filter" data-id="${k}" aria-pressed="${inboxFilter===k}">${n}</button>`).join("")}</div>
      <div class="list-body">${rows.map(feedItem).join("")||empty("暂无内容")}</div>${btn("addTask",icon("plus")+"添加待办","primary")}`);
  }
  function edit(it=null,initial="event") {
    editId=it?.id||"";
    const kind=it?.kind||initial;
    const options=["event","task","course","exam"].map(k=>`<option value="${k}" ${kind===k?"selected":""}>${C.kindNames[k]}</option>`).join("");
    const dateInput=(name,label,value)=>`<label class="field">${label}<input name="${name}" type="date" min="1901-01-01" max="2198-12-31" ${name==="date"?"required":""} value="${value||""}"></label>`;
    const timeInput=(name,label,value)=>`<label class="field"><span id="input-${name}">${label}</span><input name="${name}" type="time" value="${value||""}"></label>`;
    modal(it?"编辑日程":"添加日程",`<form id="editor" class="form-grid">
      <label class="field">事项<input autofocus required autocomplete="off" name="title" maxlength="100" value="${esc(it?.title)}" placeholder="例如，机械设计小组讨论"></label>
      <label class="field">类型<select id="kind" name="kind">${options}</select></label>
      <div class="pair">${dateInput("date","日期",it?.date||day)}${timeInput("time","时间（选填）",it?.time)}</div>
      <label class="field" id="repeat">连续周数（含本周）<input type="number" min="1" max="32" name="weeks" value="1"></label>
      <label class="field">地点或平台（选填）<input name="place" maxlength="100" value="${esc(it?.place)}" placeholder="图书馆二楼 / Canvas"></label>
      <details class="extras" ${it?.endDate||it?.endTime||it?.text?"open":""}>
        <summary id="extraTitle">结束时间与备注</summary>
        <div id="endRow" class="pair">${dateInput("endDate","结束日期（选填）",it?.endDate)}${timeInput("endTime","结束时间（选填）",it?.endTime)}</div>
        <label class="field">备注（选填）<textarea rows="2" maxlength="4000" name="text" placeholder="记下细节或作业要求">${esc(it?.text)}</textarea></label>
      </details>
      ${state.demo?'<p class="note">保存后自动切到「我的日程」，示例将隐藏。</p>':""}
      <div class="form-actions">${btn("dismiss","取消")}<button class="primary" type="submit">保存</button></div>
    </form>`);
    function adapt(){
      const k=$("#kind").value;
      $("#endRow").hidden=k==="task";
      $("#extraTitle").textContent=k==="task"?"备注与作业要求":"结束时间与备注";
      for(const input of $("#endRow").querySelectorAll("input"))input.disabled=k==="task";
      $("#repeat").hidden=k!=="course"||!!editId;
      $("#repeat input").disabled=$("#repeat").hidden;
      $("#input-time").textContent=k==="task"?"截止时间（选填）":"时间（选填）";
    }
    $("#kind").addEventListener("change",adapt);
    adapt();
  }
  async function saveItem(form){
    const data=new FormData(form), val=name=>String(data.get(name)||"").trim();
    const kind=val("kind"),task=kind==="task";
    const item={id:editId||crypto.randomUUID(),kind,title:val("title"),date:val("date"),time:val("time"),
      endDate:task?"":val("endDate"),endTime:task?"":val("endTime"),place:val("place"),text:val("text")};
    if(!item.title)throw Error("请填写事项");
    const weeks=kind==="course"&&!editId?Number(val("weeks")):1;
    if(!weeks)throw Error("请填写连续周数");
    const res=await change({type:"save",item,weeks,edit:!!editId});
    day=item.date;paint();panel.close();
    if(res.alerts.some(a=>a.target===item.id))onTickAlerts(res.alerts);
    else toast(weeks>1?`已添加 ${weeks} 周课程`:"已保存到我的日程");
  }
  function showBrief(){
    const real=!state.demo, history=real?state.reports:[];
    const preview=C.summarize(list(),state.demo?C.stamp(today,"20:00"):Date.now(),history[0]?.created);
    const recent=history[0]?.date===today;
    const versions=recent?history:[preview,...history];
    const r=versions[selectedReport]||versions[0], isPreview=r===preview;
    const heading=isPreview?(real?"今日预览":"示例简报"):C.monthDay(r.date)+" · "+r.time+" 生成";
    function group(name,rows){
      if(!rows.length)return "";
      return `<h3 class="section-name">${name}</h3>`+rows.map(row=>{
        const body=`<span class="title">${esc(row.title)}</span><span class="meta">${esc(row.text)}</span>`;
        const current=find(row.id);
        return current&&current.title===row.title?btn("open",body,"summary-line",row.id):`<div class="summary-line">${body}</div>`;
      }).join("");
    }
    modal("每日简报",`<div class="between"><b>${heading}</b>${btn("settings",state.digestTime+" · 调整","text")}</div>
      <div class="facts">${oneLine("news",C.digestLine(r))}</div>
      ${group("截至明天的待办",r.pending)}${group("明天的安排",r.next)}${group("新增任务与通知",r.updates)}
      <p class="note">${isPreview?"预览不会占用今天的定时简报。":"简报按生成时的内容保存，最新安排以时间轴为准。"}</p>
      ${versions.length>1?`<h3 class="section-name">最近简报</h3><div class="choice">${versions.map((version,i)=>`<button class="chip" data-act="report" data-id="${i}" aria-pressed="${version===r}">${version.date.slice(5)}</button>`).join("")}</div>`:""}`);
  }
  function settings(){
    const runtime=Local.companion?"由本机后台直接发送 Windows 系统通知，关掉浏览器和本页面后仍会按时提醒。":
      Local.extension?"浏览器运行时，即使关掉时间轴标签页也会检查提醒。":"网页版仅在页面运行时检查。关页后需要浏览器扩展版或本机后台才能提醒。";
    const available=Local.companion || Local.extension || ("Notification" in window && window.isSecureContext);
    const storageNote=Local.companion?"数据保存在本机私有后台目录，页面标记完成与偏好修改实时同步至后台。":"数据只保存在当前浏览器，网页版与扩展版各自保存。";
    modal("提醒设置",`<form id="prefs" class="form-grid">
      <label class="field">每日简报时间（北京时间）<input type="time" name="time" value="${state.digestTime}" required></label>
      <p class="note">每天一份，默认 20:00。当天已经生成的简报不会重复发送。</p>
      <label class="field">待办与考试提醒<select name="frequency">
        ${[["standard","提前 24 小时和 3 小时"],["final","仅提前 3 小时"],["none","仅出现在日程与简报"]].map(([k,n])=>`<option value="${k}" ${state.reminder===k?"selected":""}>${n}</option>`).join("")}
      </select></label>
      <label class="check between">桌面通知<input type="checkbox" role="switch" name="desktop" ${state.notifications?"checked":""} ${available?"":"disabled"}></label>
      <p class="note">${available?runtime:"此浏览器无法使用桌面通知，仍可查看页面内简报。"} 示例不会发送通知。</p>
      ${Local.companion?`<div>${btn("test-notify","发送虚构测试通知","subtle")}</div>`:""}
      <div class="line">${icon("computer")}<span class="note">${storageNote}</span></div>
      <div class="form-actions">${btn("dismiss","取消")}<button class="primary" type="submit">保存设置</button></div>
    </form>`);
  }
  async function savePrefs(form) {
    const data=new FormData(form),notifications=data.has("desktop");
    if(notifications && !Local.extension && !Local.companion && Notification.permission!=="granted") {
      const permission=await Notification.requestPermission();
      if(permission!=="granted"){
        form.elements.desktop.checked=false;
        throw Error("未获得通知权限。可先保存其他设置，再检查浏览器权限。");
      }
    }
    await change({type:"prefs",time:data.get("time"),reminder:data.get("frequency"),notifications});
    panel.close();
    toast("简报时间已设为每天 "+state.digestTime);
  }
  function syncTime(ms){
    const d=C.localTime(ms);
    return C.monthDay(d.date)+" "+d.time;
  }
  function showSources(){
    const packs=Object.values(state.sources||{});
    const html=packs.map(p=>{
      const missing=p.rows.filter(r=>r.stale).length;
      const issues=(p.issues||[]).map(issue=>'<p class="hot">'+esc(issue)+'</p>').join("");
      const mapping=p.coverage?.length?'<details><summary>课程对应关系</summary>'+
        p.coverage.map(line=>'<p class="note">'+esc(line)+'</p>').join("")+'</details>':"";
      const status=p.status?Feeds.describe(p.status):"旧快照";
      return `<section class="source-block"><h3>${esc(p.label)}</h3>
        <p>${esc(status)}${p.stale?" · 沿用旧数据":""}${p.learningStatus?" · AI 好课"+esc(Feeds.describe(p.learningStatus)):""}</p>
        <p>${esc(p.info)}</p>${issues}${mapping}
        <div class="between"><span class="note">${p.stale?"上次成功":"读取于"} ${syncTime(p.time)}</span>
        ${btn("source-list","查看清单","text",p.key)}${btn("forget-ask","移除","text",p.key)}</div>
        ${missing?'<p class="hot">'+missing+' 项未重新确认，请核对原平台。</p>':""}</section>`;
    }).join("");
    const labels={added:"新增",moved:"改期或地点变更",submitted:"已提交",completed:"平台已完成",cancelled:"已取消",
      not_returned:"本轮未返回",unconfirmed:"完成状态待核实",reopened:"重新开放",updated:"正文更新"};
    const changes=(state.changes||[]).map(c=>'<p class="note">'+esc(labels[c.type])+' · '+esc(c.title)+'</p>');
    const dm=Local.companion?Local.getDaemonInfo():null;
    const daemonBlock=Local.companion?`<section class="source-block"><h3>本机后台自动同步</h3>
      <p>${dm?.running?"运行中":"状态待刷新"}${dm?.schedule?.inBackoff?" · 失败退避重试中":""}${dm?.sync?.status?" · 最近状态："+esc(Feeds.describe(dm.sync.status)):""}</p>
      <p class="note">上次成功：${dm?.schedule?.lastSuccessAt?syncTime(dm.schedule.lastSuccessAt):"暂无"} · 下次自动检查：${dm?.schedule?.nextSyncAt?syncTime(dm.schedule.nextSyncAt):"待定"}</p>
      ${dm?.sync?.recoveryHint?'<p class="hot">'+esc(dm.sync.recoveryHint)+'</p>':""}
      <div>${btn("daemon-refresh","立即同步刷新","primary")}</div></section>`:"";
    modal("校园消息",`<div class="form-grid">
      <p class="note">这是一份本机快照。来源状态截至读取时，校内的提交和已读状态不会被修改。</p>
      ${daemonBlock}
      ${changes.length?'<details><summary>最近一次导入的变化（'+changes.length+'）</summary>'+changes.join("")+'</details>':""}
      ${html}
      ${Local.extension?btn("pull","从已登录的交大 Canvas 更新","primary")+
      '<p class="note">只读控制面板中的课程、作业、学习计划、日历和近期公告。AI 好课任务和公告可通过本机快照导入。</p>':
      Local.companion?'<p class="note">当前连接本机后台，新消息会自动推送到本页；也可手动导入其他快照文件。</p>':
      '<p class="note">网页可导入本机采集的消息文件。扩展版还可以在同一浏览器登录后手动更新 Canvas。</p>'}
      <label class="field">导入校园消息快照（JSON）<input id="messagesFile" type="file" accept=".json,application/json"></label>
      <div id="msgPreview" aria-live="polite"></div>
      <div class="form-actions"><button class="primary" id="acceptMessages" disabled>确认更新</button></div></div>`);
    let inputs;
    const input=$("#messagesFile"),submit=$("#acceptMessages");
    input.addEventListener("change",async()=>{
      submit.disabled=true;$("#msgPreview").textContent="";$("#message").textContent="";
      const file=input.files[0];if(!file)return;
      try{
        if(file.size>4000000)throw Error("文件超过 4 MB");
        const json=JSON.parse(await file.text());
        if(!input.isConnected||input.files[0]!==file)return;
        inputs=Array.isArray(json)?json:[json];
        if(!inputs.length)throw Error("没有消息");
        $("#msgPreview").textContent=inputs.map(d=>{const p=Feeds.parse(d);return p.label+" · "+Feeds.describe(p.status)+" · "+p.info;}).join(" / ");
        submit.disabled=false;
      }catch{problem(Error("请使用本工具生成的完整校园消息 JSON 文件。"));}
    });
    submit.addEventListener("click",async()=>{
      submit.disabled=true;
      try{await change({type:"sources",inputs});panel.close();toast("校园消息已更新");}
      catch(e){problem(e);submit.disabled=false;}
    });
  }
  async function pull(){
    if(!Local.extension)return;
    const b=panel.querySelector('[data-act="pull"]');
    if(!b||b.disabled)return;
    b.disabled=true;b.textContent="正在读取 Canvas…";
    try{
      const granted=await chrome.permissions.request({origins:["https://oc.sjtu.edu.cn/*"]});
      if(!granted)throw Error("未授权读取交大 Canvas，原有记录未改变。");
      await change({type:"canvas-pull"});
      if(b.isConnected&&panel.open)showSources();
    }finally{b.disabled=false;b.textContent="从已登录的交大 Canvas 更新";}
  }
  function importCourse(){
    pendingImport=null;
    modal("导入课表",`<div class="form-grid">
      <p>导入本地课表后，课程会按日期自动出现在时间轴。可随时关闭「课表」显示。</p>
      <label class="field">选择日历或课表文件<input type="file" id="courseFile" accept=".ics,.json,text/calendar,application/json"></label>
      <p class="note">支持单次、按周重复的 .ics 文件和含具体上课时刻的交大课程 JSON。文件不上传，限 2 MB。</p>
      <div id="inspection" aria-live="polite"></div>
      <p class="note">${state.imported.length?"目前已导入 "+state.imported.length+" 节课。":"尚未导入课程。"}确认导入会替换上次导入的课表，保留手动添加的内容。</p>
      <div class="form-actions">${state.imported.length?btn("clearAsk","清除导入","danger"):""}
        ${btn("manual","手动加课")}<button class="primary" id="importSave" data-act="importSave" disabled>确认导入</button></div></div>`);
    $("#courseFile").addEventListener("change",async e=>{
      const input=e.target, file=input.files[0];
      pendingImport=null;$("#inspection").replaceChildren();$("#importSave").disabled=true;$("#message").textContent="";
      if(!file)return;
      try{
        if(file.size>2097152)throw Error("文件过大，请选择 2 MB 以内的课表");
        const contents=await file.text();
        if(!input.isConnected||input.files[0]!==file)return;
        const info=Timetable.parse(contents), rows=info.rows;
        pendingImport=rows;
        $("#inspection").innerHTML=`<b>共 ${rows.length} 节课</b><p class="note">${rows[0].date} 至 ${rows.at(-1).date}
          ${info.duplicates?" · 已合并 "+info.duplicates+" 节重复课":""}${info.skipped?" · 未排课 "+info.skipped+" 门":""}</p>`+
          rows.slice(0,3).map(r=>`<div class="summary-line">${esc(r.title)}<span class="meta">${C.monthDay(r.date)} ${r.time}　${esc(r.place)}</span></div>`).join("");
        $("#importSave").disabled=false;
      }catch(error){problem(error);}
    });
  }
  function confirmRemove(it){
    modal("删除日程",`<p class="body-copy">删除 ${C.monthDay(it.date)} 的「${title(it)}」？只删除这一次。</p><div class="form-actions">${btn("dismiss","取消")}${btn("delete","确认删除","danger",it.id)}</div>`);
  }
  function navigate(value){
    if(!C.validDate(value)||value<"1901-01-01"||value>"2198-12-31")return toast("请选择 1901 至 2198 年的日期");
    day=value;paint();
  }
  async function handle({act,id}) {
    switch(act) {
      case "sources":showSources();break;
      case "pull":await pull();break;
      case "daemon-refresh":{
        const b=panel.querySelector('[data-act="daemon-refresh"]');
        if(!b||b.disabled)break;
        b.disabled=true;b.textContent="正在同步学校消息…";
        try{
          const res=await change({type:"daemon-refresh"});
          if(panel.open)showSources();
          toast(res.syncStatus==="ok"?"已同步最新校园消息":"同步结果："+Feeds.describe(res.syncStatus));
        }finally{
          if(b.isConnected){b.disabled=false;b.textContent="立即同步刷新";}
        }
        break;
      }
      case "test-notify":{
        const b=panel.querySelector('[data-act="test-notify"]');
        if(b)b.disabled=true;
        try{
          const res=await Local.send({type:"daemon-test-notify"});
          if(res.testNotification?.ok)toast("已发送虚构测试通知，请查看桌面或 Windows 通知中心");
          else throw Error(res.testNotification?.error||"测试通知未能发送");
        }finally{
          if(b?.isConnected)b.disabled=false;
        }
        break;
      }
      case "source-list":{
        const pack=state.sources[id];
        if(state.demo)await change({type:"mode",demo:false});
        const rank=it=>it.needsDate?1:it.kind==="resource"?4:it.done?3:it.date<today?2:it.kind==="notice"?1:0;
        const rows=pack.rows.slice().sort((a,b)=>rank(a)-rank(b)||(rank(a)===0?1:-1)*(a.date+a.time).localeCompare(b.date+b.time));
        modal(pack.label,`<p class="note">${esc(pack.info)} · ${pack.stale?"沿用旧数据 · ":""}${syncTime(pack.time)}</p>
          <div class="list-body">${rows.map(feedItem).join("")}</div>`);
        break;
      }
      case "forget-ask":
        modal("移除本机记录",`<p class="body-copy">移除 ${esc(state.sources[id].label)} 的清单及包含校园消息的本机简报？原始快照文件和学校数据不会删除。</p>
          <div class="form-actions">${btn("sources","取消")}${btn("forget","确认移除","danger",id)}</div>`);break;
      case "forget":await change({type:"remove-source",id});showSources();break;
      case "dismiss": panel.close();break;
      case "day": navigate(id);document.querySelector('.day[aria-pressed="true"]')?.focus({preventScroll:true});break;
      case "jump": panel.close();navigate(id);break;
      case "prev": navigate(C.shift(day,-7));break;
      case "next": navigate(C.shift(day,7));break;
      case "today": navigate(today);break;
      case "show": await change({type:"classes",on:true});break;
      case "add": edit();break;
      case "manual": edit(null,"course");break;
      case "addTask": edit(null,"task");break;
      case "edit": edit(find(id));break;
      case "mode":
        day=today;await change({type:"mode",demo:!state.demo});break;
      case "remove":confirmRemove(find(id));break;
      case "delete":await change({type:"remove",id});panel.close();toast("已删除这次日程");break;
      case "open": {
        const it=find(id);
        if(!it)return toast("事项已更新");
        if((it.headline||it.kind==="notice")&&!it.read)await change({type:"read",id});
        showDetails(find(id));break;
      }
      case "toggle": {
        const openList=panel.open&&panel.querySelector(".list-body");
        await change({type:"toggle",id});
        if(openList){
          if(panel.open&&openList.isConnected)showInbox();
        }
        else {
          if(panel.open)panel.close();
          toast(find(id)?.done?"已完成，后续提醒已取消":"已改为未完成","toggle","撤销",id);
        }
        break;
      }
      case "inbox":inboxFilter="all";showInbox();break;
      case "filter":inboxFilter=id;showInbox();break;
      case "brief":selectedReport=0;showBrief();break;
      case "report":selectedReport=Number(id);showBrief();break;
      case "settings":settings();break;
      case "import":importCourse();break;
      case "clearAsk":
        modal("清除导入",`<p class="body-copy">清除 ${state.imported.length} 节已导入的课？手动添加的日程和源文件会保留。</p>
          <div class="form-actions">${btn("dismiss","取消")}${btn("clear","确认清除","danger")}</div>`); break;
      case "clear": await change({type:"clear-import"});panel.close();toast("已清除导入的课表");break;
      case "importSave":{
        const rows=pendingImport;
        if(!rows)return;
        await change({type:"import",rows});
        day=(rows.find(r=>r.date>=today)||rows[0]).date;
        paint();panel.close();toast("已导入 "+rows.length+" 节课");break;
      }
    }
  }
  document.addEventListener("click",e=>{
    const b=e.target.closest("button[data-act]");
    if(b&&state)handle(b.dataset).catch(problem);
  });
  panel.addEventListener("close",()=>{
    if(dialogReturn?.isConnected) dialogReturn.focus({preventScroll:true});
    dialogReturn=null;
  });
  panel.addEventListener("submit",e=>{
    e.preventDefault();
    const form=e.target;
    const submit=form.querySelector("button[type=submit]");
    if(submit.disabled)return;
    submit.disabled=true;
    (form.id==="editor"?saveItem(form):savePrefs(form)).catch(problem).finally(()=>submit.disabled=false);
  });
  $("#classes").addEventListener("change",e=>change({type:"classes",on:e.target.checked}).catch(problem));
  $("#picker").addEventListener("change",e=>navigate(e.target.value));
  $("#picker").addEventListener("click",e=>{try{e.target.showPicker();}catch{/* Native date controls remain available. */}});
  async function init(){
    const seed=$("#campusSnapshot");
    if(seed&&!Local.extension){
      const inputs=JSON.parse(seed.textContent);
      const parsed=inputs.map(Feeds.parse);
      const snapshot=JSON.stringify(parsed.map(p=>[p.key,p.time,p.at,p.status]));
      const previous=await Local.load();
      if(previous?.snapshot!==snapshot){
        const fresh=inputs.filter((d,i)=>{
          const pack=parsed[i],old=previous?.sources?.[pack.key];
          return !old||(old.time<=pack.time&&(old.at??old.time)<=pack.at);
        });
        if(fresh.length)await change({type:"sources",inputs:fresh,snapshot});
      }
    }
    if(!state)await change({type:"tick"});
    Local.subscribe(data=>{state=data;paint();});
    if(Local.companion && Local.subscribeDaemon){
      Local.subscribeDaemon(()=>{if(state)paint();});
    }
    const hash=location.hash.slice(1);
    if(hash && !state.demo){
      if(hash==="brief")showBrief();
      else if(find(hash))showDetails(find(hash));
    }
    const refresh=()=>change({type:"tick"}).catch(problem);
    window.addEventListener("focus",refresh);
    document.addEventListener("visibilitychange",()=>{if(!document.hidden)refresh();});
    setInterval(refresh,30000);
  }
  init().catch(problem);
})();
