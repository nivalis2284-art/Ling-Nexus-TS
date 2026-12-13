import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

const candidates = [
  process.env.CHROME_PATH,
  ...(process.platform === 'win32' ? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'] : []),
  ...(process.env.PATH ?? '').split(delimiter).flatMap(directory => ['chromium', 'chromium-browser', 'google-chrome'].map(name => join(directory, name))),
];
const executable = candidates.find(candidate => candidate && existsSync(candidate));
if (!executable) throw new Error('找不到 Chrome、Chromium 或 Edge，请设置 CHROME_PATH。');

const fixture = `
import * as React from 'react';
import {createRoot} from 'react-dom/client';
import {groupTurns} from './src/core/history.ts';
import {ContextPanel} from './src/frontend/context/index.tsx';
const calls = [], confirmations = [];
const run = {id:'main',scope:'main',title:'主交流',workspace:'C:/fixture',status:'idle',history:[],historyStart:0,
  historyVersion:4,historyCount:6,compressedThrough:2,canUndo:false,inbox:[]};
let messages = [
  {role:'user',text:'压缩前消息'}, {role:'assistant',text:'旧回复',calls:[]},
  {role:'user',text:'**当前问题** <img src=x>',attachments:[{id:'f1',name:'test.txt',mediaType:'text/plain'}]},
  {role:'assistant',text:'调用工具',calls:[{id:'c1',name:'read',args:{path:'test.txt'}}],thinking:'先检查文件'},
  {role:'tool',results:[{id:'c1',content:'工具结果'}]}, {role:'assistant',text:'最终答复',calls:[]},
];
let backup;
const state = {epoch:'fixture',seq:1,platform:'desktop',settings:{workspace:'C:/fixture'},models:[],runs:[run]};
const root = createRoot(document.querySelector('#app'));
const ctx = {confirmChoice:true, notices:[],
  render() {root.render(React.createElement('div',{'data-epoch':state.epoch},
    React.createElement(ContextPanel,{channel,state:{...state,runs:[{...run}]},
      reload:async()=>ctx.render(),notify:(message,kind)=>ctx.notices.push({message,kind})})));},
};
const channel = {
  subscribe() {return ()=>{};},
  async call(action,input={}) {
    calls.push({action,input});
    if (action==='context.preview'||action==='context') return {static:[],dynamic:[],tools:[],historyCount:run.historyCount,
      ...(run.compressedThrough ? {checkpoint:{through:run.compressedThrough,summary:'已有摘要',at:1}} : {})};
    if (action==='history.turns') {
      if (ctx.delayNextTurn) {
        ctx.delayNextTurn=false;
        return new Promise(resolve=>{ctx.resolveTurns=resolve;});
      }
      const turns=groupTurns(messages).reverse().filter(turn=>input.before===undefined||turn.start<input.before);
      return {version:run.historyVersion,turns:turns.slice(0,1),...(turns.length>1?{next:turns[0].start}:{})};
    }
    if (action==='history.list') {
      if (ctx.delayNextList) {
        ctx.delayNextList=false;
        return new Promise(resolve=>{ctx.resolveList=resolve;});
      }
      const start=Math.max(0,input.before-input.limit);
      return {start,total:run.historyCount,version:run.historyVersion,messages:messages.slice(start,input.before)};
    }
    if (action==='history.deleteTurns') {
      if(input.version!==run.historyVersion) throw Error('历史已更新');
      const turns=groupTurns(messages);
      if(input.starts.some(start=>!turns.some(turn=>turn.start===start))) throw Error('轮次不存在');
      backup={messages:structuredClone(messages),compressedThrough:run.compressedThrough};
      const removed=turns.filter(turn=>input.starts.includes(turn.start));
      messages=messages.filter((_,index)=>!removed.some(turn=>index>=turn.start&&index<turn.end));
      if(input.starts.some(start=>start<run.compressedThrough)) run.compressedThrough=0;
      run.historyCount=messages.length;run.historyVersion++;run.canUndo=true;
      return;
    }
    if (action==='history.undo') {
      if(!backup) throw Error('没有可撤销的历史操作');
      messages=backup.messages;run.compressedThrough=backup.compressedThrough;run.historyCount=messages.length;
      run.historyVersion++;run.canUndo=false;backup=undefined;return;
    }
    if (action==='attachment.get') return {name:'test.txt',mediaType:'text/plain',data:btoa('attachment content')};
    throw Error('unexpected '+action);
  }
};
window.confirm = value => { confirmations.push(value); return ctx.confirmChoice; };
function longHistory() {
  const items=Array.from({length:132},(_,index)=>({role:'tool',results:[{id:String(index),content:'message '+index}]}));
  items[0]={role:'user',text:'压缩轮次 message 0'};
  items[59]={role:'assistant',text:'压缩轮次结束',calls:[]};
  items[60]={role:'user',text:'较早轮次'};
  items[67]={role:'assistant',text:'较早轮次结束',calls:[]};
  items[68]={role:'user',text:'中间轮次'};
  items[69]={role:'assistant',text:'中间轮次结束',calls:[]};
  items[70]={role:'user',text:'长轮次 message 70'};
  items[71]={role:'assistant',text:'调用工具',calls:[{id:'tool',name:'read',args:{file:'a.txt'}}]};
  items[72]={role:'tool',results:[{id:'tool',content:'完整工具结果'}]};
  items[131]={role:'assistant',text:'message 131',calls:[]};
  return items;
}
function startLong(epoch) {
  messages=longHistory();backup=undefined;
  Object.assign(run,{status:'idle',historyVersion:5,historyCount:132,compressedThrough:60,canUndo:false});
  state.epoch=epoch;ctx.render();
}
window.fixture={calls,confirmations,run,ctx,setStatus(status){run.status=status;ctx.render();},getMessages(){return messages;},
  startLong(){startLong('long');},
  startStale(){ctx.resolveTurns=undefined;ctx.delayNextTurn=true;startLong('stale');},
  changeCount(){run.historyCount++;ctx.render();},
  appendUser(text){if(messages.at(-1)?.role!=='assistant') messages.push({role:'assistant',text:'完成',calls:[]});messages.push({role:'user',text});run.historyCount=messages.length;ctx.render();},
  appendTool(){messages.push({role:'tool',results:[{id:'live',content:'新工具结果'}]});run.historyCount=messages.length;ctx.render();},
  changeVersion(){run.historyVersion++;ctx.render();},
};
ctx.render();
`;
const compiled = await build({stdin: {contents: fixture, resolveDir: process.cwd(), sourcefile: 'turn-fixture.js'},
  bundle: true, format: 'esm', write: false, platform: 'browser', loader: {'.css': 'empty'}});
const server = createServer((request, response) => {
  if (request.url === '/fixture.js') {
    response.setHeader('Content-Type', 'text/javascript');
    response.end(compiled.outputFiles[0].contents);
  } else {
    response.setHeader('Content-Type', 'text/html');
    response.end('<!doctype html><html><body><main id="app"></main><script type="module" src="/fixture.js"></script></body></html>');
  }
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const profilePrefix = resolve(tmpdir(), 'nexus-turn-history-');
const profile = mkdtempSync(profilePrefix);
const browser = spawn(executable, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
  ...(process.platform === 'linux' && process.getuid?.() === 0 ? ['--no-sandbox'] : []),
  '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
], {stdio: ['ignore', 'ignore', 'pipe']});
try {
  const port = await new Promise((finish, reject) => {
    let output = '';
    const timeout = setTimeout(() => reject(new Error(`Chrome startup timed out: ${output}`)), 15_000);
    browser.once('error', reject);
    browser.stderr.on('data', chunk => {
      output += chunk.toString();
      const match = output.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
      if (match) { clearTimeout(timeout); finish(Number(match[1])); }
    });
  });
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {method: 'PUT'})).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((finish, reject) => { socket.onopen = finish; socket.onerror = reject; });
  let nextId = 1;
  const pending = new Map();
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const {finish, reject} = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message)); else finish(message.result);
  };
  const send = (method, params = {}) => new Promise((finish, reject) => {
    const id = nextId++;
    pending.set(id, {finish, reject});
    socket.send(JSON.stringify({id, method, params}));
  });
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', {url: `http://127.0.0.1:${server.address().port}/`});
  const expression = `(async () => {
    const tick = () => new Promise(resolve => setTimeout(resolve,30));
    const assert = (condition,message) => { if (!condition) throw Error(message); };
    const find = (text,root=document) => [...root.querySelectorAll('button')].find(node => node.textContent.trim()===text);
    const click = (text,root=document) => { const node=find(text,root); assert(node,'missing '+text); node.click(); };
    const wait = async predicate => {
      for (let i=0; i<100; i++) { if (predicate()) return; await tick(); }
      throw Error('timed out waiting for the UI');
    };
    for (let i=0; i<50 && !window.fixture; i++) await tick();
    assert(window.fixture,'fixture did not load');
    await wait(()=>find('按轮查看历史'));
    click('按轮查看历史');
    await wait(()=>find('加载更早轮次'));
    click('加载更早轮次');
    await wait(()=>document.querySelectorAll('input[aria-label^="选择轮次"]').length===2);
    const turn = text => [...document.querySelectorAll('input[aria-label^="选择轮次"]')]
      .find(node=>node.getAttribute('aria-label').includes(text))?.closest('article');
    let current = turn('当前问题');
    assert(current,'latest turn missing');
    click('查看内容',current);
    await wait(()=>turn('当前问题').querySelector('.markdown-body strong'));
    current = turn('当前问题');
    assert(current.querySelector('.markdown-body strong')?.textContent==='当前问题','Markdown was not rendered');
    assert(!current.querySelector('img') && current.textContent.includes('<img src=x>'),'literal HTML was not preserved safely');
    click('思考过程',current); await tick();
    const toolButtons=[...current.querySelectorAll('button')].filter(node=>node.textContent.trim()==='工具调用与结果');
    assert(toolButtons.length===2,'tool call and tool result controls missing');
    toolButtons[0].click(); await tick(); toolButtons[1].click(); await tick();
    assert(current.textContent.includes('工具结果') && current.textContent.includes('先检查文件'),'tool details were omitted');
    const preview=current.querySelector('button[aria-label="预览 test.txt"]');
    assert(preview,'attachment preview missing'); preview.click();
    await wait(()=>document.querySelector('[role="dialog"][aria-label="附件预览 · test.txt"]'));
    assert(document.body.textContent.includes('attachment content'),'attachment preview content missing');
    assert(window.fixture.calls.some(call=>call.action==='attachment.get'&&call.input.runId==='main'&&call.input.id==='f1'),'attachment request was misdirected');
    document.querySelector('button[aria-label="关闭预览"]').click(); await tick();

    window.fixture.setStatus('running'); await tick();
    assert(turn('当前问题').querySelector('input[type="checkbox"]').disabled,'running history remained editable');
    window.fixture.setStatus('paused'); await tick();
    assert(!turn('当前问题').querySelector('input[type="checkbox"]').disabled,'paused history remained disabled');
    assert(turn('压缩前消息').textContent.includes('已压缩'),'compressed turn was not identified');
    const original=JSON.stringify(window.fixture.getMessages());
    turn('当前问题').querySelector('input[type="checkbox"]').click();
    await wait(()=>find('删除所选（1）'));
    click('删除所选（1）');
    await wait(()=>window.fixture.run.historyVersion===5&&turn('压缩前消息')&&!turn('当前问题')&&!find('撤销上次修改')?.disabled);
    const firstDeletion=window.fixture.calls.find(call=>call.action==='history.deleteTurns');
    assert(JSON.stringify(firstDeletion.input)==='{"starts":[2],"version":4}','single-turn delete payload is incorrect');
    assert(window.fixture.getMessages().length===2 && window.fixture.getMessages()[0].text==='压缩前消息',
      'deleting a whole turn changed the retained turn');
    assert(window.fixture.run.compressedThrough===2,'uncompressed deletion cleared the checkpoint');
    click('撤销上次修改');
    await wait(()=>window.fixture.run.historyVersion===6&&turn('当前问题'));
    assert(JSON.stringify(window.fixture.getMessages())===original,'undo did not restore the complete turn');
    await wait(()=>find('加载更早轮次')); click('加载更早轮次');
    await wait(()=>turn('压缩前消息'));
    turn('当前问题').querySelector('input[type="checkbox"]').click();
    turn('压缩前消息').querySelector('input[type="checkbox"]').click();
    await wait(()=>find('删除所选（2）'));
    window.fixture.ctx.confirmChoice=false;
    assert(document.body.textContent.includes('删除已压缩轮次会清空当前摘要'),'checkpoint hint missing');
    click('删除所选（2）');
    await wait(()=>document.body.textContent.includes('暂无历史轮次'));
    const deletion = window.fixture.calls.filter(call=>call.action==='history.deleteTurns').at(-1);
    assert(JSON.stringify(deletion.input)==='{"starts":[0,2],"version":6}','incorrect delete payload');
    assert(window.fixture.confirmations.length===0&&!find('撤销上次修改').disabled,'deletion should immediately offer undo');
    assert(window.fixture.getMessages().length===0 && window.fixture.run.compressedThrough===0,'whole turns or checkpoint were not removed');
    click('撤销上次修改');
    await wait(()=>window.fixture.run.historyVersion===8&&document.body.textContent.includes('当前问题'));
    assert(window.fixture.calls.some(call=>call.action==='history.undo'),'undo did not reach the channel');
    assert(JSON.stringify(window.fixture.getMessages())===original && window.fixture.run.compressedThrough===2,'undo did not restore messages and checkpoint');
    assert(!document.querySelector('details,progress'),'native details or progress remains in context UI');

    window.fixture.startLong();
    await wait(()=>document.querySelector('[data-epoch="long"]'));click('按轮查看历史');
    await wait(()=>turn('长轮次')&&find('加载更早轮次'));
    turn('长轮次').querySelector('input').click();
    click('加载更早轮次');await wait(()=>turn('中间轮次'));
    assert(turn('长轮次').querySelector('input').checked,'paging discarded the selection');
    click('加载更早轮次');await wait(()=>turn('较早轮次'));
    turn('较早轮次').querySelector('input').click();
    click('加载更早轮次');await wait(()=>turn('压缩轮次'));
    assert(turn('长轮次').querySelector('input').checked,'selection did not survive all pages');
    assert(!turn('压缩轮次').querySelector('input').disabled,'compressed turn was not selectable');
    turn('压缩轮次').querySelector('input').click();
    const pageCalls=window.fixture.calls.filter(call=>call.action==='history.turns').slice(-4);
    assert(JSON.stringify(pageCalls.map(call=>call.input.before??null))==='[null,70,68,60]','turn pagination cursors are incorrect');
    click('查看内容',turn('压缩轮次'));
    await wait(()=>find('收起内容',turn('压缩轮次'))&&turn('压缩轮次').querySelector('.context-message .markdown-body'));
    click('查看内容',turn('长轮次'));
    await wait(()=>turn('长轮次').textContent.includes('message 131'));
    const longReads=window.fixture.calls.filter(call=>call.action==='history.list').slice(-2);
    assert(JSON.stringify(longReads.map(call=>call.input))==='[{"runId":"main","before":132,"limit":60},{"runId":"main","before":72,"limit":2}]','long turn did not read both history pages');
    const longTurn=turn('长轮次');
    assert(longTurn.textContent.indexOf('message 70')<longTurn.textContent.indexOf('message 131'),'long turn messages are out of order');
    const toolResult=longTurn.querySelectorAll('.context-message')[2];
    click('工具调用与结果',toolResult);await tick();
    assert(toolResult.textContent.includes('完整工具结果'),'long turn tool result missing');
    const readCount=window.fixture.calls.filter(call=>call.action==='history.list').length;
    click('收起内容',longTurn);await tick();click('查看内容',turn('长轮次'));await tick();
    assert(window.fixture.calls.filter(call=>call.action==='history.list').length===readCount,'cached turn was read again');
    await wait(()=>find('删除所选（3）'));click('删除所选（3）');
    await wait(()=>window.fixture.run.historyVersion===6&&turn('中间轮次'));
    const longDeletion=window.fixture.calls.filter(call=>call.action==='history.deleteTurns').at(-1);
    assert(JSON.stringify(longDeletion.input)==='{"starts":[0,60,70],"version":5}','multi-page selection deletion payload');
    assert(window.fixture.getMessages().length===2&&window.fixture.getMessages()[0].text==='中间轮次','multi-page deletion changed the retained turn');

    window.fixture.startStale();
    await wait(()=>document.querySelector('[data-epoch="stale"]'));click('按轮查看历史');
    await wait(()=>window.fixture.ctx.resolveTurns);
    window.fixture.changeCount();
    await wait(()=>turn('长轮次'));
    window.fixture.ctx.resolveTurns({version:5,turns:[{start:70,end:132,preview:'旧结果'}]});
    await tick();
    assert(!document.body.textContent.includes('旧结果'),'stale turn page replaced the current history');

    window.fixture.startLong();
    await wait(()=>document.querySelector('[data-epoch="long"]'));click('按轮查看历史');
    await wait(()=>turn('长轮次'));
    turn('长轮次').querySelector('input').click();
    const countTurns=()=>window.fixture.calls.filter(call=>call.action==='history.turns').length;
    let requestCount=countTurns();
    window.fixture.appendUser('新的一轮');
    await wait(()=>turn('新的一轮')&&turn('长轮次')&&!turn('长轮次').querySelector('input').disabled);
    assert(countTurns()===requestCount+2,'append should refresh enough pages to retain displayed turns');
    assert(turn('长轮次').querySelector('input').checked,'append discarded an existing selection');
    assert(find('删除所选（1）'),'selection count changed after append');
    requestCount=countTurns();
    window.fixture.appendTool();
    await wait(()=>countTurns()===requestCount+1&&!turn('长轮次').querySelector('input').disabled);
    assert(turn('长轮次').querySelector('input').checked,'tool append discarded selection');
    window.fixture.ctx.delayNextList=true;window.fixture.ctx.resolveList=undefined;
    click('查看内容',turn('长轮次'));await wait(()=>window.fixture.ctx.resolveList);
    const resolveOldDetail=window.fixture.ctx.resolveList;
    window.fixture.appendTool();
    await wait(()=>find('查看内容',turn('长轮次'))&&!turn('长轮次').querySelector('input').disabled);
    resolveOldDetail({start:72,total:135,version:5,messages:[{role:'user',text:'过期详情'}]});await tick();
    assert(!turn('长轮次').textContent.includes('过期详情'),'out-of-date turn detail appeared after refresh');
    window.fixture.ctx.resolveTurns=undefined;window.fixture.ctx.delayNextTurn=true;
    window.fixture.appendTool();await wait(()=>window.fixture.ctx.resolveTurns);
    const resolveOldRefresh=window.fixture.ctx.resolveTurns;
    assert(turn('长轮次').querySelector('input').checked&&turn('长轮次').querySelector('input').disabled,'selection was lost or editable during refresh');
    window.fixture.appendTool();
    await wait(()=>turn('长轮次')&&!turn('长轮次').querySelector('input').disabled);
    resolveOldRefresh({version:5,turns:[{start:70,end:132,preview:'过期的刷新'}]});await tick();
    assert(turn('长轮次').querySelector('input').checked&&!document.body.textContent.includes('过期的刷新'),'out-of-order refresh changed the selection');
    requestCount=countTurns();
    click('按轮查看历史');await tick();
    window.fixture.appendUser('收起时的消息');await tick();
    window.fixture.appendTool();await tick();
    assert(countTurns()===requestCount,'closed history issued background requests');
    click('按轮查看历史');await wait(()=>turn('收起时的消息'));
    assert(countTurns()===requestCount+1,'reopening did not issue exactly one initial request');
    assert(!turn('收起时的消息').querySelector('input').checked,'closed history retained stale selection');

    window.fixture.startStale();
    await wait(()=>document.querySelector('[data-epoch="stale"]'));click('按轮查看历史');
    await wait(()=>window.fixture.ctx.resolveTurns);
    const resolveClosed=window.fixture.ctx.resolveTurns;
    click('按轮查看历史');await tick();
    requestCount=countTurns();
    window.fixture.changeCount();await tick();
    assert(countTurns()===requestCount,'closed pending request triggered another fetch');
    click('按轮查看历史');await wait(()=>turn('长轮次'));
    resolveClosed({version:5,turns:[{start:70,end:132,preview:'关闭后的结果'}]});await tick();
    assert(!document.body.textContent.includes('关闭后的结果'),'closed request populated the reopened panel');
    turn('长轮次').querySelector('input').click();
    requestCount=countTurns();
    window.fixture.changeVersion();
    await wait(()=>countTurns()>requestCount&&turn('长轮次')&&!turn('长轮次').querySelector('input').disabled);
    assert(!turn('长轮次').querySelector('input').checked,'structural history change retained an unsafe selection');
    return 'turn-history browser interaction passed';
  })()`;
  const result = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
  assert(!result.exceptionDetails, result.exceptionDetails?.exception?.description ?? result.exceptionDetails?.text);
  console.log(result.result.value);
  socket.close();
} finally {
  browser.kill();
  await new Promise(finish => { if (browser.exitCode !== null) finish(); else browser.once('exit', finish); });
  await new Promise(finish => server.close(finish));
  if (!resolve(profile).startsWith(profilePrefix)) throw new Error('Invalid browser profile path');
  rmSync(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
}
