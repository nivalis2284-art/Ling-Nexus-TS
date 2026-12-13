import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

test('settings navigation and drafts, permission ordering, and work management', async () => {
  const names = process.platform === 'win32' ? ['chrome.exe', 'msedge.exe'] : ['chromium', 'chromium-browser', 'google-chrome'];
  const candidates = [process.env.CHROME_PATH,
    ...(process.platform === 'win32' ? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'] : []),
    ...(process.env.PATH ?? '').split(delimiter).flatMap(directory => names.map(name => join(directory, name)))];
  const browser = candidates.find(candidate => candidate && existsSync(candidate));
  assert.ok(browser, 'Chrome, Chromium or Edge is required for this UI test');

  const fixture = `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {SettingsPanel} from './src/frontend/settings/index.tsx';
    import {WorkPanel} from './src/frontend/context/index.tsx';
    const settingsRoot=createRoot(document.querySelector('#settings'));
    const workRoot=createRoot(document.querySelector('#work'));
    const main={id:'main',scope:'main',title:'主交流',workspace:'C:/fixture',status:'idle',history:[],historyCount:0,historyVersion:0,compressedThrough:0,inbox:[]};
    const first={...main,id:'first',scope:'work',title:'第一个工作',status:'done',historyCount:3};
    const second={...main,id:'second',scope:'work',title:'第二个工作',status:'done'};
    const state={epoch:'fixture',platform:'desktop',settings:{workspace:'C:/fixture',mode:'ask',mainModelId:'a',
      permissionRules:[{tool:'read',pattern:'*',action:'allow'},{tool:'write',pattern:'docs/*',action:'ask'}]},
      providers:[{id:'p',name:'提供商',protocol:'openai',baseUrl:'http://localhost'}],
      models:[{id:'a',providerId:'p',model:'model-a',label:'模型 A',capabilities:{effort:['low','high']}},
        {id:'b',providerId:'p',model:'model-b',label:'模型 B',capabilities:{effort:['low','high']}}],
      embeddings:[],projects:[],samples:[],runs:[main,first,second],
      plugins:[{manifest:{id:'plugin',name:'插件',version:'1'},enabled:true,available:true,revision:'1'}]};
    const skills=[{id:'personal:note',name:'note',description:'原始简介',content:'原始内容',source:'personal',editable:true},
      {id:'plugin:sample',name:'sample',description:'插件技能',source:'plugin',editable:false}];
    const calls=[], removed=[], notices=[];
    let mcp={id:'fixture-mcp',transport:'stdio',command:'node',args:['mcp.js'],env:{NODE_ENV:'production',REMOVE_ME:'value'}};
    const listeners=new Set();
    const emit=event=>listeners.forEach(listener=>listener(event));
    let settingsOpen=true, updateMode='latest', updateSignal, permissionReply;
    let currentWork='first', archived=[], delaySkills=false, resolveSkills, failRemove=false, removing;
    const channel={subscribe(callback){listeners.add(callback);return ()=>listeners.delete(callback);},async call(action,input={},signal){
      calls.push({action,input:structuredClone(input)});
      if(action==='update.check') {
        if(updateMode==='offline') throw Error('无法连接 GitHub，请检查网络后重试。');
        if(updateMode!=='waiting') return {current:'0.1.0',version:'0.2.0',available:updateMode!=='latest',
          notes:'### 更新说明示例',target:updateMode==='source'?'source':updateMode==='permission'?'android':'windows',page:'https://github.com/nivalis2284-art/Ling-Nexus-TS/releases/tag/v0.2.0'};
      }
      if(updateMode==='permission'&&action==='update.download') return {sha256:'a'.repeat(64)};
      if(updateMode==='permission'&&action==='update.install') {
        return new Promise((_,reject)=>{permissionReply=()=>reject(Error('未获得安装权限，请允许 Nexus 安装应用后重试。'));});
      }
      if(action==='update.download'||action==='update.check') {
        updateSignal=signal;
        return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
      }
      if(action==='skills.list') {
        if(delaySkills) {delaySkills=false;return new Promise(resolve=>{resolveSkills=()=>resolve(structuredClone(skills));});}
        return structuredClone(skills);
      }
      if(action==='mcp.list') {
        const {env,headers,...publicServer}=mcp;
        return {servers:[{...publicServer,error:mcp.error}]};
      }
      if(action==='mcp.get') {
        assert(input.id==='fixture-mcp','wrong MCP server selected');
        return structuredClone(mcp);
      }
      if(action==='mcp.save') {
        const data=input.server;
        const field=data.transport==='http'?'headers':'env';
        const values=data.transport===mcp.transport?{...mcp[field]}:{};
        for(const [key,value] of Object.entries(data[field])) {
          if(value===null) delete values[key];else values[key]=value;
        }
        mcp={...data,[field]:values};
        return {};
      }
      if(action==='frontend.list') return {packs:[],selected:'builtin:default'};
      if(action==='data.export') return {cancelled:false};
      if(action==='settings.save') {Object.assign(state.settings,input);return {};}
      if(action==='work.list') return archived.map(item=>({...item}));
      if(action==='history.turns'||action==='history.list') {
        assert(input.runId==='first','work history should use the current run');
        if(action==='history.turns') return {turns:[{start:0,end:3,preview:'文件更新'}],version:0};
        return {messages:[{role:'user',text:'文件更新'},{role:'assistant',text:'执行修改',calls:[{id:'patch',name:'apply_patch',args:{}}]},
          {role:'tool',results:[{id:'patch',content:'补丁已应用'}]}],version:0,start:0,total:3};
      }
      if(action==='run.model') {Object.assign(state.runs.find(item=>item.id===input.runId),{modelId:input.modelId || undefined,modelEffort:input.effort});return {};}
      if(action==='run.archive') {
        const work=state.runs.find(item=>item.id===input.runId);archived.push({...work,archived:true});
        state.runs=state.runs.filter(item=>item.id!==input.runId);return {};
      }
      if(action==='run.remove') {
        assert(removing===input.runId,'deletion reached the backend before clearing the selection');
        if(failRemove) throw Error('删除失败');
        state.runs=state.runs.filter(item=>item.id!==input.runId);
        archived=archived.filter(item=>item.id!==input.runId);return {};
      }
      throw Error('unexpected '+action);
    }};
    const host={channel,platform:'desktop',pack:{id:'builtin:default'},safeMode:false,reloadFrontend(){},async useDefaultFrontend(){}};
    const notify=(message,kind)=>notices.push({message,kind});
    const reload=async()=>render();
    function render(){
      settingsRoot.render(React.createElement(SettingsPanel,{host,state,notify,reload,open:settingsOpen}));
      workRoot.render(React.createElement(WorkPanel,{channel,state,notify,reload,workId:currentWork,
        onRemovingWork:id=>{removing=id;return ()=>{removing=undefined;};},onRemovedWork:id=>removed.push(id)}));
    }
    window.confirm=()=>true;
    const tick=()=>new Promise(resolve=>setTimeout(resolve,15));
    const wait=async fn=>{for(let i=0;i<100;i++){if(fn())return;await tick();}throw Error('timed out');};
    const assert=(value,message)=>{if(!value)throw Error(message);};
    const visible=node=>node&&!node.closest('[hidden]');
    const button=(text,root=document)=>[...root.querySelectorAll('button')].find(node=>node.textContent.trim()===text&&visible(node));
    const control=(label,root=document)=>[...root.querySelectorAll('label')].find(node=>node.querySelector('span')?.textContent===label&&visible(node))?.querySelector('input,textarea,select');
    const click=async node=>{assert(node,'missing button; visible: '+[...document.querySelectorAll('button')].filter(visible).map(item=>item.textContent.trim()).join(', '));node.click();await tick();};
    const change=(node,value)=>{assert(node,'missing input');
      const prototype=node instanceof HTMLSelectElement?HTMLSelectElement.prototype:node instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype,'value').set.call(node,value);
      node.dispatchEvent(new Event(node instanceof HTMLSelectElement?'change':'input',{bubbles:true}));};
    async function run(){
      render();await wait(()=>calls.some(call=>call.action==='skills.list'));
      const settings=document.querySelector('#settings'), work=document.querySelector('#work');
      assert(button('服务商与模型',settings).getAttribute('aria-pressed')==='true','initial settings category');
      const dialog=()=>settings.querySelector('dialog[open][aria-label="检查更新"]');
      assert(!calls.some(call=>call.action.startsWith('update.')),'unexpected startup update request');
      await click(button('检查更新',settings));
      assert(dialog().textContent.includes('当前已是最新版本')&&dialog().textContent.includes('v0.1.0'),'latest version');
      await click(button('完成',dialog()));
      updateMode='offline';
      await click(button('检查更新',settings));
      assert(dialog().querySelector('[role=alert]').textContent.includes('无法连接 GitHub'),'offline feedback');
      updateMode='source';
      await click(button('重新检查',dialog()));
      assert(dialog().querySelector('a').href.endsWith('/tag/v0.2.0')&&!button('一键下载并更新',dialog()),'source must be read-only');
      await click(button('完成',dialog()));
      updateMode='waiting';
      await click(button('检查更新',settings));
      await click(button('取消',dialog()));
      assert(updateSignal.aborted&&!dialog(),'check cancelled');
      updateMode='new';
      await click(button('检查更新',settings));
      assert(dialog().textContent.includes('v0.2.0')&&dialog().textContent.includes('更新说明示例'),'new release');
      await click(button('一键下载并更新',dialog()));
      assert(dialog().textContent.includes('正在下载'),'download status');
      await click(button('取消',dialog()));
      assert(updateSignal.aborted&&!dialog()&&!calls.some(call=>call.action==='update.install'),'cancelled installation');
      updateMode='permission';
      await click(button('检查更新',settings));
      await click(button('一键下载并更新',dialog()));
      await wait(()=>permissionReply&&dialog().textContent.includes('准备安装'));
      permissionReply();
      await wait(()=>dialog().querySelector('[role=alert]')?.textContent.includes('未获得安装权限'));
      await click(button('重新检查',dialog()));
      assert(button('一键下载并更新',dialog()),'permission return must allow another update');
      await click(button('完成',dialog()));
      assert(!dialog(),'permission fallback left an unclosable dialog');
      await click(button('权限',settings));
      const tools=[...settings.querySelectorAll('label')].filter(node=>node.querySelector('span')?.textContent==='工具'&&visible(node)).map(node=>node.querySelector('input'));
      assert(tools.length===2,'permission inputs missing');
      const originalSecond=tools[1];change(originalSecond,'write-draft');await tick();
      await click(settings.querySelector('[aria-label="上移规则 2"]'));
      const reordered=[...settings.querySelectorAll('label')].filter(node=>node.querySelector('span')?.textContent==='工具'&&visible(node)).map(node=>node.querySelector('input'));
      assert(reordered[0]===originalSecond&&reordered[0].value==='write-draft','reordering replaced the edited rule input');
      await click(button('保存权限规则',settings));
      const saved=calls.filter(call=>call.action==='settings.save').at(-1).input.permissionRules;
      assert(saved[0].tool==='write-draft'&&saved[1].tool==='read','permission order was not saved');

      await click(button('技能',settings));
      change(control('选择技能',settings),'personal:note');await tick();
      const personal=control('技能内容',settings);change(personal,'个人未保存草稿');await tick();
      delaySkills=true;state.plugins[0]={...state.plugins[0],revision:'2'};render();
      await wait(()=>resolveSkills);
      assert(control('技能内容',settings)===personal&&personal.value==='个人未保存草稿','plugin update removed the personal editor while loading');
      resolveSkills();resolveSkills=undefined;await tick();
      assert(control('选择技能',settings).value==='personal:note'&&control('技能内容',settings).value==='个人未保存草稿','plugin update lost personal skill draft');
      change(control('选择技能',settings),'');await tick();
      change(control('名称',settings),'new-draft');change(control('技能内容',settings),'新技能草稿');await tick();
      delaySkills=true;state.plugins[0]={...state.plugins[0],revision:'3'};render();await wait(()=>resolveSkills);resolveSkills();resolveSkills=undefined;await tick();
      assert(control('名称',settings).value==='new-draft'&&control('技能内容',settings).value==='新技能草稿','plugin update lost new skill draft');
      await click(button('运行',settings));await click(button('技能',settings));
      assert(control('名称',settings).value==='new-draft','settings navigation lost draft');

      await click(button('运行',settings));
      change(control('每轮步数上限',settings),'50');
      await click(button('保存设置',settings));
      assert(state.settings.stepBudget===50,'configured step limit was not saved');
      change(control('每轮步数上限',settings),'0');
      await click(button('保存设置',settings));
      assert(state.settings.stepBudget===0,'zero did not reset the step limit');

      await click(button('MCP 服务',settings));
      await wait(()=>control('选择服务',settings)?.options.length===2);
      assert(!calls.some(call=>call.action==='mcp.get'),'MCP values were read before a service was selected');
      change(control('选择服务',settings),'fixture-mcp');
      const rowControl=label=>settings.querySelector('.settings-mcp-values [aria-label="'+label+'"]');
      await wait(()=>rowControl('值 1'));
      assert(rowControl('名称 1').value==='NODE_ENV'&&rowControl('值 1').type==='text'&&rowControl('值 1').value==='production','ordinary MCP values were masked or omitted');
      change(rowControl('值 1'),'');
      await click(rowControl('移除第 2 行'));
      const editor=rowControl('名称 1').closest('form');
      change(control('超时（毫秒）',editor),'240000');
      await click(button('保存 MCP 服务',editor));
      const savedMcp=calls.findLast(call=>call.action==='mcp.save').input.server;
      assert(savedMcp.env.NODE_ENV===''&&savedMcp.env.REMOVE_ME===null&&savedMcp.timeoutMs===240000,'MCP save did not distinguish empty values from row removal');
      await wait(()=>rowControl('值 1'));
      mcp.error='MCP 已断开';
      emit({type:'state'});
      await wait(()=>settings.textContent.includes('MCP 已断开'));
      const currentEditor=rowControl('值 1').closest('form');
      change(control('连接方式',currentEditor),'http');await tick();
      assert(!rowControl('值 1')&&!control('服务 URL',currentEditor).value,'MCP transport switch kept values from the previous draft');
      change(control('连接方式',currentEditor),'stdio');await tick();
      assert(!control('命令',currentEditor).value&&!control('参数（每行一个或 JSON 数组）',currentEditor).value,'returning to stdio restored a discarded draft');
      const lists=()=>calls.filter(call=>call.action==='mcp.list').length;
      const beforeClose=lists();
      settingsOpen=false;render();await tick();emit({type:'state'});await tick();
      assert(lists()===beforeClose,'MCP kept loading after closing settings');
      settingsOpen=true;render();await wait(()=>lists()>beforeClose);
      await click(button('运行',settings));
      const beforeSwitch=lists();emit({type:'state'});await tick();
      assert(lists()===beforeSwitch,'MCP kept loading after switching tabs');

      await click(button('工作历史',work));
      await wait(()=>button('查看内容',work));
      await click(button('查看内容',work));
      await wait(()=>button('工具调用与结果',work));
      const toolsInHistory=[...work.querySelectorAll('button')].filter(node=>node.textContent.trim()==='工具调用与结果');
      await click(toolsInHistory.at(-1));
      assert(work.textContent.includes('补丁已应用')&&!calls.some(call=>call.action==='operations'),'work did not use the shared history');
      await click(work.querySelector('[aria-label="选择模型和思考强度"]'));
      await click([...work.querySelectorAll('.conversation-option')].find(node=>node.textContent.includes('模型 B')));
      assert(calls.some(call=>call.action==='run.model'&&call.input.runId==='first'&&call.input.modelId==='b'),'work model selector used the wrong action');
      failRemove=true;await click(button('删除工作',work));
      assert(!removed.length&&!removing&&notices.some(item=>item.message==='删除失败'),'failed removal did not restore the selection');
      failRemove=false;await click(button('删除工作',work));await wait(()=>removed.length===1);
      assert(removed[0]==='first','successful removal did not report its work ID');
      currentWork='second';render();await wait(()=>button('归档工作',work));
      await click(button('归档工作',work));
      await wait(()=>work.textContent.includes('已归档')&&button('删除工作',work));
      assert(removed.length===1&&work.textContent.includes('第二个工作'),'archiving removed the stage or notified removal');
      await click(button('删除工作',work));await wait(()=>removed.length===2);
      assert(removed[1]==='second','archived removal did not report its work ID');

      state.platform='android';host.platform='android';state.entity={id:'fixture', name:'灵', createdAt:0};render();
      await click(button('本地数据',settings));
      const includeCredentials=control('包含 API Key 与凭据',settings);
      assert(includeCredentials&&!includeCredentials.checked,'backup export included credentials by default');
      await click(button('导出 JSONL',settings));
      includeCredentials.click();await tick();
      await click(button('导出 JSONL',settings));
      assert(calls.filter(call=>call.action==='data.export').map(call=>call.input.includeCredentials).join(',')==='false,true',
        'backup export did not send the selected credential option');
    }
    run().then(()=>document.querySelector('#result').textContent='PASS',error=>document.querySelector('#result').textContent='FAIL: '+(error.stack||error));
  `;
  const bundle = await build({stdin:{contents:fixture,resolveDir:process.cwd(),sourcefile:'settings-context-fixture.ts',loader:'ts'},
    bundle:true,platform:'browser',target:'es2022',write:false,format:'iife',jsx:'automatic',loader:{'.css':'empty'},logLevel:'silent'});
  const temporary = mkdtempSync(join(tmpdir(), 'nexus-settings-context-'));
  const inside = relative(resolve(tmpdir()), resolve(temporary));
  assert.ok(inside && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
  try {
    const page = join(temporary, 'index.html');
    const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><div id="settings"></div><div id="work"></div><pre id="result">PENDING</pre><script>${script}</script>`);
    const chrome = spawnSync(browser, ['--headless=new','--disable-gpu','--no-sandbox','--disable-background-networking',
      '--no-first-run','--window-size=390,844',`--user-data-dir=${join(temporary,'profile')}`,'--virtual-time-budget=6000','--dump-dom',pathToFileURL(page).href],
      {encoding:'utf8',timeout:20000,maxBuffer:5_000_000});
    assert.equal(chrome.status, 0, chrome.stderr || String(chrome.error));
    const result = /<pre id="result">([^<]*)<\/pre>/.exec(chrome.stdout)?.[1];
    assert.equal(result, 'PASS', result ?? 'browser fixture did not finish');
  } finally {
    rmSync(temporary, {recursive:true,force:true});
  }
});
