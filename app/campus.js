/* Dates and times in the UI always use China Standard Time, including during travel. */
const Campus = (() => {
  "use strict";
  const DAY = 86400000;
  const pad = n => String(n).padStart(2, "0");
  const dateOf = ms => new Date(ms).toISOString().slice(0, 10);
  function localTime(ms = Date.now()) {
    const d = new Date(ms + 8 * 3600000).toISOString();
    return { date: d.slice(0, 10), time: d.slice(11, 16) };
  }
  function stamp(date, time = "00:00") {
    return Date.parse(date + "T" + (time || "00:00") + ":00+08:00");
  }
  const shift = (date, offset) => dateOf(Date.parse(date) + DAY * offset);
  const weekday = date => (new Date(date).getUTCDay() + 6) % 7;
  const monday = date => shift(date, -weekday(date));
  const monthDay = date => +date.slice(5, 7) + " 月 " + +date.slice(8) + " 日";
  const dayName = date => "星期" + "一二三四五六日"[weekday(date)];
  function relative(date, today) {
    if (date === today) return "今天";
    if (date === shift(today, 1)) return "明天";
    if (date === shift(today, -1)) return "昨天";
    return monthDay(date);
  }
  function validDate(date) {
    return typeof date === "string" && /^\d{4}-\d\d-\d\d$/.test(date) &&
      date >= "1900-01-01" && date <= "2199-12-31" && Number.isFinite(Date.parse(date)) && dateOf(Date.parse(date)) === date;
  }
  const validTime = time => typeof time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
  const kindNames = {task:"作业与待办", event:"个人日程", course:"课程", notice:"通知", exam:"考试", resource:"资料与无截止项"};
  function samples(day) {
    const tomorrow = shift(day, 1);
    const rows = [
      ["calc","course","高等数学",day,"08:00","东中院 2-401","课程表","09:40","本节课讨论定积分的应用。"],
      ["room","event","高数答疑",day,"15:30","东上院 201","课程公告","","答疑地点由东中院 102 改到东上院 201，时间不变。请带上本周习题单。"],
      ["meet","event","机械设计小组讨论",day,"18:30","图书馆二楼","个人日程","","讨论传动机构草图，确定模型制作分工。"],
      ["hw","task","高等数学 · 第十二次作业",day,"21:00","AI 教学平台","Learning Tasks","","完成第 3、5、7、12 题。第 7 题要写清推导过程，将解答以图片或 PDF 提交。"],
      ["elect","notice","春季选课安排有调整",day,"11:20","","教务处","","下一轮选课时间已调整。请先核对个人选课结果，再决定是否补选。"],
      ["physics","task","大学物理实验预习",tomorrow,"16:00","Canvas","大学物理","","阅读实验讲义，在实验前提交预习报告。"],
      ["draw","course","工程制图",tomorrow,"10:00","东上院 302","课程表","11:40","带上三角板和绘图纸。"],
      ["library","event","归还参考书",shift(day,2),"14:00","图书馆一楼","个人日程","","归还机械设计参考书。"],
      ["last","course","线性代数",shift(day,-1),"10:00","东下院 104","课程表","11:40","矩阵的相似对角化。"]
    ];
    return rows.map(([id,kind,title,date,time,place,source,endTime,text]) => ({
      id:"example-"+id,kind,title,date,time,place,source,endTime,text,sample:true,
      created:stamp(day,"10:00"),done:false,
      ...(id==="room" ? {headline:"高数答疑地点变更",raw:"同学们好，今天的答疑移至东上院 201，仍于 15:30 开始。原教室东中院 102 临时调整用途，请相互转告。"} : {}),
      ...(id==="elect" ? {raw:"请各位同学留意春季学期选课安排的调整，具体办理窗口以教学信息服务网公告为准。请先核实个人课表，再根据需要提交补选申请。"} : {}),
      ...(id==="hw" ? {raw:"同学们好，请完成第十二次习题单第 3、5、7、12 题。请注意第 7 题需要写出完整的推导步骤。本次作业请在今天 21:00 前将手写解答上传至 Learning Tasks，接受图片或 PDF。"} : {})
    }));
  }
  function initial(now = Date.now()) {
    const day = localTime(now).date;
    return {version:1, demo:true, demoDate:day, examples:samples(day),
      items:[], imported:[], importDate:"", showClasses:true, digestTime:"20:00",
      notifications:false, reports:[], sent:{}, deliveries:{}, reminder:"standard", updated:0};
  }
  function personal(s) { return s.items.concat(s.imported,Object.values(s.sources||{}).flatMap(pack=>pack.rows)); }
  function active(s) { return s.demo ? s.examples : personal(s); }
  function findPersonal(s, id) {
    if (!id || id === "digest") return null;
    return personal(s).find(x => x.id === id || (Array.isArray(x.aliases) && x.aliases.includes(id))) || null;
  }
  function deliveryKeyFor(s, alert) {
    if (alert.dedupeKey) return String(alert.dedupeKey);
    if (alert.target === "digest" || String(alert.id || "").startsWith("digest-")) return String(alert.id);
    if (String(alert.id || "").startsWith("reauth-")) return String(alert.id);
    const it = findPersonal(s, alert.target);
    if (String(alert.id || "").startsWith("moved-")) {
      const sig = it ? [it.date || "", it.time || "", it.place || ""].join("|") : String(alert.text || "");
      return "moved:" + alert.target + "@" + sig;
    }
    if (it) {
      const sentKey = it.id + "@" + it.date + it.time;
      const stage = s.sent?.[sentKey]?.urgent ? "urgent" : "early";
      return "due:" + it.id + "@" + it.date + "|" + (it.time || "") + ":" + stage;
    }
    return String(alert.id || alert.target || "alert");
  }
  function pruneDeliveries(deliveries, ms) {
    const entries = Object.entries(deliveries);
    if (entries.length <= 240) return;
    const cutoff = ms - 14 * DAY;
    entries
      .sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0))
      .forEach(([k, v], idx) => {
        const terminal = ["accepted", "read", "cancelled", "superseded", "expired", "generated", "abandoned"].includes(v.status);
        if (terminal && ((v.updatedAt || 0) < cutoff || entries.length - idx > 200)) {
          delete deliveries[k];
        }
      });
  }
  function reconcileDeliveries(s, ms = Date.now()) {
    if (!s.deliveries || typeof s.deliveries !== "object") s.deliveries = {};
    const today = localTime(ms).date;
    for (const entry of Object.values(s.deliveries)) {
      if (!entry || typeof entry !== "object") continue;
      // Interrupt recovery: a "sending" record left behind by an unexpected crash is retried safely if still valid.
      if (entry.status === "sending") {
        entry.status = "failed";
        entry.lastError = entry.lastError || "interrupted_during_send";
        entry.updatedAt = ms;
      }
      const waiting = entry.status === "pending" || entry.status === "failed";
      if (entry.target === "digest") {
        if (waiting && entry.validDate && entry.validDate < today) {
          entry.status = "expired";
          entry.updatedAt = ms;
        }
        continue;
      }
      if (String(entry.id || "").startsWith("reauth-")) {
        if (waiting && entry.attempts >= 5) {
          entry.status = "abandoned";
          entry.updatedAt = ms;
        }
        continue;
      }
      const it = findPersonal(s, entry.target);
      if (it && (it.done || it.read) && !entry.readAt) {
        entry.readAt = ms;
      }
      if (!waiting) {
        if (entry.status === "accepted" && it && (it.done || it.read)) {
          entry.userRead = true;
        }
        continue;
      }
      if (!it || it.sample) {
        entry.status = "expired";
        entry.updatedAt = ms;
        continue;
      }
      if (it.id !== entry.target) entry.target = it.id;
      if (it.cancelled) {
        entry.status = "cancelled";
        entry.updatedAt = ms;
        continue;
      }
      if (it.done || it.read) {
        entry.status = "read";
        entry.readAt = entry.readAt || ms;
        entry.updatedAt = ms;
        continue;
      }
      if (it.identityUncertain || s.reminder === "none") {
        entry.status = "superseded";
        entry.updatedAt = ms;
        continue;
      }
      if (entry.itemDate !== null && entry.itemDate !== undefined) {
        if (it.date !== entry.itemDate || (entry.itemTime || "") !== (it.time || "")) {
          entry.status = "superseded";
          entry.updatedAt = ms;
          continue;
        }
      }
      const due = it.dueMs ?? (it.date && it.time ? stamp(it.date, it.time) : null);
      if (due !== null && ms > due) {
        entry.status = "expired";
        entry.updatedAt = ms;
        continue;
      }
      if (!it.time && it.date && today > it.date) {
        entry.status = "expired";
        entry.updatedAt = ms;
        continue;
      }
      if ((entry.attempts || 0) >= 8) {
        entry.status = "abandoned";
        entry.updatedAt = ms;
      }
    }
    pruneDeliveries(s.deliveries, ms);
    s.deliveryError = Object.values(s.deliveries).some(e => e && e.status === "failed");
    return s.deliveries;
  }
  function queueAlerts(s, alerts, ms = Date.now(), options = {}) {
    if (!s.deliveries || typeof s.deliveries !== "object") s.deliveries = {};
    const enabled = options.enabled !== undefined ? !!options.enabled : !!s.notifications;
    if (s.demo && !personal(s).length) return [];
    const queued = [];
    for (const alert of alerts || []) {
      if (!alert || String(alert.target || "").startsWith("example-")) continue;
      const it = findPersonal(s, alert.target);
      if (it?.sample) continue;
      const key = deliveryKeyFor(s, alert);
      const existing = s.deliveries[key];
      if (existing && (existing.status === "accepted" || existing.status === "read")) continue;
      const due = it ? (it.dueMs ?? (it.date && it.time ? stamp(it.date, it.time) : null)) : null;
      const record = existing || {
        key,
        id: alert.id,
        target: it ? it.id : alert.target,
        title: alert.title,
        text: alert.text,
        status: enabled ? "pending" : "generated",
        createdAt: ms,
        updatedAt: ms,
        attempts: 0,
        acceptedAt: null,
        readAt: null,
        lastAttemptAt: null,
        lastError: null,
        channel: null,
        itemDate: it ? it.date : null,
        itemTime: it ? (it.time || "") : null,
        dueMs: due,
        validDate: alert.target === "digest" ? String(alert.id || "").slice(7) || localTime(ms).date : null
      };
      record.title = alert.title;
      record.text = alert.text;
      if (record.status === "generated" && enabled) {
        record.status = "pending";
        record.updatedAt = ms;
      }
      s.deliveries[key] = record;
      if (record.status === "pending") queued.push(record);
    }
    reconcileDeliveries(s, ms);
    return queued;
  }
  function pendingDeliveries(s, ms = Date.now(), options = {}) {
    const enabled = options.enabled !== undefined ? !!options.enabled : !!s.notifications;
    reconcileDeliveries(s, ms);
    if (!enabled || (s.demo && !personal(s).length)) return [];
    return Object.values(s.deliveries)
      .filter(e => e && (e.status === "pending" || e.status === "failed"))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }
  function markDeliverySending(s, key, ms = Date.now(), channel = null) {
    const entry = s.deliveries?.[key];
    if (!entry) return null;
    entry.status = "sending";
    entry.lastAttemptAt = ms;
    entry.updatedAt = ms;
    if (channel) entry.channel = channel;
    return entry;
  }
  function recordDelivery(s, key, outcome = {}, ms = Date.now()) {
    if (!s.deliveries || typeof s.deliveries !== "object") s.deliveries = {};
    const entry = s.deliveries[key];
    if (!entry) return null;
    entry.attempts = (entry.attempts || 0) + 1;
    entry.lastAttemptAt = ms;
    entry.updatedAt = ms;
    if (outcome.channel) entry.channel = outcome.channel;
    if (outcome.ok) {
      entry.status = "accepted";
      entry.acceptedAt = ms;
      entry.lastError = null;
    } else {
      entry.status = "failed";
      entry.lastError = String(outcome.error || "notification_send_failed").slice(0, 200);
    }
    s.deliveryError = Object.values(s.deliveries).some(e => e && e.status === "failed");
    return entry;
  }
  function occurs(it, day) {
    return !it.cancelled && it.date <= day && day <= (it.endDate || it.date) && !["notice","resource"].includes(it.kind);
  }
  function schedule(list, day, classes=true) {
    const start = item => item.date === day ? item.time : "";
    return list.filter(it=>occurs(it, day) && (classes || it.kind !== "course"))
      .sort((a,b)=>start(a).localeCompare(start(b)) || a.title.localeCompare(b.title,"zh-CN"));
  }
  function inbox(list) {
    const tasks = list.filter(it=>it.kind==="task"&&!it.cancelled)
      .sort((a,b)=>Number(a.done)-Number(b.done)||stamp(a.date,a.time)-stamp(b.date,b.time));
    const notices=list.filter(it=>it.kind==="notice" || it.headline)
      .sort((a,b)=>Number(!!a.read)-Number(!!b.read)||b.created-a.created);
    return [tasks,notices];
  }
  function summarize(list, ms, since=ms-DAY) {
    const {date,time}=localTime(ms), tomorrow=shift(date,1);
    const pending=inbox(list)[0].filter(it=>!it.done && it.date<=tomorrow && (!it.synced || it.date>=date));
    const next=schedule(list,tomorrow).filter(it=>it.kind!=="task");
    const updates=list.filter(it=>!it.cancelled&&!it.stale&&it.created>since && it.created<=ms && (
      it.kind==="notice" || it.headline || it.needsDate || (it.kind==="task"&&!it.done&&it.date>tomorrow)
    )).sort((a,b)=>b.created-a.created);
    const format=it=>({
      id:it.id,title:it.headline && updates.includes(it) ? it.headline : it.title,
      text:[it.needsDate?"未标截止，需核实":it.kind==="notice" ? it.source : [relative(it.date,date),it.time].filter(Boolean).join(" ") + (it.kind==="task"?(it.time?" 截止":" 当天截止，时刻待核实"):""), it.place,it.extra?"按需核对":""].filter(Boolean).join(" · ")
    });
    return {date,time,created:ms,pending:pending.map(format),next:next.map(format),updates:updates.map(format)};
  }
  function digestLine(r) {
    const parts = [];
    if (r.pending.length) parts.push("待处理 "+r.pending.length+" 项");
    if (r.next.length) parts.push("明日安排 "+r.next.length+" 项");
    if (r.updates.length) parts.push("新增事项 "+r.updates.length+" 条");
    return parts.join("，") || "当前记录中没有紧急待办或明日安排";
  }
  // Only personal entries can produce real alerts. A preview never consumes today's delivery.
  function processDue(s, ms = Date.now()) {
    const {date,time}=localTime(ms);
    const list=personal(s);
    const alerts=[];
    if (s.demo && !list.length) return alerts;
    const last=s.reports[0];
    const overdueBrief=time>=s.digestTime && (!last || last.date<date);
    if (overdueBrief) {
      const r=summarize(list,ms,last?.created);
      s.reports=[r,...s.reports].slice(0,7);
      alerts.push({id:"digest-"+date,title:"每日简报 · "+monthDay(date),text:digestLine(r),target:"digest"});
    }
    if (s.reminder==="none") return alerts;
    for(const it of list) {
      if(it.done || it.cancelled || it.identityUncertain || !["task","exam"].includes(it.kind)) continue;
      const due=it.dueMs??stamp(it.date,it.time), delta=due-ms;
      const urgent=!it.time ? it.date===date : delta>0 && delta<=3*3600000;
      const early=it.time && delta>0 && delta<=DAY && s.reminder==="standard";
      const today=!it.time && it.date===shift(date,1) && s.reminder==="standard";
      if(!urgent && !early && !today) continue;
      const key=it.id+"@"+it.date+it.time;
      const prior=s.sent[key];
      if(prior && (prior.urgent || !urgent || ms-prior.when<3600000)) continue;
      s.sent[key]={urgent,when:ms};
      alerts.push({id:"alert-"+it.id,title:it.title,
        text:[relative(it.date,date),it.time||"时间待核实",it.kind==="task"?"截止":"考试",it.place,it.extra?"· 按需核对":"",it.stale?"· 需重新核实":""].filter(Boolean).join(" "),target:it.id});
    }
    return alerts;
  }
  function apply(s, action, ms=Date.now()) {
    const a=action;
    let changes=[];
    switch(a.type) {
      case "sources": {
        const api=typeof module==="undefined"?Feeds:require("./feeds.js");
        if(!Array.isArray(a.inputs)||!a.inputs.length)throw Error("没有可读取的数据");
        changes=api.combine(s,a.inputs,ms);
        if(a.snapshot)s.snapshot=a.snapshot;
        break;
      }
      case "remove-source":
        if(s.sources)delete s.sources[a.id];
        if(s.changes)s.changes=s.changes.filter(c=>c.key!==a.id);
        s.reports=s.reports.filter(r=>![...r.pending,...r.next,...r.updates].some(row=>/^(cv|ai)-/.test(row.id)));
        break;
      case "classes": s.showClasses=!!a.on; break;
      case "mode": s.demo=!!a.demo;break;
      case "prefs":
        if(!validTime(a.time) || !["none","standard","final"].includes(a.reminder)) throw Error("请检查简报时间和提醒频率");
        s.digestTime=a.time;s.notifications=!!a.notifications;s.reminder=a.reminder;
        if(!s.notifications && s.deliveries){
          for(const e of Object.values(s.deliveries)){
            if(e && (e.status==="pending"||e.status==="failed")) { e.status="superseded"; e.updatedAt=ms; }
          }
          s.deliveryError=false;
        }
        break;
      case "toggle":
      case "read": {
        const it=active(s).find(row=>row.id===a.id);
        if (!it) throw Error("内容已更新，请刷新后重试");
        if(a.type==="toggle" && it.kind==="task" && !it.remoteDone && !it.cancelled && !it.identityUncertain) {
          it.done=!it.done;
          if(it.synced)it.localDone=it.done;
        }
        if(a.type==="read") it.read=true;
        break;
      }
      case "save": {
        const item=a.item, old=s.items.find(x=>x.id===item.id);
        if (!item.title.trim() || !validDate(item.date) || !Object.hasOwn(kindNames,item.kind) ||
          (item.time && !validTime(item.time)) || (item.endDate && (!validDate(item.endDate)||item.endDate<item.date)) ||
          (item.endTime && (!item.time || !validTime(item.endTime) || ((!item.endDate || item.date===item.endDate) && item.endTime<=item.time))))
          throw Error("请检查事项名称和起止时间");
        if (a.edit && !old) throw Error("这条日程已被删除");
        if (item.title.length>100 || item.place.length>100 || item.text.length>4000) throw Error("请缩短名称、地点或备注");
        const count=a.weeks || 1;
        if (!Number.isInteger(count)||count<1||count>32||(count>1 && (old||item.kind!=="course"))) throw Error("请核对重复周数");
        const rows=[];
        for(let i=0;i<count;i++) {
          const row={...item,id:i?item.id+"-"+i:item.id,created:old?.created??ms,
            date:shift(item.date,i*7),endDate:item.endDate?shift(item.endDate,i*7):"",
            source:item.kind==="course"?"个人课表":"我的日程",done:!!old?.done&&item.kind==="task"};
          if(!validDate(row.date)) throw Error("日期超出可用范围");
          rows.push(row);
        }
        s.demo=false;
        if(item.kind==="course") s.showClasses=true;
        s.items=s.items.filter(x=>x.id!==item.id).concat(rows);
        break;
      }
      case "remove": s.items=s.items.filter(x=>x.id!==a.id);break;
      case "import":
        if(!a.rows?.length || a.rows.length>3000 || a.rows.some(r=>!validDate(r.date)||r.kind!=="course")) throw Error("课表为空或格式不受支持");
        s.demo=false;s.imported=a.rows;s.importDate=localTime(ms).date;s.showClasses=true;break;
      case "clear-import":s.imported=[];s.importDate="";break;
      case "tick":break;
      default:throw Error("操作未识别");
    }
    if(s.demo && s.demoDate!==localTime(ms).date){
      s.demoDate=localTime(ms).date;
      s.examples=samples(s.demoDate);
    }
    if(a.type!=="tick") s.updated=ms;
    const due=processDue(s,ms);
    if(s.deliveries && Object.keys(s.deliveries).length) reconcileDeliveries(s,ms);
    return changes.concat(due.filter(alert=>!changes.some(v=>v.target===alert.target)));
  }
  return {pad,localTime,shift,stamp,weekday,monday,monthDay,dayName,relative,validDate,validTime,kindNames,
    initial,personal,active,occurs,schedule,inbox,summarize,digestLine,processDue,
    reconcileDeliveries,queueAlerts,pendingDeliveries,markDeliverySending,recordDelivery,apply};
})();
if (typeof module !== "undefined") module.exports=Campus;
