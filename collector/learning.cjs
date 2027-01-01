/* Only read an already-open student Learning Tasks list. Pagination is the only interaction. */
async function readLearning(page) {
  const here=new URL(page.url());
  const match=here.pathname.match(/^\/student\/course\/(\d+)\/task\/?$/);
  if(here.origin!=="https://sjtu.aihaoke.net" || !match)throw Error("请先打开学生端 Learning Tasks 列表");
  const course=Number(match[1]);
  const heading=page.locator(".el-breadcrumb__inner.is-link").filter({hasText:/高等数学/}).first();
  await heading.waitFor({state:"visible",timeout:23000});
  const name=await heading.innerText();
  if(!name.trim())throw Error("无法识别当前课程");
  // Wait for the initial list before listening to the reload. Otherwise the
  // first navigation's response might be aborted while we are reading it.
  await page.locator("tbody tr .task-name-content").first().waitFor({timeout:30000});
  async function load(action) {
    const [response]=await Promise.all([
      page.waitForResponse(res=>{
        const url=new URL(res.url());
        return url.origin===here.origin && url.pathname==="/api/learn/task/listTask" && res.status()===200;
      },{timeout:45000}),action()
    ]);
    const {data}=await response.json();
    if(!Array.isArray(data?.rowList)||!Number.isInteger(data.totalRowCount))throw Error("任务列表格式变化或认证已失效");
    return data;
  }
  let data=await load(()=>page.reload({waitUntil:"domcontentloaded",timeout:35000}));
  const total=data.totalRowCount, pages=data.pageCount;
  if(total>3000||!Number.isInteger(pages)||pages>60||(total && (!pages||data.pageNo!==1)))throw Error("不是完整的第一页，请恢复全部任务列表后重试");
  const tasks=[];
  const buttons=page.locator(".el-pagination");
  for(let i=1;i<=pages;i++) {
    if(i>1)data=await load(()=>buttons.locator(".btn-next").click({timeout:9000}));
    if(data.pageNo!==i||data.totalRowCount!==total)throw Error("翻页期间列表改变，已停止本次同步");
    await page.waitForFunction(expected=>[...document.querySelectorAll("tbody tr .task-name-content")]
      .map(el=>el.innerText.trim()).join("\n")===expected,
      data.rowList.map(r=>r.taskName.trim()).join("\n"),{timeout:9000});
    for(const row of data.rowList) {
      const {taskId,taskName,beginTime,endTime,lateTime,requireFlag,doneFlag,taskType}=row;
      tasks.push({taskId,taskName,beginTime,endTime,lateTime,requireFlag,doneFlag,taskType});
    }
  }
  if(tasks.length!==total||new Set(tasks.map(row=>row.taskId)).size!==total)
    throw Error("清单缺页或重复，已保留上次成功结果");
  if(pages>1)await buttons.locator(".el-pager li").first().click({timeout:5000});
  return {provider:"learning",time:Date.now(),course,name:name.trim(),total,tasks};
}
if(typeof module!=="undefined")module.exports=readLearning;
