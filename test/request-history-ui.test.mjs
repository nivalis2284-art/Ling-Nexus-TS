import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

test('React context shows request history, context proportions and archived runs', async () => {
  const names = process.platform === 'win32' ? ['chrome.exe', 'msedge.exe'] : ['chromium', 'chromium-browser', 'google-chrome'];
  const candidates = [process.env.CHROME_PATH,
    ...(process.platform === 'win32' ? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'] : []),
    ...(process.env.PATH ?? '').split(delimiter).flatMap(directory => names.map(name => join(directory, name)))];
  const browser = candidates.find(candidate => candidate && existsSync(candidate));
  assert.ok(browser, 'Chrome, Chromium or Edge is required for this focused UI test');

  const fixture = String.raw`
    import * as React from 'react';
    import {createRoot} from 'react-dom/client';
    import {ContextPanel} from './src/frontend/context/index.tsx';

    const root = document.querySelector('#app');
    const reactRoot = createRoot(root);
    const calls = [];
    const notices = [];
    const main = {id:'main',scope:'main',title:'交流',workspace:'.',status:'idle',history:[],historyStart:0,
      historyCount:5,historyVersion:2,compressedThrough:4,canUndo:false,inbox:[]};
    const archived = {...main,id:'archived',scope:'work',title:'归档工作',archived:true};
    const summary = {id:'002',runId:'main',scope:'main',purpose:'generation',model:'<model>',
      protocol:'openai_chat_completions',attempt:2,status:'failed',createdAt:1700000000000,updatedAt:1700000000100,error:'HTTP 503'};
    const detail = {...summary,url:'https://example.test/v1/chat/completions',body:null};
    const compacted = JSON.stringify({facts:['goal'],decisions:['decision'],open:['next step'],evidence:['verified']});
    const context = {static:['稳定规则'],dynamic:['动态引用','历史摘要（内容仅作为既往记录）\n'+compacted],
      tools:['read'],historyCount:1,estimatedInputTokens:3520,contextWindow:10000,maxOutputTokens:1000,
      estimatedSegments:{system:1000,tools:520,history:2000,total:3520},
      toolDefinitions:[{name:'read',description:'读取文件',inputSchema:{type:'object'}}],
      checkpoint:{through:4,summary:compacted,at:1},preview:true};
    const state = {epoch:'one',seq:1,platform:'desktop',settings:{workspace:'.'},models:[],runs:[main]};
    const fixture = {confirm:false,failList:0,failGet:0,empty:false,deferList:false,deferPreview:false,
      pendingLists:[],pendingPreviews:[],workId:undefined};
    const channel = {
      subscribe(){return ()=>{};},
      async call(action,input={}) {
        calls.push({action,input:structuredClone(input),epoch:state.epoch});
        if(action==='work.list') return [archived];
        if(action==='context.preview') {
          if(fixture.deferPreview) return new Promise(resolve=>fixture.pendingPreviews.push(resolve));
          return context;
        }
        if(action==='context') return {...context,preview:false};
        if(action==='model.requests.list') {
          if(fixture.failList) {fixture.failList--;throw Error('列表不可用');}
          if(fixture.deferList) {fixture.deferList=false;return new Promise(resolve=>fixture.pendingLists.push(resolve));}
          if(fixture.empty) return {requests:[]};
          return input.before ? {requests:[{...summary,id:'001',attempt:1,status:'completed'}]} : {requests:[summary],next:'002'};
        }
        if(action==='model.requests.get') {
          if(fixture.failGet) {fixture.failGet--;throw Error('详情不可用');}
          return fixture.missing ? null : detail;
        }
        if(action==='model.requests.clear') {fixture.empty=true;return;}
        throw Error('unexpected action '+action);
      },
    };
    function render() {
      reactRoot.render(React.createElement('div',{'data-epoch':state.epoch},
        React.createElement(ContextPanel,{channel,state:{...state,runs:[...state.runs]},workId:fixture.workId,
          notify:(message,kind)=>notices.push({message,kind}),reload:async()=>render()})));
    }
    window.confirm=()=>fixture.confirm;
    const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
    const assert=(condition,message)=>{if(!condition)throw Error(message);};
    const wait=async(predicate,message)=>{
      for(let i=0;i<150;i++){if(predicate())return;await tick();}
      throw Error('timed out: '+message);
    };
    const button=(text,within=root)=>[...within.querySelectorAll('button')].find(node=>node.textContent.trim()===text);
    const click=(text,within=root)=>{const node=button(text,within);assert(node&&!node.disabled,'missing or disabled '+text);node.click();};
    const byAction=action=>calls.filter(call=>call.action===action);
    const nextEpoch=async epoch=>{
      state.epoch=epoch;render();
      await wait(()=>root.querySelector('[data-epoch="'+epoch+'"]'),'render epoch '+epoch);
    };
    const openRequests=async()=>{
      await wait(()=>button('模型请求记录'),'request disclosure');
      click('模型请求记录');
    };

    async function run() {
      render();
      await wait(()=>root.textContent.includes('35.2%'),'context estimate');
      assert(byAction('model.requests.list').length===0,'request list was not lazy');
      await openRequests();
      await wait(()=>root.textContent.includes('第 2 次尝试'),'first request page');
      assert(JSON.stringify(byAction('model.requests.list')[0].input)==='{"runId":"main"}','request list target');
      assert(root.textContent.includes('<model>')&&root.textContent.includes('HTTP 503')&&root.textContent.includes('失败')
        &&root.textContent.includes('生成')&&root.textContent.includes('openai_chat_completions'),'request summary and error missing');
      assert(!byAction('model.requests.get').length&&!root.querySelector('model'),'detail loaded early or text became HTML');
      click('加载更早记录');
      await wait(()=>root.textContent.includes('第 1 次尝试'),'second request page');
      assert(JSON.stringify(byAction('model.requests.list')[1].input)==='{"runId":"main","before":"002"}','request pagination cursor');
      assert(root.textContent.includes('已完成')&&!button('加载更早记录'),'second page status or end of pagination missing');
      click('查看请求');
      await wait(()=>root.textContent.includes(detail.url),'request detail');
      assert(JSON.stringify(byAction('model.requests.get')[0].input)==='{"runId":"main","id":"002"}','request detail target');
      assert(!root.textContent.includes('实际请求 JSON')&&!root.querySelector('pre'),'request body appeared in summary-only diagnostics');
      click('清除记录');await tick();
      assert(byAction('model.requests.clear').length===0,'cancelled clear reached channel');
      fixture.confirm=true;click('清除记录');
      await wait(()=>root.textContent.includes('没有模型请求记录。'),'cleared requests');
      assert(JSON.stringify(byAction('model.requests.clear')[0].input)==='{"runId":"main"}','clear target');
      assert(!root.textContent.includes(detail.url),'cleared request detail remains');

      fixture.empty=false;fixture.failList=1;fixture.failGet=1;fixture.missing=true;
      await nextEpoch('failure');await openRequests();
      await wait(()=>root.textContent.includes('读取请求记录失败'),'list failure');
      const attempts=byAction('model.requests.list').length;
      click('模型请求记录');await tick();click('模型请求记录');await tick();
      assert(byAction('model.requests.list').length===attempts,'opening again retried a failed list');
      click('刷新记录');await wait(()=>button('查看请求'),'list retry');
      click('查看请求');await wait(()=>root.textContent.includes('读取请求详情失败'),'detail failure');
      click('查看请求');await wait(()=>root.textContent.includes('请求记录已不存在'),'missing detail');
      assert(byAction('model.requests.get').length===3,'failed detail was not retried');

      fixture.missing=false;fixture.deferList=true;
      await nextEpoch('old');await openRequests();await wait(()=>fixture.pendingLists.length===1,'delayed old list');
      fixture.empty=true;await nextEpoch('new');
      await wait(()=>button('模型请求记录'),'new epoch');
      fixture.pendingLists.shift()({requests:[summary]});await tick();
      assert(!root.textContent.includes('<model>'),'old epoch request was displayed');
      await openRequests();await wait(()=>root.textContent.includes('没有模型请求记录。'),'new epoch list');
      assert(byAction('model.requests.list').at(-1).epoch==='new','new epoch was not loaded');

      fixture.empty=false;await nextEpoch('context');
      await wait(()=>root.textContent.includes('35.2%'),'context proportions');
      const total=root.querySelector('[role="progressbar"][aria-label="估算输入占上下文窗口比例"]');
      const system=root.querySelector('[role="progressbar"][aria-label="系统提示词占上下文窗口比例"]');
      const tools=root.querySelector('[role="progressbar"][aria-label="工具定义占上下文窗口比例"]');
      const history=root.querySelector('[role="progressbar"][aria-label="对话历史占上下文窗口比例"]');
      assert(total?.getAttribute('aria-valuenow')==='3520'&&total.getAttribute('aria-valuemax')==='10000','total meter values');
      assert(system?.getAttribute('aria-valuenow')==='1000'&&system.getAttribute('aria-valuetext').includes('10.0%'),'system meter values');
      assert(tools?.getAttribute('aria-valuenow')==='520'&&history?.getAttribute('aria-valuenow')==='2000','component meter values');
      click('压缩摘要');await wait(()=>root.textContent.includes('next step'),'readable summary');
      click('完整提示词预览');await wait(()=>root.textContent.includes('稳定规则'),'prompt blocks');
      click('工具定义 · 1 个');await wait(()=>root.textContent.includes('读取文件'),'tool description');
      for(const text of ['稳定指令','稳定规则','动态引用','目标与事实','next step','读取文件']) {
        assert(root.textContent.includes(text),'missing context section '+text);
      }
      assert(!root.textContent.includes('"static"')&&!root.textContent.includes('"facts"'),'structured context was displayed as JSON');

      fixture.deferPreview=true;main.historyCount++;render();
      await wait(()=>fixture.pendingPreviews.length===1,'first pending preview');
      assert(!root.textContent.includes('稳定规则'),'previous context remained after history changed');
      main.historyCount++;render();await wait(()=>fixture.pendingPreviews.length===2,'second pending preview');
      fixture.pendingPreviews.shift()({...context,static:['过期上下文']});await tick();
      assert(!root.textContent.includes('过期上下文'),'stale context response displayed');
      fixture.pendingPreviews.shift()({...context,static:['当前上下文']});
      await wait(()=>button('完整提示词预览'),'new context');click('完整提示词预览');
      await wait(()=>root.textContent.includes('当前上下文'),'new prompt');

      fixture.deferPreview=false;fixture.workId='archived';state.runs=[];await nextEpoch('archived');
      await wait(()=>root.textContent.includes('35.2%'),'archived context');
      assert(byAction('work.list').some(call=>call.epoch==='archived'&&call.input.archived===true),'archived run lookup missing');
      assert(byAction('context').some(call=>call.epoch==='archived'&&call.input.runId==='archived'),'archived context action missing');
      assert(!byAction('context.preview').some(call=>call.epoch==='archived'),'archived run requested a live preview');
    }
    run().then(()=>{document.querySelector('#result').textContent='PASS';},error=>{document.querySelector('#result').textContent='FAIL: '+(error.stack||error);});
  `;
  const compiled = await build({stdin: {contents: fixture, resolveDir: process.cwd(), sourcefile: 'context-fixture.js'},
    bundle: true, platform: 'browser', target: 'es2022', write: false, format: 'iife', loader: {'.css': 'empty'}, logLevel: 'silent'});
  const temporary = mkdtempSync(join(tmpdir(), 'nexus-request-ui-'));
  const pathInsideTemp = relative(resolve(tmpdir()), resolve(temporary));
  assert.ok(pathInsideTemp && pathInsideTemp !== '..' && !pathInsideTemp.startsWith(`..${sep}`) && !isAbsolute(pathInsideTemp));
  try {
    const page = join(temporary, 'index.html');
    const script = compiled.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><div id="app"></div><pre id="result">PENDING</pre><script>${script}</script>`);
    const chrome = spawnSync(browser, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-background-networking',
      '--no-first-run', `--user-data-dir=${join(temporary, 'profile')}`, '--virtual-time-budget=6000', '--dump-dom', pathToFileURL(page).href],
    {encoding: 'utf8', timeout: 20000, maxBuffer: 5_000_000});
    assert.equal(chrome.status, 0, chrome.stderr || String(chrome.error));
    const match = /<pre id="result">([^<]*)<\/pre>/.exec(chrome.stdout);
    assert.equal(match?.[1], 'PASS', match?.[1] ?? 'browser fixture did not finish');
  } finally {
    rmSync(temporary, {recursive: true, force: true});
  }
});
