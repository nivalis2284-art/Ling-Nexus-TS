import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";

test("React plugin settings preserve secrets and drafts, and support hooks and installation", async () => {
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
      slots:{'model.router':'route'},middleware:[{name:'tool.before',handler:'before'}],
      capabilities:['secret.get'],optionalCapabilities:['secret.get','model.generate'],fields:[{key:'service',label:'服务',type:'select',options:['免密钥','已配置']},
        {key:'key',label:'插件密钥',type:'password',visibleWhen:{key:'service',equals:'已配置'}}],
      pages:[{id:'settings',title:'设置',description:'<img src=x onerror=alert(1)> 使用说明',fields:['key']}],
      tools:[{name:'remember_note',handler:'remember',description:'保存记忆',inputSchema:{},readOnly:false,mutatesWorkspace:false,scopes:['main']}],
      hooks:{after_turn:'afterTurn',before_model_call:'beforeCall'},prompts:{recall:'recall'}},
      enabled:true,available:true,config:{},secretKeys:['key'],wakePolicy:'off'};
    const state = {platform:'desktop',plugins:[plugin],samples:[{id:'memory',name:'测试插件'}]};
    state.slots = [{name:'context.compactor',label:'上下文压缩',pluginId:null,candidates:[{id:'demo',name:'示范压缩'}]}];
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
      if(action==='plugin.install' && input.sampleId){
        plugin={...plugin,manifest:{...plugin.manifest,version:'2'},config:{...plugin.config},secretKeys:[...plugin.secretKeys]};
        state.plugins=state.plugins.map(item=>item.manifest.id===plugin.manifest.id ? plugin : item);
      }
      if(action==='plugin.install' && input.package){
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
    async function run(){
      render();await tick();
      assert(container.textContent.includes('<img src=x onerror=alert(1)> 使用说明')&&!container.querySelector('img'),'description must be displayed as literal text');
      assert(container.textContent.includes('系统机制接管') && button('系统默认').ariaPressed==='true','default slot state missing');
      await click(button('打开面板'));
      const card=container.querySelector('section.plugin-view');
      assert(card?.textContent.includes('<svg') && card.textContent.includes('<iframe>') && !card.querySelector('svg,iframe'),'panel markup must be text');
      window.confirm=()=>false;await click(button('导入并启用 MCP'));
      assert(!last('mcp.import'),'unconfirmed import');
      window.confirm=message=>message.includes('example')&&message.includes('本机用户权限');
      await click(button('导入并启用 MCP'));
      assert(last('mcp.import')?.input.confirmed,'MCP confirmation missing');
      await click(button('示范压缩'));
      assert(last('slot.bind').input.name==='context.compactor' && last('slot.bind').input.pluginId==='demo'
        && button('示范压缩').ariaPressed==='true','slot switch failed');
      await click(button('系统默认'));
      assert(last('slot.bind').input.pluginId===null && button('系统默认').ariaPressed==='true','default restore failed');
      await click(button('查看工具与运行时机'));
      assert(container.textContent.includes('联网域名') && container.textContent.includes('api.example.org、cdn.example.org'),'network domains are missing');
      assert(container.textContent.includes('source:change') && container.textContent.includes('lookup'),'collaboration entries are missing');
      assert(container.textContent.includes('model.router') && container.textContent.includes('tool.before'),'strategy and pipeline declarations are missing');
      assert(!container.textContent.includes('读取插件密钥（可选）') && container.textContent.includes('调用已配置的生成模型（可选）'),'optional capability labels');
      assert(container.textContent.includes('回合结束后')&&container.textContent.includes('调用模型前')&&container.textContent.includes('记忆召回')&&container.textContent.includes('保存记忆')&&container.textContent.includes('读取插件密钥'),'plugin runtime information is missing');
      await click(container.querySelector('[aria-label="停用钩子 回合结束后"]'));
      assert(last('plugin.hook.enable').input.hook==='after_turn'&&!last('plugin.hook.enable').input.enabled,'hook toggle did not submit the selected hook');
      assert([...container.querySelectorAll('.settings-row')].some(row=>row.textContent.includes('回合结束后 · 已停用')),'disabled hook state is missing');
      assert([...container.querySelectorAll('.settings-row')].some(row=>row.textContent.includes('调用模型前 · 已启用')),'enabled hook state is missing');
      await click(button('查看本次启动的钩子记录'));
      assert(last('plugin.hooks.list').input.id==='memory'&&container.textContent.includes('完成'),'hook history is missing');
      assert(!control('主动唤醒'),'irrelevant wake policy was shown');
      assert(button('更新测试插件'),'installed sample was not identified as an update');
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
      await click(button('更新测试插件'));
      assert(last('plugin.install').input.sampleId==='memory'&&plugin.secretKeys.includes('key')&&control('服务').value==='已配置'&&control('插件密钥').placeholder.includes('已保存'),'sample update did not preserve the saved secret or settings');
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
      await click(button('从 JSON 或 ZIP 文件安装，也可粘贴 JSON'));
      const picker=control('插件文件'), transfer=new DataTransfer();
      assert(picker.accept.includes('.zip'),'zip file picker missing');
      const zip=zipSync({'manifest.json':strToU8(JSON.stringify({id:'zip',name:'压缩包示例',version:'1'})),
        'plugin.js':strToU8('globalThis.nexusPlugin={}')} );
      transfer.items.add(new File([zip],'fixture.zip'));
      picker.files=transfer.files;picker.dispatchEvent(new Event('change',{bubbles:true}));
      for(let i=0;i<50&&!control('插件 JSON').value;i++)await tick();
      assert(JSON.parse(control('插件 JSON').value).manifest.id==='zip','ZIP did not unpack into review field');
      change(control('插件 JSON'),JSON.stringify({manifest:{id:'imported',name:'导入插件',version:'1',
        fields:[{key:'one',label:'字段一',type:'text'},{key:'two',label:'字段二',type:'text'},
          {key:'amount',label:'数量',type:'number'},{key:'otherSecret',label:'第二密钥',type:'password'}],
        pages:[{id:'one',title:'第一页',fields:['one']},{id:'two',title:'第二页',fields:['two','amount','otherSecret']}]},
        source:'globalThis.nexusPlugin = {}'}));
      await click(button('安装 JSON 插件'));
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
  try {
    const page = join(temporary, "index.html");
    const script = result.outputFiles[0].text.replace(
      /<\/script/gi,
      "<\\/script",
    );
    writeFileSync(
      page,
      `<!doctype html><meta charset="utf-8"><div id="app"></div><pre id="result">PENDING</pre><script>${script}</script>`,
    );
    const chrome = spawnSync(
      browser,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-background-networking",
        "--no-first-run",
        `--user-data-dir=${join(temporary, "profile")}`,
        "--virtual-time-budget=3000",
        "--dump-dom",
        pathToFileURL(page).href,
      ],
      { encoding: "utf8", timeout: 20000, maxBuffer: 5_000_000 },
    );
    assert.equal(chrome.status, 0, chrome.stderr || String(chrome.error));
    const match = /<pre id="result">([^<]*)<\/pre>/.exec(chrome.stdout);
    assert.equal(
      match?.[1],
      "PASS",
      match?.[1] ?? "browser fixture did not finish",
    );
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
