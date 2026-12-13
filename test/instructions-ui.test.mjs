import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

test('instruction forms edit owner items and role prompts through the channel', async () => {
  const names = process.platform === 'win32' ? ['chrome.exe', 'msedge.exe'] : ['chromium', 'chromium-browser', 'google-chrome'];
  const candidates = [process.env.CHROME_PATH,
    ...(process.platform === 'win32' ? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'] : []),
    ...(process.env.PATH ?? '').split(delimiter).flatMap(directory => names.map(name => join(directory, name)))];
  const browser = candidates.find(candidate => candidate && existsSync(candidate));
  assert.ok(browser, 'Chrome, Chromium or Edge is required for this focused UI test');

  const fixture = String.raw`
    import * as React from 'react';
    import { createRoot } from 'react-dom/client';
    import { Instructions } from './src/core/instructions.ts';
    import { ContextPanel } from './src/frontend/context/index.tsx';
    class Memory {
      values = new Map();
      async get(key) { return this.values.get(key) ?? null; }
      async list(prefix) { return [...this.values].filter(([key]) => key.startsWith(prefix)); }
      async set(entries) { for (const [key,value] of entries) value === null ? this.values.delete(key) : this.values.set(key,value); }
    }
    const root = document.querySelector('#app');
    const reactRoot = createRoot(root);
    const store = new Memory();
    const service = new Instructions(store);
    const calls = [];
    const mainRun={id:'main',scope:'main',title:'主交流',status:'idle',workspace:'C:/fixture',history:[],
      historyStart:0,historyCount:0,historyVersion:0,compressedThrough:0,canUndo:false,inbox:[]};
    const state={epoch:'one',seq:1,platform:'android',settings:{workspace:'C:/fixture'},models:[],runs:[mainRun]};
    const ctx={messages:[],
      render(){reactRoot.render(React.createElement(ContextPanel,{channel,state:{...state},
        notify:(message,kind)=>{ctx.message=message;ctx.error=kind==='error';ctx.messages.push({message,kind});},
        reload:async()=>ctx.render()}));}};
    const channel={subscribe(){return ()=>{};},async call(action,input){
      calls.push({action,input:input===undefined?undefined:structuredClone(input)});
      if(ctx.fail === action) throw Error('保存失败');
      if(action === 'context.preview') return {static:[],dynamic:[],tools:[],historyCount:0};
      if(action === 'instructions.list') return service.view();
      if(action === 'instructions.save') await service.save(input);
      else if(action === 'instructions.remove') await service.remove(input.id);
      else if(action === 'instructions.role.save') await service.saveRole(input.scope,input.text);
      else if(action === 'instructions.role.reset') await service.resetRole(input.scope);
      else throw Error('unknown action '+action);
    }};
    const assert=(condition,message)=>{if(!condition)throw Error(message);};
    const change=(node,value)=>{
      assert(node,'missing control');
      if(node.type==='checkbox') {if(node.checked!==value)node.click();return;}
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node),'value').set.call(node,value);
      node.dispatchEvent(new Event('input',{bubbles:true}));
    };
    const form=title=>[...root.querySelectorAll('form')].find(node=>node.querySelector('strong')?.textContent===title);
    const button=(parent,label)=>[...parent.querySelectorAll('button')].find(node=>node.textContent.trim()===label);
    const wait=async check=>{
      for(let i=0;i<100;i++){if(check())return;await new Promise(resolve=>setTimeout(resolve,10));}
      throw Error('timed out waiting for UI');
    };
    async function run(){
      const legacy='第一行\n\n第二行';
      await service.load(legacy);
      ctx.render();
      await wait(()=>!!button(root,'所有者指令与角色提示词'));
      button(root,'所有者指令与角色提示词').click();
      await wait(()=>!!form('指令 1'));
      assert(form('指令 1').querySelector('textarea').value===legacy,'legacy multiline text was not preserved');
      assert(['主交流','工作','子代理'].every(name=>form(name)),'role forms are missing');
      assert(form('工作').textContent.includes('默认'),'default status is missing');

      change(form('指令 1').querySelector('input[type=checkbox]'),false);
      button(form('指令 1'),'保存').click();
      await wait(()=>service.view().owner[0].enabled===false && ctx.message==='指令已保存。');
      assert(service.ownerText().length===0,'disabled item remained in the prompt');
      const firstSave=calls.find(call=>call.action==='instructions.save');
      assert(firstSave.input.text===legacy && firstSave.input.enabled===false && firstSave.input.id,'owner save payload is wrong');

      const newText='<img src=x onerror=alert(1)>\n  保留换行';
      change(form('添加指令').querySelector('textarea'),newText);
      button(form('添加指令'),'添加').click();
      await wait(()=>service.view().owner.length===2 && ctx.message==='指令已添加。');
      assert(service.ownerText()[0]===newText && !root.querySelector('img'),'new item was changed or inserted as HTML');
      assert(form('添加指令').querySelector('textarea').value==='','new item draft was not cleared');

      const workText='工作角色\n  保留格式';
      change(form('工作').querySelector('textarea'),workText);
      ctx.fail='instructions.role.save';
      button(form('工作'),'保存').click();
      await wait(()=>ctx.error===true);
      assert(form('工作').querySelector('textarea').value===workText,'failed save lost its draft');
      ctx.fail=undefined;
      button(form('工作'),'保存').click();
      await wait(()=>service.role('work')===workText && ctx.message==='工作角色提示词已保存。');
      assert(form('工作').textContent.includes('已自定义'),'custom status is missing');
      assert(calls.some(call=>call.action==='instructions.role.save'&&call.input.scope==='work'&&call.input.text===workText),'role save payload is wrong');
      button(form('工作'),'恢复默认').click();
      await wait(()=>service.view().roles.work.isDefault && ctx.message==='工作角色提示词已恢复默认。');
      assert(form('工作').querySelector('textarea').value===service.role('work'),'reset did not update the displayed prompt');
      assert(calls.some(call=>call.action==='instructions.role.reset'&&call.input.scope==='work'),'role reset payload is wrong');

      const removed=service.view().owner[0].id;
      button(form('指令 1'),'删除').click();
      await wait(()=>service.view().owner.length===1 && ctx.message==='指令已删除。');
      assert(calls.some(call=>call.action==='instructions.remove'&&call.input.id===removed),'remove payload is wrong');
      const restarted=new Instructions(store);
      await restarted.load(legacy);
      assert(restarted.view().owner.length===1 && restarted.view().owner[0].text===newText,'deleted legacy item returned after reload');

      await service.saveRole('child','外部更新');
      button(root,'刷新').click();
      await wait(()=>form('子代理').querySelector('textarea').value==='外部更新');

      ctx.fail='instructions.list';
      change(form('子代理').querySelector('textarea'),'保存后刷新失败');
      const notificationsBefore=ctx.messages.length;
      button(form('子代理'),'保存').click();
      await wait(()=>service.role('child')==='保存后刷新失败' && root.textContent.includes('读取指令失败：保存失败'));
      await wait(()=>!button(form('子代理'),'保存').disabled);
      assert(form('子代理').querySelector('textarea').value==='保存后刷新失败','failed refresh lost the draft');
      assert(!ctx.messages.slice(notificationsBefore).some(item=>item.kind==='success'),'failed refresh was hidden by a success message');
      ctx.fail=undefined;
      button(root,'刷新').click();
      await wait(()=>form('子代理')?.querySelector('textarea').value==='保存后刷新失败');
    }
    run().then(()=>{document.querySelector('#result').textContent='PASS';},error=>{document.querySelector('#result').textContent='FAIL: '+(error.stack||error);});
  `;
  const result = await build({stdin: {contents: fixture, resolveDir: process.cwd(), sourcefile: 'instructions-fixture.ts', loader: 'ts'},
    bundle: true, platform: 'browser', target: 'es2022', write: false, format: 'iife', loader: {'.css': 'empty'}, logLevel: 'silent'});
  const temporary = mkdtempSync(join(tmpdir(), 'nexus-instructions-ui-'));
  const pathInsideTemp = relative(resolve(tmpdir()), resolve(temporary));
  assert.ok(pathInsideTemp && pathInsideTemp !== '..' && !pathInsideTemp.startsWith(`..${sep}`) && !isAbsolute(pathInsideTemp));
  try {
    const page = join(temporary, 'index.html');
    const script = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><div id="app"></div><pre id="result">PENDING</pre><script>${script}</script>`);
    const chrome = spawnSync(browser, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-background-networking',
      '--no-first-run', `--user-data-dir=${join(temporary, 'profile')}`, '--virtual-time-budget=3000', '--dump-dom', pathToFileURL(page).href],
    {encoding: 'utf8', timeout: 20000, maxBuffer: 5_000_000});
    assert.equal(chrome.status, 0, chrome.stderr || String(chrome.error));
    const match = /<pre id="result">([^<]*)<\/pre>/.exec(chrome.stdout);
    assert.equal(match?.[1], 'PASS', match?.[1] ?? 'browser fixture did not finish');
  } finally {
    rmSync(temporary, {recursive: true, force: true});
  }
});
