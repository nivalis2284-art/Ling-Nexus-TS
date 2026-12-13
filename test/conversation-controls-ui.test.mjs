import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { build } from 'esbuild';

test('conversation controls, previews, overlays and scrolling work on desktop and mobile', async () => {
  const names = process.platform === 'win32' ? ['chrome.exe', 'msedge.exe'] : ['chromium', 'chromium-browser', 'google-chrome'];
  const candidates = [process.env.CHROME_PATH,
    ...(process.platform === 'win32' ? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'] : []),
    ...(process.env.PATH ?? '').split(delimiter).flatMap(directory => names.map(name => join(directory, name)))];
  const browser = candidates.find(candidate => candidate && existsSync(candidate));
  assert.ok(browser, 'Chrome, Chromium or Edge is required for this focused UI test');

  const fixture = String.raw`
    import * as React from 'react';
    import {createRoot} from 'react-dom/client';
    import {Conversation} from './src/frontend/conversation/index.tsx';
    import {ModelSelector} from './src/frontend/conversation/QuickModel.tsx';
    import {PendingCard, ToolTimeline} from './src/frontend/conversation/Timeline.tsx';
    import {AttachmentPreview, Handoff} from './src/frontend/conversation/Attachments.tsx';
    import {WorkPanel} from './src/frontend/context/work-panel.tsx';

    const root = createRoot(document.querySelector('#app'));
    const modelRoot = createRoot(document.querySelector('#model'));
    const extraRoot = createRoot(document.querySelector('#extra'));
    const owner = {kind:'owner', channelId:'test', at:1};
    const rows = Array.from({length:65}, (_, index) => ({id:String(index), role:index % 2 ? 'user' : 'assistant',
      text:'历史消息 ' + index + ' '.repeat(4), ...(index % 2 ? {source:owner} : {calls:[]})}));
    rows[63].text+=String.fromCharCode(96)+'代码'+String.fromCharCode(96);
    const run = {id:'main', scope:'main', title:'主交流', status:'idle', workspace:'C:/fixture',
      history:rows.slice(-6), historyStart:59, historyCount:65, historyVersion:7, compressedThrough:0, inbox:[], canUndo:false};
    const workRows=Array.from({length:30},(_,index)=>({id:String(index),role:'user',text:'工作记录 '+index,source:owner}));
    const work={...run,id:'work',scope:'work',title:'后台工作',history:workRows,historyStart:0,historyCount:workRows.length};
    const models = [
      {id:'m1', label:'模型一', model:'m1', capabilities:{effort:['low','high']}, effort:'low'},
      {id:'m2', label:'模型二', model:'m2', capabilities:{effort:['high']}}
    ];
    const state = {epoch:'fixture', seq:0, platform:'desktop', settings:{workspace:'C:/fixture', mainModelId:'m1'},
      models, providers:[], runs:[run,work], embeddings:[], projects:[], notifications:[], plugins:[], samples:[]};
    const calls = [], notices = [], confirmations = [];
    let confirmResult = true, finishHistory, finishInput, deferInput = false, activeWork, failModel = false, failInput = false, failQueue = false, showingWorkPanel = false, escaped = 0;
    window.__unhandledEscapes=()=>escaped;
    const notify = (message,kind) => notices.push({message,kind});
    const render = () => {
      const snapshot = {...state, settings:{...state.settings}, runs:[{...run, history:[...run.history]},{...work,history:[...work.history]}]};
      root.render(React.createElement(Conversation,{channel,state:snapshot,notify,reload,workId:activeWork,onArtifact(){}}));
      modelRoot.render(React.createElement(ModelSelector,{channel,state:snapshot,notify,reload,run:snapshot.runs[0]}));
      if(showingWorkPanel) extraRoot.render(React.createElement(WorkPanel,{channel,state:snapshot,notify,reload,workId:'work'}));
    };
    const reload = async () => render();
    const channel = {subscribe(){return ()=>{};}, async call(action,input){
      calls.push({action,input});
      if(action==='history.list') {
        const end=Math.min(input.before ?? rows.length,rows.length), start=Math.max(0,end-input.limit);
        return {messages:rows.slice(start,end),start,total:rows.length,version:run.historyVersion};
      }
      if(action==='history.delete' || action==='history.regenerate') return await new Promise(resolve=>{finishHistory=resolve;});
      if(action==='run.control') {
        const target=input.runId==='work'?work:run;
        if(input.action==='stop') {target.status='cancelled';target.canResume=true;}
        return {};
      }
      if(action==='run.queue.remove') {
        if(failQueue) throw Error('取消排队失败');
        const target=input.runId==='work'?work:run;
        target.inbox=target.inbox.filter(item=>item.id!==input.id);
        return {};
      }
      if(action==='conversation.model') {
        if(failModel) throw Error('模型保存失败');
        state.settings.mainModelId=input.modelId;
        state.settings.mainEffort=input.effort;
        return {};
      }
      if(action==='approval') return {};
      if(action==='input') {
        if(failInput) throw Error('发送失败');
        if(deferInput) await new Promise(resolve=>{finishInput=resolve;});
        rows.push({id:String(rows.length),role:'user',text:input.text,source:owner});
        run.historyStart=rows.length-6;run.historyCount=rows.length;run.history=rows.slice(-6);
        return {};
      }
      if(action==='attachment.get') return {name:'fixture.txt',mediaType:'text/plain',data:btoa('hello')};
      if(action==='plugin.action') return {title:'问候',text:'<img src=x onerror=alert(1)>',rows:[{label:'正文',value:input.args.text}]};
      if(action==='skills.list') return [{id:'test:skill',name:'技能示例',description:'可选技能',source:'workspace'}];
      throw Error('unexpected action '+action);
    }};
    window.confirm = text => {confirmations.push(text); return confirmResult;};
    window.addEventListener('keydown',event=>{if(event.key==='Escape' && !event.defaultPrevented) escaped++;});
    const assert=(condition,message)=>{if(!condition) throw Error(message);};
    const wait=async (check,message)=>{for(let i=0;i<200;i++){if(check())return;await new Promise(resolve=>setTimeout(resolve,10));}throw Error(typeof message==='function'?message():message);};
    const button=(parent,label)=>[...parent.querySelectorAll('button')].find(node=>node.getAttribute('aria-label')===label || node.textContent.trim()===label);
    const visibleButton=(parent,label)=>[...parent.querySelectorAll('button')].find(node=>(node.getAttribute('aria-label')===label || node.textContent.trim()===label) && node.getClientRects().length);
    const message=text=>[...document.querySelectorAll('.conversation-message')].find(node=>node.textContent.includes(text));
    const pressEscape=()=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
    const change=(node,value)=>{
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(node,value);
      node.dispatchEvent(new Event('input',{bubbles:true}));
    };
    const nextFrame=()=>new Promise(resolve=>setTimeout(resolve,30));
    function showExtra(request) {
      extraRoot.render(React.createElement(PendingCard,{channel,run:{...run,pending:request},notify,reload}));
    }

    async function exercise() {
      const expectedWidth=Number(new URLSearchParams(location.search).get('viewport').split(',')[0]);
      assert(expectedWidth>820 ? window.innerWidth>820 : window.innerWidth<=540,'requested viewport '+expectedWidth+' became '+window.innerWidth);
      document.querySelector('#result').textContent='conversation';
      render();
      await wait(()=>message('历史消息 64') && document.querySelector('.conversation-composer'),'initial conversation');
      document.querySelector('#result').textContent='initial';
      const scroller=document.querySelector('.conversation-scroll');
      const last=message('历史消息 64');
      const trigger=button(last,'显示消息操作'), actions=last.querySelector('.conversation-message-actions');
      assert(trigger && trigger.getAttribute('aria-expanded')==='false' && trigger.getAttribute('aria-controls')===actions.id,'missing accessible message trigger');
      assert(actions.hidden && getComputedStyle(actions).display==='none' && getComputedStyle(actions).pointerEvents==='none','hidden actions can receive pointer input');
      const userBubble=message('历史消息 63').querySelector('.conversation-message-text');
      const inlineCode=userBubble.querySelector('code');
      assert(getComputedStyle(userBubble).backgroundColor!==getComputedStyle(document.querySelector('.conversation-view')).backgroundColor &&
        getComputedStyle(inlineCode).backgroundColor!==getComputedStyle(userBubble).backgroundColor,'user bubble or inline code lacks contrast');
      const hiddenDelete=button(actions,'删除消息');
      trigger.focus(); hiddenDelete.focus();
      assert(document.activeElement===trigger,'hidden action can receive keyboard focus');
      trigger.click();
      await wait(()=>!actions.hidden,'message actions did not open');
      assert(button(last,'隐藏消息操作')?.getAttribute('aria-expanded')==='true','message trigger has wrong expanded state');
      button(last,'隐藏消息操作').click();
      await wait(()=>actions.hidden,'message actions did not close');
      document.querySelector('#result').textContent='actions';

      scroller.scrollTop=0; scroller.dispatchEvent(new Event('scroll'));
      const before=message('历史消息 59'), beforeTop=before.getBoundingClientRect().top;
      button(document,'加载更早消息').click();
      await wait(()=>message('历史消息 40'),'older history did not load');
      await nextFrame();
      document.querySelector('#result').textContent='history-loaded';
      assert(Math.abs(before.getBoundingClientRect().top-beforeTop)<3,'loading older history moved the reading anchor');
      const old=message('历史消息 40');
      button(old,'显示消息操作').click();
      await wait(()=>!old.querySelector('.conversation-message-actions').hidden,'older actions did not open');
      confirmResult=false;
      button(old,'重新生成').click();
      assert(confirmations.length===1 && confirmations[0].includes('之后') && !calls.some(call=>call.action==='history.regenerate'),'older regeneration did not request confirmation');
      confirmResult=true;
      button(old,'重新生成').click();
      button(old,'重新生成').click();
      button(last,'显示消息操作').click();
      button(last,'删除消息').click();
      await wait(()=>button(old,'重新生成').disabled,'history controls did not lock');
      assert(calls.filter(call=>call.action==='history.regenerate').length===1 && !calls.some(call=>call.action==='history.delete'),'history operation accepted a second click');
      assert(calls.find(call=>call.action==='history.regenerate').input.messageId==='40' && calls.find(call=>call.action==='history.regenerate').input.version===7,'older cache used the wrong history position');
      finishHistory({});
      await wait(()=>!button(old,'重新生成').disabled,'history controls stayed locked');
      const confirmationsBefore=confirmations.length;
      button(last,'重新生成').click();
      await wait(()=>calls.filter(call=>call.action==='history.regenerate').length===2,'latest regeneration was not sent');
      assert(confirmations.length===confirmationsBefore,'latest reply unnecessarily requested truncation confirmation');
      finishHistory({});
      await wait(()=>!button(last,'重新生成').disabled,'latest operation remained locked');
      document.querySelector('#result').textContent='history-mutated';

      run.status='running';run.thinkingStream='正在分析';render();
      await wait(()=>button(document,'正在思考'),'thinking did not start');
      assert(button(document,'正在思考').getAttribute('aria-expanded')==='true','live thinking did not open');
      run.stream='正文一';render();
      await wait(()=>button(document,'已思考')?.getAttribute('aria-expanded')==='false','first body delta did not collapse thinking');
      button(document,'已思考').click();
      run.stream+='正文二';render();
      await wait(()=>message('正文一正文二'),'later body delta missing');
      assert(button(document,'已思考').getAttribute('aria-expanded')==='true','later body delta collapsed thinking again');
      delete run.stream;delete run.thinkingStream;run.status='idle';render();
      await wait(()=>!button(document,'已思考'),'thinking did not reset');
      document.querySelector('#result').textContent='thinking';

      scroller.scrollTop=scroller.scrollHeight-scroller.clientHeight-48;
      scroller.dispatchEvent(new Event('scroll'));
      await wait(()=>button(document,'回到最新消息'),'upward scroll did not show return button');
      const readingTop=scroller.scrollTop;
      run.status='running';run.stream='新增流式正文';render();
      await wait(()=>message('新增流式正文'),'stream did not render');
      assert(Math.abs(scroller.scrollTop-readingTop)<3,'stream pulled the reader back to the bottom');
      button(document,'回到最新消息').click();
      await nextFrame();
      assert(scroller.scrollHeight-scroller.scrollTop-scroller.clientHeight<2,'return button did not scroll to latest');
      delete run.stream;run.status='idle';render();
      scroller.scrollTop=0;scroller.dispatchEvent(new Event('scroll'));
      await wait(()=>button(document,'回到最新消息'),'manual scroll position was not saved');
      let input=document.querySelector('textarea[aria-label="消息"]');
      change(input,'新消息');
      await wait(()=>!button(document,'发送').disabled,'send did not become available');
      button(document,'发送').click();
      await wait(()=>message('新消息'),'sent message did not enter history');
      await nextFrame();
      assert(scroller.scrollHeight-scroller.scrollTop-scroller.clientHeight<2,'sending from older history did not follow the new message');
      scroller.scrollTop=0;scroller.dispatchEvent(new Event('scroll'));
      await wait(()=>button(document,'回到最新消息'),'scroll position missing before switching work');
      deferInput=true;change(input,'切换工作时发送');
      await wait(()=>!button(document,'发送').disabled,'delayed send did not become available');
      button(document,'发送').click();
      await wait(()=>finishInput,'delayed send did not start');
      activeWork='work';render();
      await wait(()=>message('工作记录 29'),'work did not open during send');
      scroller.scrollTop=0;scroller.dispatchEvent(new Event('scroll'));
      await wait(()=>button(document,'回到最新消息'),'work scroll position was not saved');
      finishInput();deferInput=false;
      await wait(()=>run.history.at(-1)?.text==='切换工作时发送','delayed send did not finish');
      await nextFrame();
      assert(scroller.scrollTop<10,'a send from another conversation moved the current work');
      activeWork=undefined;render();
      await wait(()=>message('切换工作时发送'),'original conversation did not restore the sent message');
      await nextFrame();
      assert(scroller.scrollHeight-scroller.scrollTop-scroller.clientHeight<2,'original conversation did not follow its delayed send');
      input=document.querySelector('textarea[aria-label="消息"]');
      scroller.scrollTop=0;scroller.dispatchEvent(new Event('scroll'));
      await wait(()=>button(document,'回到最新消息'),'scroll position missing before failed send');
      failInput=true;change(input,'发送失败');
      await wait(()=>!button(document,'发送').disabled,'failed-send fixture did not enable send');
      button(document,'发送').click();
      await wait(()=>notices.some(item=>item.message==='发送失败'),'failed send did not report the error');
      assert(scroller.scrollTop<10 && input.value==='发送失败','failed send moved the reader or lost the draft');
      failInput=false;
      state.plugins=[{enabled:true,available:true,manifest:{id:'demo',name:'示范',commands:[{name:'hello',description:'显示卡片',action:'show'}],
        actions:[{name:'show',readOnly:true}]}}];render();await nextFrame();
      change(input,'/hel');
      await wait(()=>document.querySelector('[role=option]')?.textContent.includes('/hello'),'plugin shortcut missing');
      document.querySelector('[role=option]').click();
      await wait(()=>input.value==='/hello ','command not inserted');
      change(input,'/hello 朋友');await nextFrame();button(document,'发送').click();
      await wait(()=>document.querySelector('.plugin-result')?.textContent.includes('朋友'),'plugin card missing');
      const card=document.querySelector('.plugin-result');
      assert(card.textContent.includes('<img')&&!card.querySelector('img')&&calls.findLast(call=>call.action==='plugin.action').input.id==='demo','plugin card did not isolate markup');
      button(document,'关闭卡片').click();
      change(input,'/技能');
      await wait(()=>document.querySelector('.conversation-shortcuts [role=option]'),'skill picker did not open');
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));
      await wait(()=>document.querySelector('.conversation-shortcuts [aria-selected=true]'),'keyboard highlight is missing');
      const shortcut=document.querySelector('.conversation-shortcuts');
      assert(getComputedStyle(shortcut.querySelector('[aria-selected=true]')).backgroundColor!==getComputedStyle(shortcut).backgroundColor,'skill keyboard highlight lacks contrast');
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
      document.querySelector('#result').textContent='scroll';

      run.status='running';run.turnId='turn-a';run.canResume=false;render();
      await wait(()=>button(document,'调整当前任务') && button(document,'本轮结束后发送'),'active turn choices missing');
      change(input,'');await nextFrame();
      assert(button(document,'调整当前任务').disabled && button(document,'本轮结束后发送').disabled && button(document,'停止'),'empty active turn lost its stop control');
      const delivery=document.querySelector('.conversation-delivery');
      assert([...delivery.querySelectorAll('button')].every(node=>node.getBoundingClientRect().right<=delivery.getBoundingClientRect().right+1),'delivery controls overflow the composer');
      assert(document.documentElement.scrollWidth<=window.innerWidth,'active turn controls overflow the viewport');
      change(input,'改变方向');failInput=true;
      await wait(()=>!button(document,'调整当前任务').disabled,'steering did not become available');
      const inputCalls=()=>calls.filter(call=>call.action==='input');
      button(document,'调整当前任务').click();
      await wait(()=>inputCalls().at(-1)?.input.delivery==='steer' && notices.at(-1)?.message==='发送失败','failed steering was not reported');
      const failedSteer=inputCalls().at(-1).input;
      assert(failedSteer.expectedTurnId==='turn-a' && input.value==='改变方向','failed steering lost its turn binding or draft');
      await wait(()=>!button(document,'调整当前任务').disabled,'failed steering remained busy');
      failInput=false;deferInput=true;finishInput=undefined;
      button(document,'调整当前任务').click();
      await wait(()=>finishInput,'steering retry did not start');
      assert(inputCalls().at(-1).input.requestId===failedSteer.requestId,'identical steering retry changed its request id');
      run.turnId='turn-b';render();await nextFrame();
      change(input,'发送期间继续编辑');finishInput();deferInput=false;
      await wait(()=>!button(document,'本轮结束后发送').disabled && input.value==='发送期间继续编辑','steering completion lost a newer draft');
      assert(inputCalls().at(-1).input.expectedTurnId==='turn-a','steering did not retain the turn captured at submission');
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
      await wait(()=>inputCalls().at(-1).input.text==='发送期间继续编辑','keyboard submission did not send');
      assert(inputCalls().at(-1).input.delivery==='after_turn' && !('expectedTurnId' in inputCalls().at(-1).input),'keyboard submission did not default to after-turn delivery');
      await wait(()=>input.value==='' && !button(document,'停止').disabled,'keyboard submission did not finish');
      change(input,'显式排队');await wait(()=>!button(document,'本轮结束后发送').disabled,'after-turn action did not enable');
      button(document,'本轮结束后发送').click();
      await wait(()=>inputCalls().at(-1).input.text==='显式排队','explicit after-turn submission did not send');
      assert(inputCalls().at(-1).input.delivery==='after_turn','explicit after-turn action used the wrong delivery');
      await wait(()=>input.value==='','explicit after-turn submission did not finish');

      run.approvedTool={id:'accepted',name:'write',phase:'approved'};
      run.pending={id:'accepted',kind:'approval',name:'write',scope:'main',workspace:'C:/fixture',at:1,args:{path:'stale.txt'}};
      work.approvedTool={id:'work-accepted',name:'shell',phase:'approved'};render();
      await wait(()=>document.querySelectorAll('#app .conversation-approved').length===2,'approved operations were not visible');
      assert([...document.querySelectorAll('#app .conversation-approved')].some(node=>node.textContent.includes('已批准，等待执行 写入') && node.textContent.includes('主交流')) &&
        [...document.querySelectorAll('#app .conversation-approved')].some(node=>node.textContent.includes('已批准，等待执行 执行命令') && node.textContent.includes('后台工作')),'approved status did not identify its run');
      assert(!document.querySelector('#app [aria-label="需要你的批准"]'),'stale pending approval was shown over the authoritative approved state');
      run.approvedTool={...run.approvedTool,phase:'executing'};render();
      await wait(()=>document.querySelector('#app .conversation-approved[role=status]')?.textContent.includes('已批准，正在执行 写入'),'executing approval was not announced');
      delete run.pending;delete run.approvedTool;delete work.approvedTool;delete run.turnId;render();
      await wait(()=>!button(document,'调整当前任务') && button(document,'停止'),'legacy active run did not return to normal controls');

      run.status='paused';run.canResume=false;render();
      await nextFrame();
      assert(!button(document.querySelector('#app'),'继续交流'),'non-resumable main run offered continue');
      delete run.canResume;render();await nextFrame();
      assert(!button(document.querySelector('#app'),'继续交流'),'legacy main run offered unverified continue');
      run.status='running';run.canResume=false;
      run.inbox=[{id:'q1',role:'user',text:'排队一',source:owner,delivery:'steer'},{id:'q2',role:'user',text:'排队二',source:owner,delivery:'after_turn'},
        {role:'user',text:'旧版排队',source:owner},{id:'system',role:'event',text:'系统排队',source:{kind:'system'}}];
      render();
      await wait(()=>message('排队一') && button(document.querySelector('#app'),'停止'),'queued input did not render');
      const queueItem=text=>message(text).parentElement;
      assert(queueItem('排队一').textContent.includes('停止后保留'),'queue did not explain that stop preserves messages');
      assert(queueItem('排队一').textContent.includes('将调整当前任务') && queueItem('排队二').textContent.includes('本轮结束后发送'),'queue delivery labels were lost');
      assert(!queueItem('系统排队').textContent.includes('停止后保留'),'system queue was incorrectly described as preserved');
      assert(!button(queueItem('旧版排队'),'取消排队') && !button(queueItem('系统排队'),'取消排队'),'queue offered removal without an owner ID');
      button(document.querySelector('#app'),'停止').click();
      await wait(()=>button(document.querySelector('#app'),'继续交流'),'stopped run was not offered continue');
      assert(run.inbox.length===4 && message('排队一') && calls.some(call=>call.action==='run.control' && call.input.runId==='main' && call.input.action==='stop'),'stop lost queued messages');
      failQueue=true;button(queueItem('排队一'),'取消排队').click();
      await wait(()=>notices.some(item=>item.message==='取消排队失败'),'queue removal failure was not reported');
      await wait(()=>!button(queueItem('排队一'),'取消排队').disabled,'queue removal stayed disabled after failure');
      assert(message('排队一'),'failed queue removal hid the message');
      failQueue=false;button(queueItem('排队一'),'取消排队').click();
      await wait(()=>!message('排队一'),'queue removal did not refresh the conversation');
      assert(message('排队二') && calls.some(call=>call.action==='run.queue.remove' && call.input.runId==='main' && call.input.id==='q1'),'queue removal targeted the wrong item');

      run.uncertainOutcome=true;render();await nextFrame();
      const mainResumes=()=>calls.filter(call=>call.action==='run.control' && call.input.runId==='main' && call.input.action==='resume');
      confirmResult=false;button(document.querySelector('#app'),'继续交流').click();
      assert(mainResumes().length===0 && confirmations.at(-1).includes('核实'),'main resume did not require verification');
      confirmResult=true;button(document.querySelector('#app'),'继续交流').click();
      await wait(()=>mainResumes().length===1,'confirmed main resume was not sent');
      assert(mainResumes()[0].input.acknowledgeUnknown===true,'confirmed main resume omitted acknowledgement');
      await wait(()=>!button(document.querySelector('#app'),'继续交流').disabled,'main resume stayed busy');
      run.uncertainOutcome=false;render();await nextFrame();
      const confirmsBeforeNormal=confirmations.length;
      button(document.querySelector('#app'),'继续交流').click();
      await wait(()=>mainResumes().length===2,'ordinary main resume was not sent');
      assert(!('acknowledgeUnknown' in mainResumes()[1].input) && confirmations.length===confirmsBeforeNormal,'ordinary main resume requested an acknowledgement');

      const savedHistory={history:run.history,historyStart:run.historyStart,historyCount:run.historyCount,historyVersion:run.historyVersion};
      Object.assign(run,{status:'paused',history:[{id:'partial',role:'assistant',text:'中断回复正文',thinking:'中断思考',incomplete:true}],
        historyStart:0,historyCount:1,historyVersion:8,interruptedOutput:{text:'中断回复正文',thinking:'中断思考'}});
      delete run.canResume;render();
      await wait(()=>message('中断回复正文'),'incomplete history missing');
      assert(message('中断回复正文').textContent.includes('回复未完成。') && !document.querySelector('#app').textContent.includes('中断前的输出'),'legacy interrupted output was duplicated or falsely promised continuation');
      run.interruptedOutput={text:'中断回复正文',thinking:'不同的思考'};render();
      await wait(()=>document.querySelector('#app').textContent.includes('中断前的输出'),'distinct interrupted output was suppressed');
      Object.assign(run,savedHistory);delete run.interruptedOutput;run.status='idle';run.inbox=[];render();

      activeWork='work';showingWorkPanel=true;work.status='paused';work.canResume=false;
      work.inbox=[{id:'wq',role:'user',text:'工作排队',source:owner}];render();
      await wait(()=>message('工作排队') && document.querySelector('#extra .context-panel'),'work controls did not render');
      assert(!button(document.querySelector('#app'),'继续工作') && !button(document.querySelector('#extra'),'继续'),'non-resumable work offered continue');
      work.canResume=true;work.uncertainOutcome=true;render();
      await wait(()=>button(document.querySelector('#app'),'继续工作') && button(document.querySelector('#extra'),'继续'),'resumable work did not offer continue');
      const workResumes=()=>calls.filter(call=>call.action==='run.control' && call.input.runId==='work' && call.input.action==='resume');
      confirmResult=false;button(document.querySelector('#app'),'继续工作').click();button(document.querySelector('#extra'),'继续').click();
      assert(workResumes().length===0 && confirmations.at(-1).includes('核实'),'work resume bypassed verification');
      confirmResult=true;button(document.querySelector('#app'),'继续工作').click();
      await wait(()=>workResumes().length===1,'work composer did not resume');
      assert(workResumes()[0].input.acknowledgeUnknown===true,'work composer omitted acknowledgement');
      button(document.querySelector('#extra'),'继续').click();
      await wait(()=>workResumes().length===2,'work panel did not resume');
      assert(workResumes()[1].input.acknowledgeUnknown===true,'work panel omitted acknowledgement');
      await wait(()=>!button(document.querySelector('#extra'),'继续').disabled,'work panel stayed busy');
      work.uncertainOutcome=false;render();await nextFrame();
      const workConfirms=confirmations.length;
      button(document.querySelector('#extra'),'继续').click();
      await wait(()=>workResumes().length===3,'ordinary work resume was not sent');
      assert(!('acknowledgeUnknown' in workResumes()[2].input) && confirmations.length===workConfirms,'ordinary work resume requested acknowledgement');
      await wait(()=>!button(document.querySelector('#extra'),'停止工作').disabled,'work control stayed busy');
      button(document.querySelector('#extra'),'停止工作').click();
      await wait(()=>notices.some(item=>item.message==='工作已停止，你的排队消息会保留。'),'work stop did not explain queue preservation');
      assert(message('工作排队') && work.inbox.length===1,'work stop hid queued input');
      button(queueItem('工作排队'),'取消排队').click();
      await wait(()=>!message('工作排队'),'work queue removal did not refresh');
      assert(calls.some(call=>call.action==='run.queue.remove' && call.input.runId==='work' && call.input.id==='wq'),'work queue removal used the wrong run');
      showingWorkPanel=false;extraRoot.render(null);activeWork=undefined;work.status='idle';delete work.canResume;delete work.uncertainOutcome;render();
      await wait(()=>message('切换工作时发送'),'main conversation did not restore after recovery checks');

      extraRoot.render(React.createElement(ToolTimeline,{channel,runId:'main',calls:[
        {id:'unknown',name:'write',args:{path:'未知文件'}},{id:'background',name:'shell',args:{command:'后台命令',background:true}},
        {id:'failure',name:'write',args:{path:'失败文件'}},{id:'success',name:'read',args:{path:'成功文件'}}],results:[
        {id:'unknown',error:true,outcome:'unknown',content:'具体中断信息'},
        {id:'background',outcome:'unknown',content:'后台状态未知'},
        {id:'failure',error:true,content:'普通错误'}, {id:'success',content:'普通结果'}]}));
      await wait(()=>document.querySelectorAll('#extra .conversation-tool').length===4,'tool outcomes did not render');
      const toolSteps=[...document.querySelectorAll('#extra .conversation-tool')];
      assert(toolSteps[0].querySelector('button').textContent.includes('结果未知') && toolSteps[0].querySelector('button').getAttribute('aria-label').includes('结果未知'),'unknown outcome is not visible and accessible');
      assert(toolSteps[1].textContent.includes('结果未知') && !toolSteps[1].querySelector('[aria-label="后台进程已启动"]'),'unknown background outcome appeared started');
      toolSteps.forEach(step=>step.querySelector('button').click());await nextFrame();
      assert(toolSteps[0].querySelector('.conversation-tool-body').textContent.includes('结果未知') && toolSteps[0].textContent.includes('具体中断信息'),'unknown outcome hid the explicit error text');
      assert(toolSteps[2].textContent.includes('执行失败') && toolSteps[2].textContent.includes('普通错误') && toolSteps[3].textContent.includes('普通结果'),'ordinary tool outcomes changed');

      const approvalStates=[['completed','审批后执行完成'],['failed','审批后执行失败'],['expired','批准已失效'],
        ['declined','审批已拒绝'],['cancelled','审批已取消'],['unknown','审批后结果未知']];
      extraRoot.render(React.createElement(ToolTimeline,{channel,runId:'main',
        calls:approvalStates.map(([status])=>({id:status,name:'write',args:{path:status}})),
        results:approvalStates.map(([status])=>({id:status,content:'结果',approval:{id:'approval-'+status,status,...(status==='completed'?{superseded:['old-1','old-2']}:{})}}))}));
      await wait(()=>document.querySelectorAll('#extra .conversation-tool').length===approvalStates.length,'approval outcomes did not render');
      const approvalSteps=[...document.querySelectorAll('#extra .conversation-tool')];
      approvalStates.forEach(([,label],index)=>assert(approvalSteps[index].textContent.includes(label) && approvalSteps[index].querySelector('button').getAttribute('aria-label').includes(label),'approval outcome not visible and accessible: '+label));
      approvalSteps[0].querySelector('button').click();await nextFrame();
      assert(approvalSteps[0].textContent.includes('approval-completed') && approvalSteps[0].textContent.includes('old-1、old-2'),'approval lineage missing from tool details');

      const request={id:'diff',kind:'approval',name:'write',scope:'main',workspace:'C:/fixture',at:1,
        args:{path:'test.txt',content:'开头\n保持\n新内容\n上下文\n结尾\n'},
        writePreview:{text:'开头\n保持\n旧内容\n上下文\n结尾\n',truncated:false}};
      showExtra({...request,id:'renewed',reason:'文件在批准后发生变化，原批准已失效。',rememberScope:{kind:'directories',directories:['src/','docs/','']}});
      await wait(()=>document.querySelector('#extra').textContent.includes('原批准已失效'),'reapproval reason missing');
      let approvalCard=document.querySelector('#extra [aria-label="需要你的批准"]');
      assert(approvalCard.textContent.includes('src/') && approvalCard.textContent.includes('docs/') && approvalCard.textContent.includes('工作区根目录') && approvalCard.textContent.includes('C:/fixture') && approvalCard.textContent.includes('存在期间') && approvalCard.textContent.includes('权限规则或模式变更、宿主重启后失效'),'directory scope, workspace or lifetime missing');
      assert(button(approvalCard,'批准本次').classList.contains('primary') && !button(approvalCard,'记住范围并批准').classList.contains('primary'),'remember action is more prominent than one-time approval');
      assert(approvalCard.querySelector('.conversation-remember-scope').scrollWidth<=approvalCard.querySelector('.conversation-remember-scope').clientWidth,'remember scope overflowed its card');
      button(approvalCard,'批准本次').click();
      await wait(()=>calls.some(call=>call.action==='approval' && call.input.id==='renewed' && call.input.allow===true && !call.input.remember),'one-time approval lost its request id');
      await wait(()=>!button(approvalCard,'批准本次').disabled,'approval stayed busy');
      showExtra({...request,id:'shell-scope',rememberScope:{kind:'shell',prefix:['git','commit'],cwd:'folder with spaces'}});
      await wait(()=>document.querySelector('#extra').textContent.includes('folder with spaces'),'shell scope missing');
      approvalCard=document.querySelector('#extra [aria-label="需要你的批准"]');
      assert(approvalCard.textContent.includes('["git","commit"]') && approvalCard.textContent.includes('按词匹配'),'shell prefix was not displayed exactly');
      button(approvalCard,'记住范围并批准').click();
      await wait(()=>calls.some(call=>call.action==='approval' && call.input.id==='shell-scope' && call.input.remember===true),'remembered approval lost its request id or scope choice');
      await wait(()=>!button(approvalCard,'批准本次').disabled,'remembered approval stayed busy');
      showExtra({...request,id:'exact-scope',rememberScope:{kind:'exact'}});
      await wait(()=>document.querySelector('#extra').textContent.includes('完全相同的参数'),'exact approval scope missing');
      showExtra({...request,id:'missing-scope'});
      await wait(()=>document.querySelector('#extra').textContent.includes('记住范围未提供'),'missing approval scope was not explained');
      assert(button(document.querySelector('#extra'),'记住范围并批准').disabled && !button(document.querySelector('#extra'),'批准本次').disabled,'unknown scope allowed a remembered approval or blocked a one-time approval');
      showExtra({...request,id:'no-remember',canRemember:false});
      await wait(()=>!button(document.querySelector('#extra'),'记住范围并批准'),'non-rememberable approval offered remember');
      document.querySelector('#result').textContent='diff';showExtra(request);
      await wait(()=>document.querySelector('.conversation-diff'),'diff preview missing');
      let diff=document.querySelector('.conversation-diff');
      assert([...diff.querySelectorAll('.removed')].map(node=>node.textContent.trim()).join('|')==='− 旧内容','diff marked unchanged old lines as removed');
      assert([...diff.querySelectorAll('.added')].map(node=>node.textContent.trim()).join('|')==='+ 新内容','diff marked unchanged new lines as added');
      assert(diff.textContent.includes('保持') && diff.textContent.includes('上下文'),'diff lost nearby context');
      assert(![...diff.querySelectorAll('.added, .removed')].some(node=>node.textContent.includes('保持')),'unchanged lines were colored as changes');
      const many=Array.from({length:25},(_,i)=>'原行'+i);
      const changed=[...many];changed[3]='改动甲';changed[21]='改动乙';
      showExtra({...request,args:{...request.args,content:changed.join('\n')},writePreview:{text:many.join('\n'),truncated:true}});
      await wait(()=>document.querySelector('.conversation-diff')?.textContent.includes('改动乙'),'separated changes missing');
      diff=document.querySelector('.conversation-diff');
      assert(diff.querySelector('.omitted') && document.querySelector('#extra').textContent.includes('原文件预览已截断'),'diff did not explain omitted context or truncated input');
      assert(diff.querySelectorAll('.added').length===2 && diff.querySelectorAll('.removed').length===2,'separated changes were not line based');
      showExtra({...request,args:{...request.args,content:'首行\n未读取的原文件内容\n'},writePreview:{text:'首行\n未读取',truncated:true}});
      await wait(()=>document.querySelector('#extra').textContent.includes('已读取的完整行没有变化'),'truncated old preview marked the unseen remainder as additions');
      assert(!document.querySelector('.conversation-diff .added'),'unread old content was shown as an addition');
      showExtra({...request,args:{...request.args,content:'无换行'},writePreview:{text:'无换行\n',truncated:false}});
      await wait(()=>document.querySelector('.conversation-diff')?.textContent.includes('文件末尾无换行'),'newline-only change was lost');
      showExtra({...request,args:{...request.args,content:'x'.repeat(500)},writePreview:undefined});
      await wait(()=>document.querySelector('.conversation-diff')?.textContent.includes('本行省略 100 字'),'long line was not clipped');
      showExtra({...request,args:{...request.args,content:Array.from({length:180},(_,i)=>'新增'+i).join('\n')},writePreview:undefined});
      await wait(()=>document.querySelector('#extra').textContent.includes('还有 20 行未显示'),'long diff was not clipped');
      const common=Array.from({length:150},(_,i)=>'共同'+i);
      const longOld=[...common,...Array.from({length:300},(_,i)=>'旧行'+i)].join('\n');
      const longNew=[...common,...Array.from({length:300},(_,i)=>'新行'+i)].join('\n');
      showExtra({...request,args:{...request.args,content:longNew},writePreview:{text:longOld,truncated:true}});
      await wait(()=>document.querySelector('#extra').textContent.includes('首处变化后的各 120 行'),'large diff did not explain comparison clipping');
      assert(document.querySelector('.conversation-diff .removed')?.textContent.includes('旧行0') &&
        document.querySelector('.conversation-diff .added')?.textContent.includes('新行0'),'large diff skipped the first change after a long common prefix');
      button(document.querySelector('#extra'),'展开完整 Diff').click();
      await wait(()=>document.querySelector('.conversation-diff .added:last-child')?.textContent.includes('新行299'),'expanded clipped diff lost the last new line');
      assert(document.querySelector('.conversation-diff').textContent.includes('旧行298')
        && document.querySelectorAll('.conversation-diff .added').length === 450,'expanded clipped diff lost old or new content');
      extraRoot.render(React.createElement(ToolTimeline,{calls:[{id:'q',name:'ask_owner',args:{question:'选择哪个方案'}}],results:[]}));
      await wait(()=>button(document.querySelector('#extra'),'向你提问 选择哪个方案'),'ask_owner was not translated or named');

      document.querySelector('#result').textContent='model';
      const modelTrigger=window.innerWidth<=820 ? button(document.querySelector('#model'),'选择模型和思考强度') : visibleButton(document.querySelector('#app'),'选择模型和思考强度');
      modelTrigger.focus();modelTrigger.click();
      await wait(()=>document.querySelector('.conversation-model-panel:modal'),'model dialog did not open in the modal layer');
      let dialog=document.querySelector('.conversation-model-panel');
      assert(dialog.contains(document.activeElement),'model dialog did not take focus');
      assert(dialog.getBoundingClientRect().bottom<=document.querySelector('.conversation-composer').getBoundingClientRect().top+1,'model dialog covers the composer');
      assert(button(dialog,'模型一').getAttribute('aria-pressed')==='true' && button(dialog,'模型二').getAttribute('aria-pressed')==='false','current model is not announced');
      button(dialog,'高').click();
      await wait(()=>state.settings.mainEffort==='high' && document.querySelector('.conversation-model-panel:modal') && !button(dialog,'模型二').disabled,'effort selection did not finish in the open dialog');
      await nextFrame();
      button(dialog,'模型二').click();
      await wait(()=>!document.querySelector('.conversation-model-panel') && state.settings.mainModelId==='m2',()=> 'successful model choice did not close '+JSON.stringify({selected:state.settings.mainModelId,open:!!document.querySelector('.conversation-model-panel'),calls:calls.filter(call=>call.action==='conversation.model')}));
      assert(document.activeElement===modelTrigger,'model trigger did not regain focus');
      modelTrigger.click();
      await wait(()=>document.querySelector('.conversation-model-panel:modal'),'model dialog did not reopen after model change');
      failModel=true;dialog=document.querySelector('.conversation-model-panel');button(dialog,'模型一').click();
      await wait(()=>notices.some(item=>item.message==='模型保存失败'),'model failure was not reported');
      assert(document.querySelector('.conversation-model-panel:modal'),'failed model choice closed the dialog');
      failModel=false;pressEscape();
      await wait(()=>!document.querySelector('.conversation-model-panel'),'Escape did not close model dialog');
      assert(escaped===0 && document.activeElement===modelTrigger,'model Escape escaped the dialog or lost focus');
      modelTrigger.click();await wait(()=>document.querySelector('.conversation-model-panel:modal'),'model dialog did not reopen');
      dialog=document.querySelector('.conversation-model-panel');
      dialog.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:0,clientY:0}));
      await wait(()=>!document.querySelector('.conversation-model-panel'),'outside click did not dismiss model dialog');

      document.querySelector('#result').textContent='attachment';
      const attachmentTrigger=document.querySelector('#attachment-trigger');attachmentTrigger.focus();
      const closePreview=()=>extraRoot.render(null);
      extraRoot.render(React.createElement(AttachmentPreview,{file:{name:'fixture.txt',mediaType:'text/plain',data:btoa('hello')},platform:'desktop',channel,notify,onClose:closePreview}));
      await wait(()=>document.querySelector('.conversation-modal:modal'),'attachment preview did not enter modal layer');
      dialog=document.querySelector('.conversation-modal');
      assert(dialog.contains(document.activeElement) && dialog.textContent.includes('hello'),'attachment preview did not take focus or display text');
      pressEscape();
      await wait(()=>!document.querySelector('.conversation-modal'),'Escape did not close attachment preview');
      assert(escaped===0 && document.activeElement===attachmentTrigger,'attachment Escape escaped the dialog or lost focus');
      extraRoot.render(React.createElement(AttachmentPreview,{file:{name:'fixture.txt',mediaType:'text/plain',data:btoa('hello')},platform:'desktop',channel,notify,onClose:closePreview}));
      await wait(()=>document.querySelector('.conversation-modal:modal'),'attachment preview did not reopen');
      dialog=document.querySelector('.conversation-modal');
      dialog.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:0,clientY:0}));
      await wait(()=>!document.querySelector('.conversation-modal'),'outside click did not close attachment preview');
      attachmentTrigger.focus();
      extraRoot.render(React.createElement(Handoff,{attachments:[{id:'file',name:'fixture.txt'}],state,channel,notify,reload,onClose:closePreview,onComplete(){},onNewWork(){}}));
      await wait(()=>document.querySelector('.conversation-modal:modal')?.getAttribute('aria-label')==='转交附件','handoff did not enter the modal layer');
      assert(document.querySelector('.conversation-modal').contains(document.activeElement),'handoff did not take focus');
      pressEscape();
      await wait(()=>!document.querySelector('.conversation-modal'),'Escape did not close handoff');
      assert(escaped===0 && document.activeElement===attachmentTrigger,'handoff Escape escaped the dialog or lost focus');
    }
    exercise().then(()=>{document.querySelector('#result').textContent='PASS';},error=>{document.querySelector('#result').textContent='FAIL: '+(error.stack||error);});
  `;
  const result = await build({stdin:{contents:fixture,resolveDir:process.cwd(),sourcefile:'conversation-controls-fixture.tsx',loader:'tsx'},
    bundle:true,platform:'browser',target:'es2022',write:false,format:'iife',loader:{'.css':'empty'},logLevel:'silent'});
  const styles = ['src/web/style.css','src/frontend/conversation/conversation.css'].map(path=>readFileSync(path,'utf8')).join('\n');
  const temporary = mkdtempSync(join(tmpdir(), 'nexus-conversation-controls-'));
  const script = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${styles}\nhtml,body{height:100%} #model{height:52px} #app{height:calc(100dvh - 52px);display:flex} #extra{position:absolute;left:0;top:0;z-index:1;width:300px} #extra:empty{display:none}</style><div id="model"></div><main id="app"></main><div id="extra"></div><button id="attachment-trigger">附件</button><pre id="result">PENDING</pre><script>${script}</script>`;
  const server = createServer((_request,response)=>response.writeHead(200,{'content-type':'text/html;charset=utf-8'}).end(html));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const chrome = spawn(browser,['--headless=new','--disable-gpu','--no-sandbox','--disable-background-networking','--no-first-run',
    '--remote-debugging-port=0',`--user-data-dir=${join(temporary,'profile')}`,'about:blank'],{stdio:['ignore','ignore','pipe']});
  let socket;
  try {
    const port = await new Promise((resolve,reject)=>{
      let stderr='';
      const timeout=setTimeout(()=>reject(Error(`Chrome startup timed out: ${stderr}`)),10000);
      chrome.once('error',error=>{clearTimeout(timeout);reject(error);});
      chrome.stderr.on('data',chunk=>{
        stderr+=chunk;
        const match=stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
        if(match){clearTimeout(timeout);resolve(Number(match[1]));}
      });
    });
    const [target] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await once(socket,'open');
    let id=0;
    const pending=new Map();
    socket.onmessage=event=>{
      const message=JSON.parse(event.data);
      const finish=pending.get(message.id);
      if(finish){pending.delete(message.id);finish(message);}
    };
    const send=(method,params={})=>new Promise((resolve,reject)=>{
      const next=++id;
      const timeout=setTimeout(()=>{pending.delete(next);reject(Error(`Chrome timed out: ${method}`));},20000);
      pending.set(next,message=>{clearTimeout(timeout);if(message.error)reject(Error(message.error.message));else resolve(message.result);});
      socket.send(JSON.stringify({id:next,method,params}));
    });
    for (const [width,height] of [[1440,900],[390,844]]) {
      await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<500});
      await send('Emulation.setTouchEmulationEnabled',{enabled:width<500,maxTouchPoints:1});
      await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:width<500 ? 'dark' : 'light'}]});
      await send('Page.navigate',{url:`http://127.0.0.1:${server.address().port}/?viewport=${width},${height}`});
      const outcome=await send('Runtime.evaluate',{expression:`new Promise(resolve=>{const deadline=Date.now()+15000;const poll=()=>{const result=document.querySelector('#result')?.textContent;if(result==='PASS'||result?.startsWith('FAIL:')||Date.now()>deadline)resolve(result??'fixture did not load');else setTimeout(poll,20);};poll();})`,awaitPromise:true,returnByValue:true});
      assert.equal(outcome.result.value,'PASS',`${width}x${height}: ${outcome.result.value}`);
      const evaluate=async expression=>(await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true})).result.value;
      const waitUi=expression=>evaluate(`new Promise(resolve=>{const deadline=Date.now()+2000;const poll=()=>{if(${expression})resolve(true);else if(Date.now()>deadline)resolve(false);else setTimeout(poll,10);};poll();})`);
      const key=async (name,code)=>{
        await send('Input.dispatchKeyEvent',{type:'keyDown',key:name,code,windowsVirtualKeyCode:name==='Enter'?13:name==='Escape'?27:9});
        if(name==='Enter') await send('Input.dispatchKeyEvent',{type:'char',key:name,code,text:'\r',unmodifiedText:'\r',windowsVirtualKeyCode:13});
        await send('Input.dispatchKeyEvent',{type:'keyUp',key:name,code,windowsVirtualKeyCode:name==='Enter'?13:name==='Escape'?27:9});
      };
      await evaluate(`document.querySelector('.conversation-message-reveal[aria-expanded="false"]').focus()`);
      const firstTrigger=await evaluate(`document.activeElement.getAttribute('aria-controls')`);
      await key('Tab','Tab');
      assert.equal(await evaluate(`!!document.activeElement.closest('#'+CSS.escape(${JSON.stringify(firstTrigger)}))`),false,'Tab entered hidden actions');
      await evaluate(`document.querySelector('[aria-controls="'+${JSON.stringify(firstTrigger)}+'"]').focus()`);
      assert.equal(await evaluate(`document.activeElement.getAttribute('aria-controls')`),firstTrigger,'could not focus message action trigger');
      await key('Enter','Enter');
      assert.equal(await waitUi(`!document.getElementById(${JSON.stringify(firstTrigger)}).hidden`),true,`keyboard did not reveal message actions: ${await evaluate(`document.activeElement.outerHTML`)}`);
      await key('Tab','Tab');
      assert.equal(await evaluate(`!!document.activeElement.closest('#'+CSS.escape(${JSON.stringify(firstTrigger)}))`),true,'Tab did not enter the revealed actions');

      const modelSelector=width<500 ? '#model .conversation-model-trigger' : '#app .conversation-model-trigger';
      await evaluate(`document.querySelector(${JSON.stringify(modelSelector)}).focus()`);
      await key('Enter','Enter');
      assert.equal(await waitUi(`!!document.querySelector('.conversation-model-panel:modal')`),true,'keyboard did not open the model dialog');
      await key('Escape','Escape');
      assert.equal(await waitUi(`!document.querySelector('.conversation-model-panel') && document.activeElement===document.querySelector(${JSON.stringify(modelSelector)}) && window.__unhandledEscapes()===0`),true,'keyboard Escape escaped the modal or lost focus');
      const point=await evaluate(`(()=>{const rect=document.querySelector(${JSON.stringify(modelSelector)}).getBoundingClientRect();return {x:rect.x+rect.width/2,y:rect.y+rect.height/2};})()`);
      const clickPoint=async ({x,y})=>{
        if(width<500){
          await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
          await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
        } else {
          await send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
          await send('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',clickCount:1});
          await send('Input.dispatchMouseEvent',{type:'mouseReleased',x,y,button:'left',clickCount:1});
        }
      };
      await clickPoint(point);
      assert.equal(await waitUi(`!!document.querySelector('.conversation-model-panel:modal')`),true,'pointer did not open the model dialog');
      await clickPoint({x:2,y:2});
      assert.equal(await waitUi(`!document.querySelector('.conversation-model-panel')`),true,'pointer outside did not dismiss the model dialog');
    }
  } finally {
    socket?.close();
    if(chrome.exitCode===null && chrome.signalCode===null){const exit=once(chrome,'exit');chrome.kill();await exit;}
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    rmSync(temporary,{recursive:true,force:true});
  }
});
