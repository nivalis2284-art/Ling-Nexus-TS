import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

test('provider forms show selectable models and cancel stale requests', async () => {
  const names = process.platform === 'win32' ? ['chrome.exe', 'msedge.exe'] : ['chromium', 'chromium-browser', 'google-chrome'];
  const candidates = [process.env.CHROME_PATH, ...(process.platform === 'win32' ? [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ] : []), ...(process.env.PATH ?? '').split(delimiter).flatMap(directory => names.map(name => join(directory, name)))];
  const browser = candidates.find(candidate => candidate && existsSync(candidate));
  assert.ok(browser, 'Chrome, Chromium or Edge is required for this focused UI test');

  const fixture = `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {Providers} from './src/frontend/settings/providers.tsx';
    const container = document.querySelector('#app');
    const root = createRoot(container);
    const state = {providers:[{id:'p',name:'服务商',protocol:'openai_chat_completions',baseUrl:'https://example.test/v1',hasKey:true}],
      models:[{id:'m',providerId:'p',model:'old',label:'旧模型'}], embeddings:[],settings:{}};
    const pending = [], notifications = [], calls = [];
    let clipboard='';
    Object.defineProperty(navigator,'clipboard',{value:{async writeText(value){clipboard=value;}}});
    const channel = {subscribe(){return () => {};}, call(action,input,signal){
      calls.push({action,input});
      if(action==='provider.fetchModels' || action==='provider.test')
        return new Promise((resolve,reject)=>pending.push({action,input,signal,resolve,reject}));
      if(action==='provider.secret') return Promise.resolve('saved-provider-secret');
      if(action==='provider.save'&&input.id) Object.assign(state.providers[0],input);
      if(action==='provider.model.remove') state.models=state.models.filter(model=>model.id!==input.id);
      return Promise.resolve({});
    }};
    const host = {channel};
    const notify = (message,kind)=>notifications.push({message,kind});
    const reload = async()=>render();
    function render(){root.render(React.createElement(Providers,{host,state,notify,reload}));}
    window.confirm=()=>true;
    const assert=(condition,message)=>{if(!condition)throw Error(message);};
    const tick=()=>new Promise(resolve=>setTimeout(resolve,15));
    const buttons=(scope,label)=>[...scope.querySelectorAll('button')].filter(node=>node.textContent.trim()===label);
    const button=(scope,label)=>buttons(scope,label)[0];
    const control=(scope,label)=>[...scope.querySelectorAll('label')].find(node=>node.querySelector('span')?.textContent===label)?.querySelector('input,select');
    const change=(node,value)=>{
      assert(node,'missing control');
      if(node.type==='checkbox'){if(node.checked!==value)node.click();return;}
      const proto=node instanceof HTMLSelectElement?HTMLSelectElement.prototype:HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto,'value').set.call(node,value);
      node.dispatchEvent(new Event(node instanceof HTMLSelectElement?'change':'input',{bubbles:true}));
    };
    const click=async node=>{assert(node,'missing button');node.click();await tick();};
    const formFor=label=>[...container.querySelectorAll('form')].find(form=>button(form,label));
    async function run(){
      render();await tick();
      await click(button(container,'拉取模型列表'));
      await click(button(container,'测试连接'));
      assert(pending[0].signal.aborted,'starting a newer request must abort the previous request');
      pending[0].resolve({models:['stale']});pending[1].resolve({success:true});await tick();
      assert(!button(container,'stale')&&notifications.at(-1).message==='连接测试成功。','stale request changed the UI');
      await click(button(container,'拉取模型列表'));
      pending[2].resolve({models:['model-a','model-b','model-a']});await tick();
      assert(buttons(container,'model-a').length===1&&button(container,'model-b'),'models should be visible, clickable, and deduplicated');
      await click(button(container,'model-a'));
      let form=formFor('保存生成模型');
      assert(form&&control(form,'模型 ID').value==='model-a','model choice should open a prefilled model editor');
      await click(button(container,'添加向量模型'));
      form=formFor('保存向量模型');
      assert(form&&button(form,'model-b'),'add-model form must reuse the fetched list');
      await click(button(form,'model-b'));
      assert(control(form,'模型 ID').value==='model-b','child model choice did not fill the input');
      await click(container.querySelector('[aria-label="编辑生成模型 旧模型"]'));
      form=formFor('保存生成模型');change(control(form,'模型 ID'),'unsaved');
      await click(container.querySelector('[aria-label="删除生成模型 旧模型"]'));
      assert(!formFor('保存生成模型'),'removing the edited model must close its dirty form');
      await click(button(container,'编辑'));
      form=formFor('保存提供商');
      assert(buttons(container,'测试连接').length===1&&buttons(container,'拉取模型列表').length===1,'provider editor duplicated connection actions');
      assert(!calls.some(call=>call.action==='provider.secret')&&control(form,'API Key').type==='password','provider secret was fetched on opening settings');
      await click(form.querySelector('[aria-label="复制API Key"]'));
      assert(clipboard==='saved-provider-secret'&&control(form,'API Key').value==='','copy must not expose the saved secret in the draft');
      await click(form.querySelector('[aria-label="显示API Key"]'));
      assert(control(form,'API Key').type==='text'&&control(form,'API Key').value==='saved-provider-secret','saved API Key was not revealed');
      await click(form.querySelector('[aria-label="隐藏API Key"]'));
      assert(control(form,'API Key').type==='password'&&!control(form,'API Key').value,'saved API Key was not hidden');
      assert(calls.filter(call=>call.action==='provider.secret').every(call=>call.input.id==='p'),'secret lookup used the wrong provider');
      change(control(form,'API Key'),'temporary-key');
      change(control(form,'清除已保存的 API Key'),true);await tick();
      assert(control(form,'API Key').disabled&&control(form,'API Key').value==='','clear key must erase the obscured draft');
      await click(button(form,'拉取模型列表'));
      await click(button(form,'取消请求'));
      assert(pending[3].signal.aborted,'cancel must abort the request');
      pending[3].resolve({models:['cancelled']});await tick();
      assert(!button(form,'cancelled'),'cancelled response must be ignored');
      await click(button(form,'拉取模型列表'));
      await click(button(form,'取消'));
      assert(pending[4].signal.aborted,'closing the editor must abort its request');
      pending[4].resolve({models:['closed']});await tick();
      assert(!button(container,'closed')&&button(container,'model-a'),'cancel did not keep the saved connection catalog isolated from the draft');
      await click(button(container,'添加提供商'));
      form=formFor('保存提供商');
      change(control(form,'接口地址'),'https://new.test/v1');await tick();
      await click(button(form,'拉取模型列表'));
      pending[5].resolve({models:['new-model']});await tick();
      await click(button(form,'new-model'));
      assert(control(form,'模型 ID').value==='new-model','new provider cannot select a fetched model');
      await click(button(form,'拉取模型列表'));
      change(control(form,'接口地址'),'https://other.test/v1');await tick();
      assert(pending[6].signal.aborted,'editing connection details must abort the old request');
      pending[6].resolve({models:['wrong-origin']});await tick();
      assert(!button(form,'wrong-origin'),'old connection response was applied after editing');
      assert(control(form,'模型 ID').value==='','changing the connection kept a previously selected catalog entry');
      await click(button(form,'取消'));

      await click(button(container,'编辑'));
      form=formFor('保存提供商');
      change(control(form,'接口地址'),'https://example.test/prefix/v1/chat/completions?key=fixture');
      change(control(form,'协议'),'anthropic_messages');await tick();
      assert(control(form,'接口地址').value==='https://example.test/prefix/v1/messages?key=fixture','protocol switch did not replace the endpoint suffix');
      await click(button(form,'拉取模型列表'));
      const request=pending.at(-1);
      assert(request.input.provider.baseUrl.endsWith('/v1/messages?key=fixture'),'model browser did not use the draft endpoint');
      request.resolve({models:['draft-model']});await tick();
      await click(button(form,'draft-model'));
      assert(!formFor('保存生成模型')&&calls.every(call=>call.action!=='provider.model.save'),'draft model opened before its provider was saved');
      await click(button(form,'保存提供商'));
      form=formFor('保存生成模型');
      assert(form&&control(form,'模型 ID').value==='draft-model','saving the draft did not open model configuration');
      change(control(form,'请求超时（毫秒）'),'240000');
      await click(button(form,'高级设置'));
      assert(control(form,'最大输出（token）').placeholder==='16384','new model output default is outdated');
      change(control(form,'上下文窗口（token）'),'4096');await tick();
      assert(control(form,'最大输出（token）').placeholder==='2048','default maximum output did not leave room for input');
      await click(button(form,'保存生成模型'));
      const profile=calls.findLast(call=>call.action==='provider.model.save').input.profile;
      assert(profile.model==='draft-model'&&profile.timeoutMs===240000&&profile.maxOutputTokens===2048,'model settings were not saved with the new provider and default');
    }
    run().then(()=>document.querySelector('#result').textContent='PASS',error=>document.querySelector('#result').textContent='FAIL: '+(error.stack||error));
  `;
  const result = await build({stdin: {contents: fixture, resolveDir: process.cwd(), sourcefile: 'provider-fixture.ts', loader: 'ts'},
    bundle: true, platform: 'browser', target: 'es2022', write: false, format: 'iife', jsx: 'automatic',
    loader: {'.css': 'empty'}, logLevel: 'silent'});
  const temporary = mkdtempSync(join(tmpdir(), 'nexus-provider-ui-'));
  const pathInsideTemp = relative(resolve(tmpdir()), resolve(temporary));
  assert.ok(pathInsideTemp && pathInsideTemp !== '..' && !pathInsideTemp.startsWith(`..${sep}`) && !isAbsolute(pathInsideTemp));
  try {
    const page = join(temporary, 'index.html');
    const script = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><div id="app"></div><pre id="result">PENDING</pre><script>${script}</script>`);
    const chrome = spawnSync(browser, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-background-networking',
      '--no-first-run', `--user-data-dir=${join(temporary, 'profile')}`, '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(page).href],
      {encoding: 'utf8', timeout: 20000, maxBuffer: 5_000_000});
    assert.equal(chrome.status, 0, chrome.stderr || String(chrome.error));
    const match = /<pre id="result">([^<]*)<\/pre>/.exec(chrome.stdout);
    assert.equal(match?.[1], 'PASS', match?.[1] ?? 'browser fixture did not finish');
  } finally {
    rmSync(temporary, {recursive: true, force: true});
  }
});
