import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

test("React plugin details manage declared replacements, imports, secrets, drafts and hooks", async () => {
  const names =
    process.platform === "win32"
      ? ["chrome.exe", "msedge.exe"]
      : ["chromium", "chromium-browser", "google-chrome"];
  const candidates = [
    process.env.CHROME_PATH,
    ...(process.platform === "win32"
      ? [
          "C:/Program Files/Google/Chrome/Application/chrome.exe",
          "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
        ]
      : []),
    ...(process.env.PATH ?? "")
      .split(delimiter)
      .flatMap((directory) => names.map((name) => join(directory, name))),
  ];
  const browser = candidates.find(
    (candidate) => candidate && existsSync(candidate),
  );
  assert.ok(
    browser,
    "Chrome, Chromium or Edge is required for this focused UI test",
  );

  const fixture = `
    import React from 'react';
    import {zipSync,strToU8} from 'fflate';
    import { createRoot } from 'react-dom/client';
    import { PluginsPanel } from './src/frontend/settings/index.tsx';
    const container = document.querySelector('#app');
    const root = createRoot(container);
    let plugin = {manifest:{id:'memory',name:'测试插件',version:'1',
      panels:[{title:'打开面板',action:'show'}],mcpTemplates:[{id:'fixture',transport:'stdio',command:'example'}],
      networkDomains:['api.example.org','cdn.example.org'],subscriptions:{'source:change':'change'},services:{lookup:'find'},
      middleware:[{name:'tool.before',handler:'before'}],
      capabilities:['secret.get'],optionalCapabilities:['secret.get','model.generate'],fields:[{key:'service',label:'服务',type:'select',options:['免密钥','已配置']},
        {key:'key',label:'插件密钥',type:'password',visibleWhen:{key:'service',equals:'已配置'}}],
      pages:[{id:'settings',title:'设置',description:'<img src=x onerror=alert(1)> 使用说明',fields:['key']}],
      tools:[{name:'remember_note',handler:'remember',description:'保存记忆',inputSchema:{},readOnly:false,mutatesWorkspace:false,scopes:['main']}],
      hooks:{after_turn:'afterTurn',before_model_call:'beforeCall'},prompts:{recall:'recall'}},
      enabled:true,available:true,config:{},secretKeys:['key'],wakePolicy:'off'};
    const replacement=(id,name,slots,enabled=true,available=true)=>({
      manifest:{id,name,version:'1',slots},enabled,available,config:{},secretKeys:[],wakePolicy:'off'
    });
    const demo=replacement('demo','示范压缩',{'context.compactor':'compact','model.router':'route'});
    const other=replacement('other','其他路由<img>',{'model.router':'route'});
    const disabled=replacement('off','停用示例',{'context.compactor':'compact'},false);
    const unavailable=replacement('desktopOnly','平台不支持',{'context.compactor':'compact'},true,false);
    const state = {platform:'desktop',plugins:[plugin,demo,other,disabled,unavailable],
      samples:[{id:'memory',name:'测试插件'},{id:'web',name:'网页示例'}]};
    state.slots = [
      {name:'context.compactor',label:'上下文压缩',pluginId:null,candidates:[demo.manifest]},
      {name:'model.router',label:'模型路由',pluginId:'other',candidates:[demo.manifest,other.manifest]},
      {name:'permission.evaluator',label:'权限评估',pluginId:null,candidates:[]}
    ];
    const calls = [];
    const notifications = [];
    let failSave = false, clipboard = '';
    Object.defineProperty(navigator,'clipboard',{value:{async writeText(value){clipboard=value;}}});
    const channel = {subscribe(){return () => {};}, async call(action,input){
      calls.push({action,input:structuredClone(input)});
      if(action==='slot.bind') state.slots.find(slot=>slot.name===input.name).pluginId=input.pluginId;
      if(action==='plugin.action') return {title:'<svg onload=alert(1)>',text:'安全面板',rows:[{label:'说明',value:'<iframe></iframe>'}]};
      if(action==='plugin.secret') return 'saved-plugin-secret';
      if(action==='plugin.configure'){
        if(failSave) throw new Error('保存失败');
        const target=state.plugins.find(item=>item.manifest.id===input.id);
        target.config={...target.config,...input.config};
        if(input.secrets && Object.hasOwn(input.secrets,'key')) target.secretKeys=input.secrets.key ? ['key'] : [];
      }
      if(action==='plugin.hook.enable') plugin.disabledHooks=input.enabled ? [] : [input.hook];
      if(action==='plugin.hooks.list') return [{hook:'after_turn',at:1,status:'completed'}];
      if(action==='plugin.enable'){
        disabled.enabled=input.enabled;
        state.slots[0].candidates.push(disabled.manifest);
      }
      if(action==='plugin.install' && input.package?.manifest.id==='memory'){
        plugin={...plugin,manifest:input.package.manifest,config:{...plugin.config},secretKeys:[...plugin.secretKeys]};
        state.plugins=state.plugins.map(item=>item.manifest.id===plugin.manifest.id ? plugin : item);
      }else if(action==='plugin.install' && input.package){
        state.plugins.push({manifest:input.package.manifest,enabled:true,available:true,config:{one:'原始一',two:'原始二',amount:1},secretKeys:[],wakePolicy:'off'});
      }
      return {};
    }};
    const host = {channel,platform:'desktop',pack:{id:'builtin:default'},safeMode:false,reloadFrontend(){},async useDefaultFrontend(){}};
    const notify = (message,kind) => notifications.push({message,kind});
    const reload = async () => render();
    function render(){root.render(React.createElement(PluginsPanel,{host,state,notify,reload}));}
    const assert=(condition,message)=>{if(!condition)throw Error(message);};
    const button=label=>[...container.querySelectorAll('button')].find(node=>node.textContent.trim()===label&&!node.closest('[hidden]'));
    const control=label=>[...container.querySelectorAll('label')].find(node=>node.querySelector('span')?.textContent===label&&!node.closest('[hidden]'))?.querySelector('input,select,textarea');
    const change=(node,value)=>{
      assert(node,'missing control');
      if(node.type==='checkbox'){if(node.checked!==value)node.click();return;}
      const prototype=node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype,'value').set.call(node,value);
      node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input',{bubbles:true}));
    };
    const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
    const click=async node=>{assert(node,'missing button');node.click();await tick();};
    const last=action=>calls.filter(call=>call.action===action).at(-1);
    const item=name=>[...container.querySelectorAll('.settings-plugin-item')].find(node=>node.querySelector('strong').textContent===name);
    const detail=()=>container.querySelector('.settings-plugin-layout > div:not([hidden]) > section');
    const group=label=>[...detail().querySelectorAll('[role="group"]')].find(node=>node.ariaLabel===label);
    const chooseFile=async file=>{
      const picker=control('插件文件'), transfer=new DataTransfer();
      transfer.items.add(file);
      // Wait for the actual File read before advancing Chrome's virtual clock.
      const read=file.name.endsWith('.zip')?'arrayBuffer':'text';
      const readFile=file[read].bind(file);
      let pending;
      file[read]=()=>pending=readFile();
      picker.files=transfer.files;
      picker.dispatchEvent(new Event('change',{bubbles:true}));
      assert(Boolean(pending)===(file.size<=4*1024*1024),file.name+' unexpected file read');
      await pending;
      await tick();
      for(let i=0;i<50&&!control('插件 JSON').value&&!container.querySelector('dialog [role="alert"]');i++)await tick();
      assert(control('插件 JSON').value || file.size>4*1024*1024,file.name+' failed: '+(container.querySelector('dialog [role="alert"]')?.textContent??'read timeout'));
    };
    async function run(){
      render();await tick();
      assert(container.textContent.includes('<img src=x onerror=alert(1)> 使用说明')&&!container.querySelector('img'),'description must be displayed as literal text');
      assert(!container.textContent.includes('系统机制接管')&&!container.textContent.includes('权限评估'),'global or undeclared slot visible');
      assert(!button('更新测试插件')&&!button('安装网页示例')&&!container.textContent.includes('内置插件可在这里')
        &&button('导入插件').closest('header').textContent.includes('已安装')&&!control('插件文件'),'import entry is not compact');
      assert(item('测试插件').querySelector('.badge').textContent==='拓展功能'
        &&item('示范压缩').querySelector('.badge').textContent==='替换系统功能','list badges missing');
      assert(detail().querySelector('h2 + .badge').textContent==='拓展功能'&&!group('上下文压缩')
        &&!button('接管此系统功能')&&!button('恢复系统默认'),'ordinary plugin shows replacement controls');
      await click(button('打开面板'));
      const card=container.querySelector('section.plugin-view');
      assert(card?.textContent.includes('<svg') && card.textContent.includes('<iframe>') && !card.querySelector('svg,iframe'),'panel markup must be text');
      window.confirm=()=>false;await click(button('导入并启用 MCP'));
      assert(!last('mcp.import'),'unconfirmed import');
      window.confirm=message=>message.includes('example')&&message.includes('本机用户权限');
      await click(button('导入并启用 MCP'));
      assert(last('mcp.import')?.input.confirmed,'MCP confirmation missing');
      await click(item('平台不支持'));
      assert(button('接管此系统功能').disabled&&detail().textContent.includes('当前设备不可用'),'unavailable plugin can bind');
      await click(item('停用示例'));
      assert(button('接管此系统功能').disabled&&detail().textContent.includes('请先启用'),'disabled plugin can bind');
      await click(button('启用'));
      assert(!button('接管此系统功能').disabled&&!last('slot.bind'),'enabling must not bind');
      await click(item('示范压缩'));
      assert(detail().querySelector('h2 + .badge').textContent==='替换系统功能'&&group('上下文压缩').textContent.includes('系统默认'),'default state missing');
      assert(group('模型路由').textContent.includes('当前由其他插件接管（其他路由<img>）')
        &&!container.querySelector('img'),'other binding should be literal text');
      await click(group('上下文压缩').querySelector('button'));
      assert(last('slot.bind').input.name==='context.compactor' && last('slot.bind').input.pluginId==='demo'
        && group('上下文压缩').textContent.includes('已由此插件接管')&&state.slots[1].pluginId==='other','slot switch failed');
      await click(button('恢复系统默认'));
      assert(last('slot.bind').input.pluginId===null && group('上下文压缩').querySelector('[role="status"]').textContent==='系统默认','default restore failed');
      const slots=state.slots;
      delete state.slots;render();await tick();
      assert(group('context.compactor').querySelector('button').disabled&&detail().textContent.includes('当前宿主不支持'),'old snapshot must not enable binding');
      state.slots=slots;
      await click(item('测试插件'));
      await click(button('查看工具与运行时机'));
      assert(container.textContent.includes('联网域名') && container.textContent.includes('api.example.org、cdn.example.org'),'network domains are missing');
      assert(container.textContent.includes('source:change') && container.textContent.includes('lookup'),'collaboration entries are missing');
      assert(!detail().textContent.includes('策略插槽') && detail().textContent.includes('tool.before'),'unexpected slots or missing pipeline');
      assert(!container.textContent.includes('读取插件密钥（可选）') && container.textContent.includes('调用已配置的生成模型（可选）'),'optional capability labels');
      assert(container.textContent.includes('回合结束后')&&container.textContent.includes('调用模型前')&&container.textContent.includes('记忆召回')&&container.textContent.includes('保存记忆')&&container.textContent.includes('读取插件密钥'),'plugin runtime information is missing');
      await click(container.querySelector('[aria-label="停用钩子 回合结束后"]'));
      assert(last('plugin.hook.enable').input.hook==='after_turn'&&!last('plugin.hook.enable').input.enabled,'hook toggle did not submit the selected hook');
      assert([...container.querySelectorAll('.settings-row')].some(row=>row.textContent.includes('回合结束后 · 已停用')),'disabled hook state is missing');
      assert([...container.querySelectorAll('.settings-row')].some(row=>row.textContent.includes('调用模型前 · 已启用')),'enabled hook state is missing');
      await click(button('查看本次启动的钩子记录'));
      assert(last('plugin.hooks.list').input.id==='memory'&&container.textContent.includes('完成'),'hook history is missing');
      assert(!control('主动唤醒'),'irrelevant wake policy was shown');
      assert(control('服务').value==='已配置'&&control('插件密钥'),'legacy provider with a saved key should still be selected');
      assert(!last('plugin.secret')&&control('插件密钥').type==='password','secret was loaded before reveal');
      await click(container.querySelector('[aria-label="显示插件密钥"]'));
      assert(last('plugin.secret').input.id==='memory'&&last('plugin.secret').input.key==='key'
        &&control('插件密钥').value==='saved-plugin-secret','plugin reveal used the wrong credential');
      await click(container.querySelector('[aria-label="隐藏插件密钥"]'));
      await click(container.querySelector('[aria-label="复制插件密钥"]'));
      assert(clipboard==='saved-plugin-secret'&&control('插件密钥').type==='password'&&!control('插件密钥').value,'copy exposed or altered the draft');
      change(control('服务'),'免密钥');await tick();
      assert(!control('插件密钥'),'conditional secret field should be hidden');
      change(control('服务'),'已配置');await tick();
      assert(control('插件密钥'),'conditional secret field should return');
      change(control('插件密钥'),'隐藏字段草稿');change(control('服务'),'免密钥');await tick();
      await click(button('保存插件设置'));
      assert(!last('plugin.configure').input.secrets,'hidden conditional secret was submitted');
      change(control('服务'),'已配置');await tick();
      assert(control('插件密钥').value==='隐藏字段草稿','hidden conditional secret draft was lost');
      change(control('插件密钥'),'temporary');
      await click(container.querySelector('[aria-label="显示插件密钥"]'));
      assert(control('插件密钥').type==='text','draft secret did not reveal');
      change(control('插件密钥'),'');await tick();
      assert(control('插件密钥').type==='password'&&container.querySelector('[aria-label="显示插件密钥"]'),'empty secret draft retained the hide toggle');
      await click(button('保存插件设置'));
      assert(!last('plugin.configure').input.secrets&&plugin.secretKeys.includes('key'),'empty password should preserve the saved key');
      await click(button('导入插件'));
      const update={manifest:{...plugin.manifest,version:'2'},source:'globalThis.nexusPlugin={}'};
      await chooseFile(new File([JSON.stringify(update)],'update.json'));
      assert(JSON.parse(control('插件 JSON').value).manifest.version==='2'&&!last('plugin.install'),'JSON review missing');
      await click(button('确认安装或更新'));
      assert(!container.querySelector('dialog')&&last('plugin.install').input.package.manifest.id==='memory' &&plugin.secretKeys.includes('key')&&control('服务').value==='已配置'&&control('插件密钥').placeholder.includes('已保存'),'JSON update did not preserve the saved secret or settings');
      assert(notifications.at(-1).message.includes('原设置与数据已保留'),'update feedback is missing');
      change(control('插件密钥'),'new-secret');await click(container.querySelector('[aria-label="显示插件密钥"]'));
      await click(button('保存插件设置'));
      assert(last('plugin.configure').input.secrets.key==='new-secret'&&control('插件密钥').type==='password'
        &&container.querySelector('[aria-label="显示插件密钥"]'),'saving a visible draft retained the hide toggle');
      await click(container.querySelector('[aria-label="显示插件密钥"]'));
      assert(control('插件密钥').type==='text'&&control('插件密钥').value,'the saved secret required a second click to reveal');
      change(control('插件密钥'),'typed-before-error');failSave=true;
      await click(button('保存插件设置'));
      assert(control('插件密钥').value==='typed-before-error'&&notifications.at(-1).kind==='error','failed save lost the draft or error');
      failSave=false;change(control('保存时清除已保存的密钥'),true);await tick();
      assert(control('插件密钥').disabled,'secret input should be disabled while clearing');
      await click(button('保存插件设置'));
      assert(last('plugin.configure').input.secrets.key===''&&!plugin.secretKeys.includes('key'),'explicit clear was not submitted');
      assert(notifications.at(-1).message==='插件设置已保存。','save feedback is missing');
      await click(button('导入插件'));
      assert(control('插件文件').accept.includes('.zip')&&control('插件文件').accept.includes('.json'),'file picker missing');
      await chooseFile(new File([new Uint8Array(4*1024*1024+1)],'oversize.zip'));
      assert(button('确认安装或更新').disabled&&container.querySelector('dialog [role="alert"]').textContent.includes('4 MiB'),'ZIP cap missing');
      const zip=zipSync({'manifest.json':strToU8(JSON.stringify({id:'zip',name:'压缩包示例',version:'1',slots:{'context.compactor':'compact'}})),
        'plugin.js':strToU8('globalThis.nexusPlugin={}')} );
      const bindingBeforeInstall=last('slot.bind');
      await chooseFile(new File([zip],'fixture.zip'));
      assert(JSON.parse(control('插件 JSON').value).manifest.id==='zip'&&!item('压缩包示例'),'ZIP did not unpack for review');
      await click(button('确认安装或更新'));
      assert(last('plugin.install').input.package.manifest.id==='zip'&&item('压缩包示例').ariaPressed==='true','ZIP installation failed');
      assert(last('slot.bind')===bindingBeforeInstall&&button('接管此系统功能').disabled
        &&detail().textContent.includes('暂不可接管'),'installation implicitly bound or allowed a missing candidate');
      await click(button('导入插件'));
      change(control('插件 JSON'),JSON.stringify({manifest:{id:'imported',name:'导入插件',version:'1',
        fields:[{key:'one',label:'字段一',type:'text'},{key:'two',label:'字段二',type:'text'},
          {key:'amount',label:'数量',type:'number'},{key:'otherSecret',label:'第二密钥',type:'password'}],
        pages:[{id:'one',title:'第一页',fields:['one']},{id:'two',title:'第二页',fields:['two','amount','otherSecret']}]},
        source:'globalThis.nexusPlugin = {}'}));
      await click(button('确认安装或更新'));
      assert(last('plugin.install').input.package.manifest.id==='imported'&&container.textContent.includes('导入插件'),'JSON installation did not add the imported plugin');
      assert(container.querySelector('.settings-plugin-item[aria-pressed="true"]')?.textContent.includes('导入插件')&&notifications.at(-1).message==='插件已安装。','imported plugin was not selected or acknowledged');
      change(control('字段二'),'第二页草稿');change(control('数量'),'');change(control('第二密钥'),'未提交密钥');
      await click(button('第一页'));change(control('字段一'),'第一页内容');
      const imported=state.plugins.find(item=>item.manifest.id==='imported');
      imported.config.two='外部更新';
      await click(button('保存插件设置'));
      assert(JSON.stringify(last('plugin.configure').input.config)==='{"one":"第一页内容"}','saving a page sent hidden configuration');
      assert(!last('plugin.configure').input.secrets&&imported.config.two==='外部更新','saving a page overwrote invisible data');
      await click(button('第二页'));
      assert(control('字段二').value==='第二页草稿'&&control('数量').value===''&&control('第二密钥').value==='未提交密钥','saving another page cleared drafts');
      change(control('数量'),'7');await click(button('保存插件设置'));
      assert(last('plugin.configure').input.config.two==='第二页草稿'&&last('plugin.configure').input.config.amount===7,'second page values were not saved');
      assert(last('plugin.configure').input.secrets.otherSecret==='未提交密钥','second page secret draft was not saved');
    }
    run().then(()=>{document.querySelector('#result').textContent='PASS';},error=>{document.querySelector('#result').textContent='FAIL: '+(error.stack||error);});
  `;
  const result = await build({
    stdin: {
      contents: fixture,
      resolveDir: process.cwd(),
      sourcefile: "plugin-fixture.ts",
      loader: "ts",
    },
    bundle: true,
    platform: "browser",
    target: "es2022",
    write: false,
    format: "iife",
    jsx: "automatic",
    loader: { ".css": "empty" },
    logLevel: "silent",
  });
  const temporary = mkdtempSync(join(tmpdir(), "nexus-plugin-ui-"));
  const pathInsideTemp = relative(resolve(tmpdir()), resolve(temporary));
  assert.ok(
    pathInsideTemp &&
      pathInsideTemp !== ".." &&
      !pathInsideTemp.startsWith(`..${sep}`) &&
      !isAbsolute(pathInsideTemp),
  );
  const script = result.outputFiles[0].text.replace(
    /<\/script/gi,
    "<\\/script",
  );
  const html = `<!doctype html><meta charset="utf-8"><div id="app"></div><pre id="result">PENDING</pre><script>${script}</script>`;
  const server = createServer((_request, response) =>
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const chrome = spawn(
    browser,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-background-networking",
      "--no-first-run",
      "--remote-debugging-port=0",
      `--user-data-dir=${join(temporary, "profile")}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let socket;
  try {
    const port = await new Promise((resolvePort, reject) => {
      let stderr = "";
      const timeout = setTimeout(() => reject(Error(`Chrome startup timed out: ${stderr}`)), 10000);
      chrome.once("error", (error) => { clearTimeout(timeout); reject(error); });
      chrome.stderr.on("data", (chunk) => {
        stderr += chunk;
        const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
        if (match) { clearTimeout(timeout); resolvePort(Number(match[1])); }
      });
    });
    const [target] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await once(socket, "open");
    let id = 0;
    const pending = new Map();
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const finish = pending.get(message.id);
      if (finish) { pending.delete(message.id); finish(message); }
    };
    const send = (method, params = {}) => new Promise((resolveMessage, reject) => {
      const next = ++id;
      const timeout = setTimeout(() => { pending.delete(next); reject(Error(`Chrome timed out: ${method}`)); }, 20000);
      pending.set(next, (message) => {
        clearTimeout(timeout);
        if (message.error) reject(Error(message.error.message));
        else resolveMessage(message.result);
      });
      socket.send(JSON.stringify({ id: next, method, params }));
    });
    await send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/` });
    const outcome = await send("Runtime.evaluate", {
      expression: `new Promise(resolve=>{const deadline=Date.now()+15000;const poll=()=>{const value=document.querySelector('#result')?.textContent;if(value==='PASS'||value?.startsWith('FAIL:')||Date.now()>deadline)resolve(value??'fixture did not load');else setTimeout(poll,20);};poll();})`,
      awaitPromise: true,
      returnByValue: true,
    });
    assert.equal(
      outcome.result.value,
      "PASS",
      outcome.result.value ?? "browser fixture did not finish",
    );
  } finally {
    socket?.close();
    if (chrome.exitCode === null && chrome.signalCode === null) {
      const exit = once(chrome, "exit");
      chrome.kill();
      await exit;
    }
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(temporary, { recursive: true, force: true });
  }
});
