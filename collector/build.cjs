"use strict";
const fs = require("node:fs");
const path = require("node:path");
const feeds = require("../app/feeds.js");
const root = path.resolve(__dirname, "..");
const folder = options => path.resolve(options?.outputDir || path.join(root,"private"));
const htmlName = "我的校园时间轴.html", jsonName = "校园消息.json";
const packFile = /^(canvas|learning|learning-(?:bulletin-)?[1-9]\d*)\.json$/;
const journal = ".campus-rollback.json";

function write(file,content) {
  const tmp=file+"."+process.pid+".tmp";
  try {
    fs.writeFileSync(tmp,content,{encoding:"utf8",mode:0o600,flag:"wx"});
    fs.renameSync(tmp,file);
  } finally {
    if(fs.existsSync(tmp))fs.unlinkSync(tmp);
  }
}

// The marker exists only during publication. An interrupted batch is rolled back
// before the next read under the sync lock, including files that had no predecessor.
function recover(dir) {
  const marker=path.join(dir,journal);
  if(!fs.existsSync(marker))return;
  const previous=JSON.parse(fs.readFileSync(marker,"utf8"));
  for(const [name,content] of previous){
    if(!packFile.test(name)&&name!==jsonName&&name!==htmlName)throw Error("快照恢复文件名错误");
    const file=path.join(dir,name);
    if(content!==null)write(file,content);
    else if(fs.existsSync(file))fs.unlinkSync(file);
  }
  fs.unlinkSync(marker);
}
function publish(dir,files) {
  fs.mkdirSync(dir,{recursive:true});
  const marker=path.join(dir,journal);
  const before=files.map(([name])=>{
    const file=path.join(dir,name);
    return [name,fs.existsSync(file)?fs.readFileSync(file,"utf8"):null];
  });
  write(marker,JSON.stringify(before));
  try {
    for(const [name,content] of files)write(path.join(dir,name),content);
    fs.unlinkSync(marker);
  } catch(err) {
    recover(dir);
    throw err;
  }
}
function checked(key,pack) {
  const actual=feeds.parse(pack).key;
  if(key!==actual&&!(key==="learning"&&pack.provider==="learning"))throw Error("文件与来源班号不一致");
  return actual;
}
function readPacks(options={}) {
  const dir=folder(options), result=new Map();
  if(!fs.existsSync(dir))return result;
  if(!options.dryRun)recover(dir);
  const names=fs.readdirSync(dir).filter(name=>packFile.test(name));
  // Read the legacy alias last. A numbered channel (including confirmed empty)
  // always supersedes an alias for the same class, never another class.
  names.sort((a,b)=>Number(a==="learning.json")-Number(b==="learning.json"));
  for(const name of names){
    const pack=JSON.parse(fs.readFileSync(path.join(dir,name),"utf8"));
    const key=checked(name.slice(0,-5),pack);
    if(!result.has(key))result.set(key,pack);
  }
  return result;
}
function savePack(key,pack,options={}) {
  checked(key,pack);
  const dir=folder(options);
  fs.mkdirSync(dir,{recursive:true});
  write(path.join(dir,key+".json"),JSON.stringify(pack));
}
function compose(previous,updates) {
  const all=new Map(previous);
  for(const {key,pack} of updates)all.set(checked(key,pack),pack);
  const sync=all.get("canvas")?.sync;
  const channels=new Map((sync?.channels||[]).map(c=>[c.key,c]));
  const rank=p=>p.provider==="canvas"?0:p.provider==="learning"?1:2;
  return [...all].sort(([,a],[,b])=>rank(a)-rank(b)||a.course-b.course).map(([key,raw])=>{
    // Staleness belongs to the current attempt, not the retained source file.
    const c=channels.get(key);
    let pack=raw;
    if(c&&sync.at>=raw.time){
      pack={...raw,canvasCourseId:c.canvasCourseId??null,sync:{at:sync.at,status:c.status,mappingStatus:c.mappingStatus}};
    }
    checked(key,pack);
    return {key,pack};
  });
}
function build(options={}) {
  const {savedPacks=[],skipBuild=false}=options;
  const dir=folder(options);
  const packs=compose(options.previous||readPacks(options),savedPacks);
  if(!packs.length)throw Error("没有可用快照");
  const files=savedPacks.map(({key,pack})=>[key+".json",JSON.stringify(pack)]);
  if(!skipBuild){
    const json=JSON.stringify(packs.map(p=>p.pack));
    const data=json.replaceAll("<","\\u003c").replaceAll(">","\\u003e").replaceAll("&","\\u0026");
    const html=fs.readFileSync(path.join(root,"app/index.html"),"utf8")
      .replace(/(href|src)="([\w.-]+)"/g,'$1="../app/$2"')
      .replace("</body>",()=>'<script id="campusSnapshot" type="application/json">'+data+"</script>\n</body>");
    files.push([jsonName,json],[htmlName,html]);
  }
  publish(dir,files);
  return skipBuild?null:path.join(dir,htmlName);
}
if(require.main===module){
  try { build(); console.log("已生成本机校园时间轴。"); }
  catch { console.error("生成失败，请检查快照完整性及目录权限。"); process.exitCode=1; }
}
module.exports={build,savePack,readPacks,compose};
