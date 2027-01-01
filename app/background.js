"use strict";
importScripts("campus.js","feeds.js","local.js","canvas-reader.js");
let working;
function readSchool(){
  if(!working)working=(async()=>{
    if(!await chrome.permissions.contains({origins:["https://oc.sjtu.edu.cn/*"]}))throw Error("尚未允许读取交大 Canvas");
    try{
      const data=await readCanvas();
      if(data.errors.length)throw Error("不完整");
      return await Local.send({type:"sources",inputs:[data]});
    }catch{
      throw Error("未能完整读取，请先在同一浏览器登录交大 Canvas 后重试。已保留旧数据。");
    }
  })().finally(()=>{working=null;});
  return working;
}
function openPage(fragment="") {
  return chrome.tabs.create({url:chrome.runtime.getURL("index.html")+fragment});
}
async function ensureTimer() {
  if(!(await chrome.alarms.get("check-due"))) {
    await chrome.alarms.create("check-due",{periodInMinutes:1});
  }
  await Local.send({type:"tick"});
}
chrome.action.onClicked.addListener(()=>openPage());
chrome.notifications.onClicked.addListener(id=>{
  chrome.notifications.clear(id);
  openPage(id.startsWith("digest-")?"#brief":"#"+encodeURIComponent(id.slice(6)));
});
chrome.alarms.onAlarm.addListener(alarm=>{
  if(alarm.name==="check-due") Local.send({type:"tick"});
});
chrome.runtime.onInstalled.addListener(ensureTimer);
chrome.runtime.onStartup.addListener(ensureTimer);
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(sender.id!==chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL("index.html")))return;
  const result=msg.action.type==="canvas-pull"?readSchool():Local.send(msg.action);
  result.then(reply,error=>reply({error:error.message}));
  return true;
});
