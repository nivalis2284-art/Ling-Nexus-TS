import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const browserNames = process.platform === 'win32' ? ['chrome.exe', 'msedge.exe'] : ['chromium', 'chromium-browser', 'google-chrome'];
const executable = [
  process.env.CHROME_PATH,
  ...(process.platform === 'win32' ? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'] : []),
  ...(process.env.PATH ?? '').split(delimiter).flatMap(dir => browserNames.map(name => join(dir, name))),
].find(path => path && existsSync(path));
assert(executable, '找不到 Chrome、Chromium 或 Edge，请设置 CHROME_PATH。');

const fixture = String.raw`
import {mount} from './entry.js';
const owner = {kind:'owner', channelId:'test', at:1};
const notes = Array.from({length:70}, (_, index) => ({id:String(index), role:'user', text:'消息 '+index, source:owner}));
const history = new Map([['main', notes], ['w1', [{id:'0', role:'assistant', text:'已有工作消息'}]]]);
notes[42].text = '**保留 Markdown** <img src=x onerror=window.__injected=1> [链接](javascript:alert(1))';
const fence = String.fromCharCode(96).repeat(3);
notes[69] = {id:'69', role:'assistant', text:'最终回复\n\n'+fence+'ts\nconst title = "示例";\n'+fence,
  calls:[], incomplete:true, thinking:'完成的思路', usage:{input:42, output:12, cacheRead:0, cacheWrite:8}};
notes[62] = {id:'62',role:'assistant',text:'较早的工具调用',calls:[{id:'long-call',name:'read',args:{path:'older.txt'}}]};
notes[63] = {id:'63',role:'tool',results:[{id:'long-call',content:'较早工具结果'}]};
notes[64] = {id:'64',role:'assistant',text:'保留工具结果',calls:[{id:'long-call',name:'grep',args:{pattern:'日志'}}]};
notes[65] = {id:'65',role:'tool',results:[{id:'long-call',content:'原文预览',output:{id:'long-output',length:8020}}]};
const base = {workspace:'C:/workspace', status:'idle', compressedThrough:28, historyStart:0, historyVersion:2,
  historyCount:0, history:[], inbox:[], canUndo:false};
const work = {...base, id:'w1', scope:'work', status:'done', title:'验证工作', compressedThrough:0,
  work:{goal:'验证持续更新', constraints:'保留结果', steps:[], summary:'已完成初稿', blocked:'', nextStep:''}};
const main = {...base, id:'main', scope:'main', title:'灵'};
const state = {epoch:'first', seq:0, platform:'desktop', settings:{mode:'ask', workspace:'C:/workspace', principles:'', mainModelId:'m1'},
  providers:[], models:[{id:'m1', label:'测试模型', model:'fixture', protocol:'openai_chat_completions',
    baseUrl:'https://fixture.test', contextWindow:10000, maxOutputTokens:1000, hasKey:false}],
  embeddings:[], runs:[main, work], plugins:[], samples:[], projects:[
    {id:'first-project',name:'首个项目',workspace:'C:/workspace'},
    {id:'second-project',name:'另一个项目',workspace:'C:/second'},
  ],
  notifications:[{id:'note', text:'待清空的通知', at:1, source:owner}]};
let listener, delaySnapshot = false, beforeEdit, rejectHistory;
function emit(type = 'state', text, runId = 'main') {
  state.seq++;
  listener({type, epoch:state.epoch, seq:state.seq, runId, text});
}
function view(run) {
  const historyRows = history.get(run.id) ?? [];
  const start = run.scope === 'main' ? Math.max(0, historyRows.length - 30) : historyRows.length;
  return {...run, historyStart:start, historyCount:historyRows.length, history:historyRows.slice(start)};
}
function append(text, runId = 'w1') {
  const rows = history.get(runId);
  rows.push({id:String(rows.length),role:'assistant',text});
  emit();
}
const calls = [];
let clipboard = '';
Object.defineProperty(navigator, 'clipboard', {value:{async writeText(text){clipboard=text;}}});
const channel = {
  subscribe(fn) {listener = fn;return () => {};},
  async call(action, input, signal) {
    calls.push({action,input});
    if (action === 'snapshot') {
      const copy = structuredClone({...state, runs:state.runs.map(view)});
      if (delaySnapshot) {delaySnapshot=false;await new Promise(resolve=>setTimeout(resolve,100));}
      return copy;
    }
    if (action === 'tool.output') {
      assert(input.runId==='main'&&input.id==='long-output','wrong tool output source');
      assert(input.offset===0||input.offset===4000,'wrong tool output offset');
      return input.offset===0 ? {text:'完整原文第一页',nextOffset:4000,more:true}
        : {text:'完整原文第二页',nextOffset:8020,more:false};
    }
    if (action === 'history.list') {
      if (input.before === 10) return new Promise((_, reject) => {rejectHistory = reject;});
      const rows = history.get(input.runId);
      const end = Math.min(input.before ?? rows.length, rows.length);
      const start = Math.max(0,end-input.limit);
      assert(input.before === undefined || Number.isSafeInteger(input.before),'history must use absolute positions');
      return {messages:rows.slice(start,end),start,total:rows.length,version:state.runs.find(run=>run.id===input.runId).historyVersion};
    }
    if (action === 'history.edit' || action === 'history.delete') {
      assert(input.version === main.historyVersion,'edit must use the displayed history version');
      const index = Number(input.id), rows = history.get('main');
      beforeEdit = rows.slice();
      if (action === 'history.edit') rows.splice(index, rows.length-index, {...rows[index], text:input.text});
      else rows.splice(index,1);
      main.historyVersion++;main.canUndo=true;
      emit();
    }
    if (action === 'history.undo') {
      history.set('main',beforeEdit);main.historyVersion++;main.canUndo=false;emit();
    }
    if (action === 'skills.list') {
      await new Promise(resolve=>setTimeout(resolve,100));
      return [{id:'workspace:reading',name:'reading',description:'阅读源码',source:'workspace'}];
    }
    if (action === 'workspace.files') {
      const base = input.runId === 'w1' ? ['work/计划.md'] : ['src/WorkspaceSearch.ts','docs/spec note.md','alice.md'];
      if (input.query === 'slow') {
        await new Promise(resolve=>setTimeout(resolve,350));
        return {files:['old-result.md'],truncated:false,skipped:0};
      }
      signal?.throwIfAborted();
      const files=base.filter(path=>!input.query || input.query === 'wss' && path.endsWith('.ts') || path.toLowerCase().includes(input.query.toLowerCase()));
      return {files,truncated:input.query==='wss',skipped:input.query==='wss'?2:0};
    }
    if (action === 'context.preview' || action === 'context') return {static:[main.workspace],dynamic:[],tools:[],historyCount:notes.length,model:main.workspace,preview:true};
    if (action === 'instructions.list') return {owner:[],roles:{}};
    if (action === 'project.select') {
      state.settings.workspace=main.workspace=state.projects.find(project=>project.id===input.id).workspace;
      emit();
    }
    if (action === 'frontend.list') return {packs:[],selected:'builtin:default'};
    if (action === 'notifications.clear') {state.notifications=[];emit();}
    if (action === 'run.remove') {
      state.runs = state.runs.filter(run=>run.id!==input.runId);emit();
      await new Promise(resolve=>setTimeout(resolve,80));
    }
    if (action === 'work.list') return [];
    if (action === 'run.control') {
      const run = state.runs.find(run=>run.id===input.runId);
      run.status = {resume:'running',pause:'paused',stop:'cancelled'}[input.action];emit();
    }
    if (action === 'question' || action === 'approval') {main.status='idle';delete main.pending;emit();}
    return {};
  }
};
function assert(condition,message) {if(!condition) throw Error(message);}
function waitFor(predicate,message) {
  return new Promise((resolve,reject) => {
    const until=performance.now()+2600;
    const check=()=>{if(predicate())resolve();else if(performance.now()>until)reject(new Error(message));else setTimeout(check,25);};
    check();
  });
}
const button = (label,root=document) => [...root.querySelectorAll('button')].find(node =>
  !node.closest('[hidden], [inert]') && (node.getAttribute('aria-label')===label || node.textContent.trim()===label));
function click(label,root=document) {const node=button(label,root);assert(node&&!node.disabled,'missing button: '+label);node.click();}
const input = (label,root=document) => [...root.querySelectorAll('input, textarea')].find(node =>
  node.getAttribute('aria-label')===label || node.closest('label')?.querySelector('span')?.textContent===label);
function change(node,value) {
  const prototype=node instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype,'value').set.call(node,value);
  node.setSelectionRange(value.length,value.length);
  node.dispatchEvent(new Event('input',{bubbles:true}));
}
const message = text => [...document.querySelectorAll('.conversation-message')].find(node=>node.textContent.includes(text));
const composer = () => document.querySelector('.conversation-composer');
const scroller = () => document.querySelector('.conversation-scroll');
function keypress(element,key,options={}) {
  return element.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...options}));
}
async function nextFrame() {await new Promise(resolve=>requestAnimationFrame(resolve));}
async function reveal(row) {
  const trigger = button('显示消息操作',row);
  if (trigger) {trigger.click();await nextFrame();}
}
function pending(kind, args) {
  main.status=kind;
  main.pending={id:'test-'+kind,kind,name:'test',args,scope:'main',workspace:main.workspace,at:1};
  emit();
}
window.__test = (async () => {
  mount(document.querySelector('#app'),{channel,platform:'desktop',pack:{id:'builtin:default'},safeMode:true,
    reloadFrontend(){},async useDefaultFrontend(){}});
  await waitFor(()=>input('消息')&&message('最终回复'),'initial conversation');
  assert(!calls.some(call=>call.action==='history.list')&&!message('消息 15'),'initial history should be paged');
  assert(message('保留 Markdown').querySelector('strong')?.textContent==='保留 Markdown'&&!message('保留 Markdown').querySelector('img, a[href^="javascript:"]'),'unsafe Markdown');
  click('已思考',message('最终回复'));
  await waitFor(()=>message('最终回复').textContent.includes('完成的思路')&&message('最终回复').textContent.includes('缓存读取 0'),'reasoning and usage disappeared');
  assert(message('最终回复').textContent.includes('回复未完成。'),'incomplete reply banner is missing');
  await reveal(message('最终回复'));
  click('复制消息',message('最终回复'));
  await waitFor(()=>clipboard===notes[69].text,'copy included text outside the response');
  click('读取 older.txt',message('较早的工具调用'));
  await waitFor(()=>message('较早的工具调用').textContent.includes('较早工具结果'),'the earlier tool result used a later batch');
  click('搜索内容 日志',message('保留工具结果'));
  await waitFor(()=>button('读取工具原文',message('保留工具结果')),'tool preview expanded');
  assert(!message('保留工具结果').textContent.includes('较早工具结果'),'reused call ID matched an earlier batch');
  click('读取工具原文',message('保留工具结果'));
  await waitFor(()=>message('保留工具结果').textContent.includes('完整原文第一页'),'tool output first page');
  click('下一页',message('保留工具结果'));
  await waitFor(()=>message('保留工具结果').textContent.includes('完整原文第二页'),'tool output next page');
  main.status='approval';
  const lastLine='末尾的长行'+ '字'.repeat(500);
  main.pending={id:'diff-large',kind:'approval',name:'apply_patch',args:{files:[{path:'new.md'},{path:'empty.txt'},{path:'clear.txt'}]},
    scope:'main',workspace:main.workspace,at:1,writePreview:{truncated:false,files:[
      {path:'new.md',before:null,after:'可见的新增行\n' + '长文本\n'.repeat(250) + lastLine,truncated:false},
      {path:'empty.txt',before:'',after:null,truncated:false},
      {path:'clear.txt',before:'会被移除\n',after:'',truncated:false},
    ]}};
  emit();
  await waitFor(()=>document.querySelector('.conversation-file-diffs'),'patch approval diff');
  const [created,deleted,cleared]=document.querySelectorAll('.conversation-file-diffs > section');
  assert(created.querySelector('.added')?.textContent.includes('可见的新增行')&&!created.textContent.includes('没有变化'),'large creation lost its added lines');
  assert(!created.textContent.includes(lastLine),'large preview is expanded by default');
  click('展开完整 Diff',created);
  await waitFor(()=>created.textContent.includes(lastLine),'expanded Diff clipped the last line');
  click('收起完整 Diff',created);
  assert(deleted.textContent.includes('将删除此文件')&&!deleted.textContent.includes('空文件'),'empty deletion was not labeled');
  assert(cleared.textContent.includes('将清空此文件')&&cleared.querySelector('.removed'),'clear operation was not labeled');
  main.status='idle';delete main.pending;emit();
  await waitFor(()=>!document.querySelector('.conversation-file-diffs'),'patch fixture cleared');
  assert(button('复制代码',message('最终回复')),'Markdown code had no copy action');
  click('在产物面板打开代码',message('最终回复'));
  await waitFor(()=>document.querySelector('.artifact-source')?.textContent.includes('const title = "示例";'),'code artifact preview');
  click('关闭面板');

  const editor=input('消息');
  editor.focus();
  editor.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
  change(editor,'中文组合输入');
  editor.setSelectionRange(2,2);
  scroller().scrollTop=40;
  await new Promise(resolve=>requestAnimationFrame(resolve));
  const key=new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true});
  editor.dispatchEvent(key);
  main.status='running';emit();
  await waitFor(()=>document.querySelector('.toolbar-status')?.textContent.includes('进行中'),'running refresh');
  assert(!calls.some(call=>call.action==='input'),'IME Enter submitted the message');
  assert(input('消息')===editor&&editor.value==='中文组合输入'&&editor.selectionStart===2&&document.activeElement===editor,'snapshot lost focused editor or caret');
  assert(Math.abs(scroller().scrollTop-40)<2,'snapshot moved scrolled history');
  editor.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'中文'}));
  const first = message('消息 40');
  const top = first.getBoundingClientRect().top;
  click('加载更早消息');
  await waitFor(()=>message('消息 10'),'older history');
  assert(calls.find(call=>call.action==='history.list').input.before===40,'older page has incorrect cursor');
  assert(Math.abs(first.getBoundingClientRect().top-top)<3,'prepending moved the visible history');

  main.thinkingStream='流式思考';emit('thinking','流式思考');
  await waitFor(()=>document.querySelector('.conversation-thinking-dot')?.parentElement.parentElement.textContent.includes('流式思考'),'thinking delta');
  main.stream='片段';emit('delta','片段');
  await waitFor(()=>message('片段'),'visible delta');
  delaySnapshot=true;emit();
  setTimeout(()=>{main.stream+='并发';emit('delta','并发');},15);
  await waitFor(()=>message('片段并发'),'delta during snapshot');
  assert(message('片段并发').querySelector('.conversation-markdown').textContent==='片段并发','delta repeated');
  delete main.stream; delete main.thinkingStream;emit('reset');
  await waitFor(()=>!message('片段')&&!document.querySelector('.conversation-thinking-dot'),'stream reset');
  click('加载更早消息');
  await waitFor(()=>rejectHistory,'in-flight history request');
  state.epoch='second';state.seq=0;main.stream='新连接';emit();
  await waitFor(()=>message('新连接')&&!message('消息 10'),'new epoch cache invalidation');
  assert(input('消息').value==='','old draft survived runtime replacement');
  rejectHistory(new Error('Nexus 正在关闭'));
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  assert(!document.querySelector('.workspace-toast'),'old history error leaked into new epoch');
  change(input('消息'),'中文组合输入');

  click('设置');await waitFor(()=>document.querySelector('.settings-page')?.offsetHeight,'settings view');
  click('返回工作台');await waitFor(()=>!editor.closest('[hidden]') || input('消息')?.offsetHeight>0,'return to conversation');
  assert(input('消息').value==='中文组合输入','navigation lost the conversation draft');
  click('通知');await waitFor(()=>document.querySelector('dialog[open]'),'notifications');
  click('清空通知');await waitFor(()=>!button('通知'),'notification was not cleared');

  delete main.stream;main.status='paused';emit();
  await waitFor(()=>document.querySelector('.toolbar-status')?.textContent.includes('已暂停'),'paused before edit');
  click('打开上下文');
  await waitFor(()=>document.querySelector('.context-panel')?.textContent.includes('C:/workspace'),'first project context');
  document.querySelector('.project-trigger').click();
  await waitFor(()=>document.querySelector('dialog .project-choice:nth-child(2):enabled'),'paused project switch disabled');
  document.querySelector('dialog .project-choice:nth-child(2)').click();
  await waitFor(()=>document.querySelector('.context-panel')?.textContent.includes('C:/second'),'context did not refresh after switching projects');
  click('关闭面板');
  let confirms=0;window.confirm=()=>{confirms++;return false;};
  await reveal(message('消息 68'));
  click('删除消息',message('消息 68'));
  await waitFor(()=>!message('消息 68'),'delete visible history');
  assert(confirms===0,'reversible message deletion opened a confirmation');
  assert(calls.find(call=>call.action==='history.delete').input.id==='68','delete used wrong absolute ID');
  click('撤销上次历史修改');await waitFor(()=>message('消息 68'),'undo');
  await reveal(message('消息 68'));
  click('编辑并重发',message('消息 68'));
  await waitFor(()=>input('消息正文'),'edit editor');
  change(input('消息正文'),'更正过的消息');
  click('编辑并重发',document.querySelector('.conversation-edit'));
  await waitFor(()=>message('更正过的消息'),'edit and resend');
  assert(calls.find(call=>call.action==='history.edit').input.id==='68','edit used wrong absolute ID');
  window.confirm=()=>true;

  const transfer=new DataTransfer();
  transfer.items.add(new File(['hello'],'note.txt',{type:'text/plain'}));
  const upload=composer().querySelector('input[type=file]');
  upload.files=transfer.files;upload.dispatchEvent(new Event('change',{bubbles:true}));
  await waitFor(()=>button('预览 note.txt'),'attach local file');
  click('预览 note.txt');await waitFor(()=>document.querySelector('[role=dialog]')?.textContent.includes('hello'),'attachment preview');
  click('关闭预览');
  click('发送');await waitFor(()=>calls.some(call=>call.action==='input'),'send with attachment');
  const submitted=calls.find(call=>call.action==='input').input;
  assert(submitted.text==='中文组合输入'&&submitted.attachments[0].data==='aGVsbG8=','attachment or draft not sent');

  click('选择技能');await waitFor(()=>document.querySelector('[role=option]')?.textContent.includes('reading'),'skill quick picker');
  document.querySelector('[role=option]').click();
  assert(input('消息').value.includes('workspace:reading'),'skill did not reach the draft');
  const mainInput = input('消息');
  await waitFor(()=>!document.querySelector('.conversation-shortcuts'),'selected skill closed the popup');
  change(mainInput,'请/re');
  await waitFor(()=>document.querySelector('.conversation-shortcuts [role=status]')?.textContent.includes('正在读取技能'),'skill loading state');
  const skillRequestCount = calls.filter(call=>call.action==='skills.list').length;
  mainInput.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
  change(mainInput,'请/阅');
  change(mainInput,'请/阅读');
  mainInput.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'阅读'}));
  await waitFor(()=>document.querySelector('.conversation-shortcuts [role=option]')?.textContent.includes('reading'),'skill after IME');
  assert(calls.filter(call=>call.action==='skills.list').length===skillRequestCount,'IME made a second skills request');
  keypress(mainInput,'ArrowDown');
  await waitFor(()=>document.querySelector('[role=option][aria-selected=true]'),'keyboard skill highlight was lost');
  mainInput.setSelectionRange(0,0);
  mainInput.dispatchEvent(new KeyboardEvent('keyup',{bubbles:true,key:'Home'}));
  await waitFor(()=>!document.querySelector('.conversation-shortcuts'),'moving the caret left the skill popup open');
  change(mainInput,'主题/read');
  await waitFor(()=>document.querySelector('.conversation-shortcuts'),'skill opened after Chinese text without whitespace');
  document.querySelector('.stage-toolbar').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
  await waitFor(()=>!document.querySelector('.conversation-shortcuts'),'click outside left the skill popup open');

  let openedFilePicker = 0;
  upload.click = () => {openedFilePicker++;};
  change(mainInput,'@alice');
  await waitFor(()=>document.querySelector('.conversation-shortcuts')?.innerText.includes('alice.md'),'a matching file should be shown');
  assert(!document.querySelector('[role=option][aria-selected=true]'),'file was implicitly selected');
  assert(keypress(mainInput,'Tab'),'Tab without an explicit file choice was swallowed');
  await waitFor(()=>!document.querySelector('.conversation-shortcuts'),'Tab should close suggestions while focus moves normally');
  assert(mainInput.value==='@alice'&&openedFilePicker===0,'Tab mutated text or opened the system file picker');
  keypress(mainInput,'Enter');
  await waitFor(()=>calls.some(call=>call.action==='input'&&call.input.text==='@alice'),'plain @ mention did not send');
  await waitFor(()=>mainInput.value==='','plain @ mention draft not cleared after send');
  for (const text of ['邮件 alice@test.example', '@decorator']) {
    change(mainInput,text);
    keypress(mainInput,'Enter');
    await waitFor(()=>calls.some(call=>call.action==='input'&&call.input.text===text),'ordinary @ text changed before send');
    await waitFor(()=>mainInput.value==='','ordinary @ text was not sent');
  }
  change(mainInput,'看 @slow');
  await waitFor(()=>calls.some(call=>call.action==='workspace.files'&&call.input.query==='slow'),'first file search was not started');
  change(mainInput,'看 @wss');
  await waitFor(()=>document.querySelector('.conversation-shortcuts [role=option]')?.textContent.includes('WorkspaceSearch.ts'),'fuzzy workspace match');
  assert(document.querySelector('.conversation-shortcuts [role=status]')?.textContent.includes('仅显示部分结果')
    &&document.querySelector('.conversation-shortcuts [role=status]')?.textContent.includes('跳过了 2 项'),'file search status was not shown');
  await new Promise(resolve=>setTimeout(resolve,380));
  assert(!document.querySelector('.conversation-shortcuts').textContent.includes('old-result.md'),'stale search replaced the latest results');
  keypress(mainInput,'ArrowDown');await nextFrame();
  keypress(mainInput,'Tab');
  await waitFor(()=>mainInput.value==='看 @src/WorkspaceSearch.ts ','explicit Tab did not insert a workspace file reference');
  assert(openedFilePicker===0,'workspace file selection opened the system picker');
  click('添加附件');assert(openedFilePicker===1,'explicit attachment entry did not open the system picker');
  pending('question',{question:'需要你的选择'});
  await waitFor(()=>input('你的回答'),'question prompt');
  assert(document.querySelector('.conversation-pending').innerText.split('需要你的选择').length===2,'question text was repeated');
  change(input('你的回答'),'回答选项');click('发送回答');
  await waitFor(()=>calls.some(call=>call.action==='question'&&call.input.answer==='回答选项'),'question result');

  click('验证工作');
  await waitFor(()=>message('已有工作消息')&&input('工作消息'),'existing work');
  append('后台追加的新消息');
  await waitFor(()=>message('后台追加的新消息'),'work history did not update in place');
  change(input('工作消息'),'@计划');
  await waitFor(()=>document.querySelector('.conversation-shortcuts [role=option]')?.textContent.includes('计划.md'),'work search did not use the active run workspace');
  change(input('工作消息'),'继续验证');click('开启新一轮');
  await waitFor(()=>calls.some(call=>call.action==='input'&&call.input.runId==='w1'&&call.input.text==='继续验证'),'work supplement routed elsewhere');
  assert(!document.querySelector('#app details, #app progress'),'legacy disclosure or progress controls are mounted');
  return 'React timeline, IME, history, skills, workspace file picks and plain @ input passed.';
})();

window.__checkCompactToolbar = async () => {
  await waitFor(()=>matchMedia('(max-width: 820px)').matches,'compact viewport did not apply');
  const workHeading = document.querySelector('.stage-toolbar[data-work] .toolbar-heading');
  assert(workHeading?.getClientRects().length&&workHeading.innerText.includes('验证工作')&&workHeading.innerText.includes('已完成'),
    'compact toolbar hides the work title or status');
  if (button('关闭右侧抽屉')) click('关闭右侧抽屉');
  await waitFor(()=>button('打开上下文'),'drawer trigger');
  click('打开上下文');
  await waitFor(()=>document.querySelector('.workbench').dataset.drawer==='open','compact drawer opened');
};

window.__checkManagementAndDeletion = async () => {
  await waitFor(()=>!matchMedia('(max-width: 820px)').matches&&button('设置'),'desktop navigation did not become interactive');
  click('设置');
  await waitFor(()=>document.querySelector('.settings-page')?.getClientRects().length,'settings became visible');
  assert(document.querySelector('.drawer-slot').inert,'management left an empty right drawer visible');
  click('返回工作台');
  await waitFor(()=>button('查看进度清单'),'work detail restored');
  click('查看进度清单');
  await waitFor(()=>button('删除工作'),'work drawer action');
  const archiveQueries=calls.filter(call=>call.action==='work.list').length;
  click('删除工作');
  await waitFor(()=>input('消息')?.getClientRects().length&&document.querySelector('.stage-title')?.textContent==='主交流','deleting the active work did not return to the chat');
  await new Promise(resolve=>setTimeout(resolve,100));
  assert(calls.filter(call=>call.action==='work.list').length===archiveQueries,'deleting the active work queried the archive');
  return 'Compact work title, settings drawer and deletion fallback passed.';
};
`;

const assets = new URL('../dist/desktop/builtin/', import.meta.url);
const [js, css] = await Promise.all([readFile(new URL('entry.js', assets)), readFile(new URL('style.css', assets))]);
const server = createServer((request, response) => {
  if (request.url === '/entry.js') response.writeHead(200, {'content-type':'text/javascript'}).end(js);
  else if (request.url === '/fixture.js') response.writeHead(200, {'content-type':'text/javascript'}).end(fixture);
  else if (request.url === '/style.css') response.writeHead(200, {'content-type':'text/css'}).end(css);
  else response.writeHead(200, {'content-type':'text/html;charset=utf-8'}).end('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><main id="app"></main><script src="/fixture.js" type="module"></script>');
});
const profile = await mkdtemp(join(tmpdir(), 'nexus-react-conversation-'));
server.listen(randomInt(49_152,65_536), '127.0.0.1');
await once(server,'listening');
const browser = spawn(executable, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  ...(process.platform === 'linux' && process.getuid?.() === 0 ? ['--no-sandbox'] : []),
  '--window-size=1440,900', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
], {stdio:['ignore','ignore','pipe']});
let socket;
try {
  const port = await new Promise((resolve,reject) => {
    let stderr = '';
    const timeout = setTimeout(() => reject(new Error(`Chrome timeout: ${stderr}`)),10_000);
    browser.once('error',error=>{clearTimeout(timeout);reject(error);});
    browser.stderr.on('data',chunk => {
      stderr += chunk;
      const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
      if (match) {clearTimeout(timeout);resolve(Number(match[1]));}
    });
  });
  const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())[0];
  assert(target.webSocketDebuggerUrl,'Chrome page target missing');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket,'open');
  let id=0;
  const pending = new Map();
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    const finish = pending.get(message.id);
    if (finish) {pending.delete(message.id);finish(message);}
  };
  const send = (method,params={}) => new Promise((resolve,reject) => {
    const next=++id;
    const timer=setTimeout(()=>{pending.delete(next);reject(new Error(`Chrome timeout: ${method}`));},25_000);
    pending.set(next,result=>{clearTimeout(timer);if(result.error)reject(new Error(result.error.message));else resolve(result.result);});
    socket.send(JSON.stringify({id:next,method,params}));
  });
  await send('Page.navigate',{url:`http://127.0.0.1:${server.address().port}/`});
  await send('Page.setLifecycleEventsEnabled',{enabled:true});
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    assert(!result.exceptionDetails,result.exceptionDetails?.exception?.description ?? result.exceptionDetails?.text);
    return result.result.value;
  };
  console.log(await evaluate("new Promise((resolve,reject)=>{const end=performance.now()+3000;const poll=()=>{if(window.__test)window.__test.then(resolve,reject);else if(performance.now()>end)reject(Error('fixture did not load'));else setTimeout(poll,20);};poll();})"));
  await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:false});
  await evaluate('window.__checkCompactToolbar()');
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  console.log(await evaluate('window.__checkManagementAndDeletion()'));
} finally {
  socket?.close();
  if (browser.exitCode === null && browser.signalCode === null) {
    const exit = once(browser,'exit');
    browser.kill();
    await exit;
  }
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:250});
}
