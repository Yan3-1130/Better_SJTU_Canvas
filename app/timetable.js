/* Read a local timetable only. Never execute or fetch links embedded in calendars. */
const Timetable = (() => {
  "use strict";
  const C = typeof module==="undefined" ? Campus : require("./campus.js");
  const limit=3000;
  const fail=message=>{ throw new Error(message); };
  function row(title,place,start,end) {
    if (!title || typeof title!=="string" || !title.trim() || !C.validDate(start?.date)) fail("有课程缺少名称或有效上课日期");
    if (end && (end.date<start.date || (end.date===start.date && end.time<start.time))) fail("有课程的结束时间早于开始时间");
    return {kind:"course",title:title.trim().slice(0,140),place:String(place||"").slice(0,130),
      date:start.date,time:start.time,endDate:end && end.date!==start.date?end.date:"",
      endTime:end?.time||"",source:"导入课表",imported:true,text:""};
  }
  function sjtu(data) {
    const lessons=Array.isArray(data)?data:data?.entities;
    if(!Array.isArray(lessons)) fail("请选择包含 entities 和 classes 的交大课程数据");
    function unix(value) {
      const t=Number(value);
      if(!Number.isFinite(t)||t<1e8||t>7e12) fail("有课程缺少具体上课时刻，请使用含有完整日期的课表");
      return C.localTime(t<1e11?t*1000:t);
    }
    const results=[];
    let unplaced=0;
    for (const lesson of lessons) {
      if(!lesson?.course?.name) fail("无法辨认课程名称");
      if(!lesson.classes?.length){unplaced++;continue;}
      for(const part of lesson.classes) {
        const t=part.schedule;
        results.push(row(lesson.course.name,part.classroom?.name,unix(t?.start),t?.finish?unix(t.finish):null));
        if(results.length>limit)fail("单次最多导入 3000 节课");
      }
    }
    return {results,unplaced};
  }
  function parseDate(raw,prop="") {
    const z=prop.match(/TZID="?([^";]+)/i)?.[1];
    const match=/^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)?(Z)?)?$/.exec(raw);
    if(!match)fail("有日期格式暂不支持");
    const [,y,m,d,h,min,sec,utc]=match;
    const date=y+"-"+m+"-"+d;
    if (!C.validDate(date)) fail("课表含有无效日期");
    if(!h) return {date,time:""};
    const time=h+":"+min;
    if(!C.validTime(time)||Number(sec)>59) fail("课表含有无效时间");
    if(utc || z==="UTC" || z==="Etc/UTC")return C.localTime(Date.parse(date+"T"+time+":00Z"));
    if(z&&!["Asia/Shanghai","Asia/Chongqing","Asia/Hong_Kong","China Standard Time","GMT+08:00"].includes(z))
      fail("请选择北京时间或 UTC 时区的课表");
    return {date,time};
  }
  function unescapeText(s) {
    return s.replace(/\\([nN,;\\])/g,(_,ch)=>/[nN]/.test(ch)?" ":ch);
  }
  function calendar(text) {
    if(!/^BEGIN:VCALENDAR\s*$/im.test(text) || !/^END:VCALENDAR\s*$/im.test(text))fail("未找到有效的 iCalendar 文件");
    const blocks=text.replace(/\r\n?/g,"\n").replace(/\n[ \t]/g,"").split(/^BEGIN:VEVENT[ \t]*$/im).slice(1);
    if(blocks.length>limit)fail("单次最多导入 3000 节课");
    const results=[];
    for(const block of blocks) {
      const parts=block.split(/^END:VEVENT[ \t]*$/im);
      if(parts.length!==2)fail("课表内容不完整");
      const fields={};
      let nested=0;
      for(const line of parts[0].split("\n")) {
        if(/^BEGIN:/i.test(line)){nested++;continue;}
        if(/^END:/i.test(line)){nested--;continue;}
        if(nested)continue;
        const split=line.indexOf(":");
        if(split<=0)continue;
        const prop=line.slice(0,split),value=line.slice(split+1);
        const key=prop.split(";")[0].toUpperCase();
        if(!["SUMMARY","LOCATION","DTSTART","DTEND","STATUS","EXDATE","RDATE","RRULE","RECURRENCE-ID","EXRULE","DURATION"].includes(key)) continue;
        (fields[key]??=[]).push({prop,value});
      }
      const first=key=>fields[key]?.[0]?.value||"";
      if(fields["RECURRENCE-ID"]||fields.EXRULE||fields.RRULE?.length>1)
        fail("这份课表包含单独改期或复杂重复规则，请先导出为独立课次");
      if(first("STATUS")==="CANCELLED")continue;
      const read=key=>parseDate(first(key),fields[key]?.[0].prop);
      const start=read("DTSTART");
      let end=fields.DTEND?read("DTEND"):null;
      if(!end && fields.DURATION) {
        const dur=/^PT(?:(\d+)H)?(?:(\d+)M)?$/.exec(first("DURATION"));
        if(!dur||!start.time)fail("暂不支持这份课表的课时长度");
        end=C.localTime(C.stamp(start.date,start.time)+((+dur[1]||0)*60+(+dur[2]||0))*60000);
      }
      if(end && !start.time&&!end.time) end.date=C.shift(end.date,-1);
      const base=row(unescapeText(first("SUMMARY")),unescapeText(first("LOCATION")),start,end);
      const entries=new Set([start.date]);
      function extraDates(key) {
        return (fields[key]||[]).flatMap(({prop,value})=>value.split(",").map(v=>{
          const when=parseDate(v,prop);
          if(when.time && when.time!==start.time)fail("同一课程的重复时刻不一致，请先展开课次");
          return when.date;
        }));
      }
      if(fields.RRULE) {
        const rule=Object.fromEntries(first("RRULE").toUpperCase().split(";").map(bit=>bit.split("=")));
        if(rule.FREQ!=="WEEKLY"||Object.keys(rule).some(k=>!["FREQ","UNTIL","WKST","COUNT","INTERVAL","BYDAY"].includes(k)))
          fail("当前仅支持单次或有结束日期、次数的每周课表");
        const interval=Number(rule.INTERVAL||1);
        const count=Number(rule.COUNT||limit);
        const until=rule.UNTIL && parseDate(rule.UNTIL);
        if(!Number.isInteger(interval)||interval<1||!Number.isInteger(count)||count<1||count>limit||(!until&&!rule.COUNT))
          fail("重复课程缺少合理的结束时间或次数");
        const keys=["MO","TU","WE","TH","FR","SA","SU"];
        const weekdays=rule.BYDAY?rule.BYDAY.split(",").map(k=>keys.indexOf(k)):[C.weekday(start.date)];
        const wkst=keys.indexOf(rule.WKST||"MO");
        if(weekdays.includes(-1)||wkst<0||!weekdays.includes(C.weekday(start.date)))fail("课程日期与重复星期不一致");
        const startIndex=(C.weekday(start.date)-wkst+7)%7;
        for(let i=1;entries.size<count;i++){
          if(i>1500)fail("重复课表超出了四年范围");
          const day=C.shift(start.date,i);
          if(until && (day>until.date || (day===until.date && until.time && start.time>until.time)))break;
          if(Math.floor((i+startIndex)/7)%interval===0 && weekdays.includes(C.weekday(day))) entries.add(day);
        }
      }
      for(const d of extraDates("RDATE"))entries.add(d);
      for(const d of extraDates("EXDATE"))entries.delete(d);
      const span=base.endDate?(Date.parse(base.endDate)-Date.parse(base.date))/86400000:0;
      for(const date of entries) {
        results.push({...base,date,endDate:span?C.shift(date,span):""});
        if(results.length>limit)fail("单次最多导入 3000 节课");
      }
    }
    return {results,unplaced:0};
  }
  function parse(raw) {
    const text=raw.trim();
    if (text.length>2*1024*1024)fail("文件过大，请选择 2 MB 以内的课表");
    let parsed;
    if(text.startsWith("[")||text.startsWith("{")) {
      let data;
      try {data=JSON.parse(text);} catch {fail("课表 JSON 格式有误");}
      parsed=sjtu(data);
    } else parsed=calendar(text);
    const unique=new Map();
    for(const r of parsed.results)unique.set(JSON.stringify([r.title,r.date,r.time,r.endDate,r.endTime,r.place]),r);
    if(!unique.size)fail("没有发现有效课次，已保留原课表");
    const rows=[...unique.values()].sort((a,b)=>(a.date+a.time).localeCompare(b.date+b.time));
    rows.forEach((r,i)=>r.id="import-"+i);
    return {rows,skipped:parsed.unplaced,duplicates:parsed.results.length-rows.length};
  }
  return {parse};
})();
if(typeof module!=="undefined")module.exports=Timetable;
