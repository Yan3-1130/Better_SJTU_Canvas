"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { readCanvasHttp, canvasIdentity } = require("../collector/canvas-http.cjs");
const ai = require("../collector/aihaoke-http.cjs");

const notes = [61, 62].map(group_id => ({
  group_id, context_type: "Group", context_name: "Group" + group_id,
  plannable_type: "planner_note", plannable: { id: null, title: "check" },
  plannable_date: "2026-11-10T09:00:00Z", html_url: "/groups/" + group_id + "/todo/1"
}));
async function readNotes(items) {
  const fetch = async url => {
    const p = new URL(url).pathname;
    return Response.json(p.endsWith("/users/self") ? {id:99} :
      p.endsWith("/courses") ? [{id:81,name:"Test"}] :
      p.endsWith("/planner/items") ? items : []);
  };
  return (await readCanvasHttp({token:"fixture",fetch})).planned;
}
test("A1 同组不同路径、跨组无编号笔记分别保留，重复窗口合并", async () => {
  for (const withIds of [false,true]) {
    const items = [...notes, {...notes[0],html_url:"/groups/61/todo/2"}].map((n,i) =>
      withIds ? {...n, plannable:{...n.plannable,id:50+i}} : n);
    const rows = await readNotes(items);
    assert.deepEqual(rows.map(r => r.groupId).sort(), [61,61,62]);
    assert.equal(new Set(rows.map(canvasIdentity)).size, 3);
    assert.ok(rows.every(r => r.sources.length === 3));
  }
});
test("A1 无编号也无路径时不凭标题和日期认定相同事项", async () => {
  const note = {...notes[0],html_url:null};
  const rows = await readNotes([note,note]);
  assert.ok(rows.length >= 2);
  assert.ok(rows.every(r => r.identityUncertain));
  assert.equal(new Set(rows.map(canvasIdentity)).size, rows.length);
});

const a = {classId:71,instanceId:33,name:"Test",semester:"2026-2027-1"};
const b = {...a,classId:72,semester:"2026-2027-2"};
function match(course,entry,classes,cached) {
  const discovered = [{canvasCourseId:81,hasAihaoke:true,status:"enabled",entries:[entry]}];
  const source = cached ? {mappingCache:ai.buildMappingSnapshot(discovered,classes)} : {discovered};
  return ai.matchCanvasCoursesToAihaokeClasses({canvasCourses:[{id:81,...course}],classes,...source}).canvasCoverage[0];
}
for (const cached of [false,true]) {
  test("B1 入口学期不得丢失或被 Canvas 学期覆盖，缓存=" + cached, () => {
    for (const course of [{},{semester:a.semester}]) {
      const row = match(course,{classParam:"71",semester:b.semester},[a],cached);
      assert.equal(row.aiClassId, null);
      assert.equal(row.mappingStatus,"needs_verification");
    }
    assert.equal(match({semester:a.semester},{classParam:"71"},[a],cached).aiClassId,71);
  });
  test("B1 按学期收窄后仍核实显式班号，缓存=" + cached, () => {
    const row = match({semester:a.semester},{classParam:"999",instanceParam:"33"},[a,b],cached);
    assert.equal(row.aiClassId,null);
    assert.match(row.mappingStatus,/^(needs_verification|ambiguous_mapping)$/);
    assert.equal(match({},{instanceParam:"33",semester:a.semester},[a,b],cached).aiClassId,71);
  });
}

const mock = data => ({fetch: async () => Response.json({code:200,data})});
const readers = {
  classes: async opts => (await ai.listMyAihaokeClasses("fixture",opts)).length === 0,
  tasks: async opts => (await ai.readAihaokeClassTasks("fixture",a,opts)).empty,
  notices: async opts => (await ai.readAihaokeBulletins("fixture",a,opts)).empty
};
for (const [key,read] of Object.entries(readers)) {
  test("B2 " + key + " 在确认空列表前校验首页与页数", async () => {
    for (const [pageNo,pageCount] of [[2,3],[2,0],[1,3],[1,-1],[1,"x"]]) {
      await assert.rejects(read(mock({pageNo,pageCount,totalRowCount:0,rowList:[]})),{code:"layout_changed"});
    }
    for (const pageCount of [0,1]) {
      assert.equal(await read(mock({pageNo:1,pageCount,totalRowCount:0,rowList:[]})),true);
    }
  });
}
test("B2 无总数的班级列表不忽略无编号记录和矛盾分页", async () => {
  for (const data of [{teachClassResponseList:[{instanceName:"X"}]}, {rowList:[],pageNo:2},
    {rowList:[{classId:71}],pageCount:0}, {totalRowCount:"1",rowList:[]}]) {
    await assert.rejects(readers.classes(mock(data)),{code:"layout_changed"});
  }
  assert.equal(await readers.classes(mock({teachClassResponseList:[]})),true);
});

test("A1 同课无编号的不同上下文在采集和展示层都独立",async()=>{
  const items=[61,62].map(context_id=>({
    ...notes[0],course_id:81,group_id:null,context_id,html_url:"/planner/shared"
  }));
  const planned=await readNotes(items);
  assert.equal(planned.length,2);
  const {rows}=require("../app/feeds.js").parse({provider:"canvas",time:Date.now(),
    courses:[{id:81,name:"Test"}],errors:[],planned,assignments:[],notices:[],events:[]});
  assert.equal(new Set(rows.map(r=>r.id)).size,2);
});
test("B2 任务与公告若明确携带其他班号，不能套用本班身份",async()=>{
  for(const read of [readers.tasks,readers.notices]){
    const row={classId:72,taskId:1,taskName:"测验",bulletinId:1,title:"通知"};
    await assert.rejects(read(mock({pageNo:1,pageCount:1,totalRowCount:1,rowList:[row]})),{code:"layout_changed"});
    assert.equal(await read(mock({pageNo:1,pageCount:1,totalRowCount:1,rowList:[{...row,classId:71}]})),false);
  }
});
