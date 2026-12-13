import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomInt } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { strToU8, zipSync } from 'fflate';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const serverEntry = join(root, 'dist', 'desktop', 'server.js');
const names = process.platform === 'win32' ? ['chrome.exe', 'msedge.exe'] : ['chromium', 'chromium-browser', 'google-chrome'];
const candidates = [process.env.CHROME_PATH,
  ...(process.platform === 'win32' ? [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ] : []),
  ...(process.env.PATH ?? '').split(delimiter).flatMap(directory => names.map(name => join(directory, name))),
];
const executable = candidates.find(candidate => candidate && existsSync(candidate));
if (!executable) throw new Error('找不到 Chrome、Chromium 或 Edge，请设置 CHROME_PATH。');
if (!existsSync(serverEntry)) throw new Error('缺少 dist/desktop/server.js，请先运行 npm run build。');

async function waitFor(description, read, timeout = 15_000, signal) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) { lastError = error; }
    await delay(50, undefined, {signal});
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ''}`);
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  let timer;
  try {
    await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Child process did not exit')), 5_000); })]);
  } finally { clearTimeout(timer); }
}

async function startDesktop(home, workspace, port = randomInt(49_152, 65_536), forceDefault = false) {
  const child = spawn(process.execPath, [serverEntry, '--home', home, '--workspace', workspace, '--port', String(port),
    ...(forceDefault ? ['--default-ui'] : [])], {stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
  let output = '';
  let errors = '';
  const startup = new AbortController();
  child.stdout.on('data', chunk => { output += String(chunk); });
  child.stderr.on('data', chunk => { errors += String(chunk); });
  try {
    const result = await Promise.race([waitFor('desktop server startup', () => {
      const match = /Nexus (http:\/\/127\.0\.0\.1:\d+)\/login\?token=([^\s]+)/.exec(output);
      return match && {child, base: match[1], token: match[2]};
    }, 15_000, startup.signal), once(child, 'exit').then(() => undefined)]);
    if (!result) throw new Error(`Desktop server exited: ${errors}`);
    return result;
  } catch (error) {
    await stop(child).catch(() => {});
    throw error;
  } finally {
    startup.abort();
  }
}

async function call(instance, action, input = {}) {
  const response = await fetch(`${instance.base}/api/call`, {
    method: 'POST', headers: {'content-type': 'application/json', authorization: `Bearer ${instance.token}`},
    body: JSON.stringify({action, input}), signal: AbortSignal.timeout(10_000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${action}: ${data.error ?? response.status}`);
  return data.result;
}

async function startBrowser(profile) {
  const child = spawn(executable, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    ...(process.platform === 'linux' && process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], {stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true});
  let output = '';
  child.stderr.on('data', chunk => { output += String(chunk); });
  try {
    const port = await waitFor('Chrome DevTools', () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Browser exited: ${output}`);
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(output);
      return match && Number(match[1]);
    });
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {method: 'PUT'})).json();
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((finish, reject) => {
      socket.addEventListener('open', finish, {once: true});
      socket.addEventListener('error', reject, {once: true});
    });
    let nextId = 1;
    const pending = new Map();
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (!message.id || !pending.has(message.id)) return;
      const {finish, reject} = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else finish(message.result);
    });
    socket.addEventListener('close', () => {
      for (const {reject} of pending.values()) reject(new Error('Chrome DevTools connection closed'));
      pending.clear();
    });
    const send = (method, params = {}) => new Promise((finish, reject) => {
      const id = nextId++;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chrome DevTools ${method} timed out`));
      }, 15_000);
      pending.set(id, {
        finish: result => { clearTimeout(timeout); finish(result); },
        reject: error => { clearTimeout(timeout); reject(error); },
      });
      socket.send(JSON.stringify({id, method, params}));
    });
    await send('Runtime.enable');
    await send('Page.enable');
    await send('DOM.enable');
    return {child, socket, send};
  } catch (error) {
    await stop(child).catch(() => {});
    throw error;
  }
}

async function evaluate(browser, fn, ...args) {
  const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
  const result = await browser.send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}

async function navigate(browser, url) {
  const result = await browser.send('Page.navigate', {url});
  assert(!result.errorText, result.errorText);
  await waitFor('page navigation', () => evaluate(browser, () => document.readyState === 'complete'));
}

async function visibleText(browser, text) {
  return evaluate(browser, text => document.body?.innerText.includes(text) ?? false, text);
}

async function waitText(browser, text) {
  await waitFor(`visible text ${text}`, () => visibleText(browser, text));
}

async function click(browser, find, ...args) {
  const expression = `(() => {
    const node = (${find.toString()})(...${JSON.stringify(args)});
    if (!node || node.disabled) return null;
    node.scrollIntoView({block: 'center', inline: 'nearest'});
    const box = node.getBoundingClientRect();
    return box.width && box.height ? {x: box.left + box.width / 2, y: box.top + box.height / 2} : null;
  })()`;
  const point = await waitFor('clickable control', async () => {
    const result = await browser.send('Runtime.evaluate', {expression, returnByValue: true});
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  });
  await browser.send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
  await browser.send('Input.dispatchMouseEvent', {type: 'mousePressed', button: 'left', clickCount: 1, ...point});
  await browser.send('Input.dispatchMouseEvent', {type: 'mouseReleased', button: 'left', clickCount: 1, ...point});
}

const button = text => [...document.querySelectorAll('button')].find(node =>
  node.getClientRects().length && (node.textContent.trim() === text || node.getAttribute('aria-label') === text || node.title === text));

async function clickButton(browser, text) { await click(browser, button, text); }

async function fill(browser, label, value) {
  await click(browser, label => {
    const field = [...document.querySelectorAll('label')].find(node => node.querySelector('span')?.textContent.trim() === label);
    return field?.querySelector('input,textarea');
  }, label);
  const modifier = process.platform === 'darwin' ? 4 : 2;
  await browser.send('Input.dispatchKeyEvent', {type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: modifier});
  await browser.send('Input.dispatchKeyEvent', {type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: modifier});
  await browser.send('Input.insertText', {text: value});
}

async function chooseFile(browser, file) {
  const {root: document} = await browser.send('DOM.getDocument', {depth: -1});
  const {nodeId} = await browser.send('DOM.querySelector', {nodeId: document.nodeId, selector: 'input[type="file"][accept*="zip"]'});
  assert(nodeId, 'ZIP file input was not rendered');
  await browser.send('DOM.setFileInputFiles', {nodeId, files: [file]});
}

async function screenshot(browser, directory, name) {
  const image = await browser.send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
  await writeFile(join(directory, `${name}.png`), Buffer.from(image.data, 'base64'));
}

function archive(id, name, source, version = '1.0.0') {
  const manifest = {id, name, version, description: '浏览器集成测试前端包', author: 'Nexus E2E',
    entry: 'entry.js', styles: ['style.css'], apiVersion: 1, platforms: ['desktop', 'android']};
  return zipSync({
    'manifest.json': strToU8(JSON.stringify(manifest)),
    'entry.js': strToU8(source),
    'fragment.js': strToU8('export const fragment = "module asset loaded";'),
    'style.css': strToU8('.e2e-pack-proof { color: rgb(12, 85, 160); }'),
    'badge.svg': strToU8('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="black"/></svg>'),
  });
}

const goodPack = `import {fragment} from './fragment.js';
export async function mount(container, host) {
  const snapshot = await host.channel.call('snapshot');
  window.__e2eFrontendChannel = host.channel;
  const title = document.createElement('h1');
  title.className = 'e2e-pack-proof';
  title.textContent = 'E2E good frontend';
  const detail = document.createElement('p');
  detail.textContent = [fragment, host.platform, host.pack.id, snapshot.platform].join(' / ');
  const badge = document.createElement('img');
  badge.alt = 'E2E pack asset';
  badge.src = new URL('./badge.svg', import.meta.url).href;
  const restore = document.createElement('button');
  restore.textContent = '返回默认界面';
  restore.onclick = () => void host.useDefaultFrontend();
  const reload = document.createElement('button');
  reload.textContent = '重新加载前端';
  reload.onclick = () => host.reloadFrontend();
  container.replaceChildren(title, detail, badge, restore, reload);
  setTimeout(() => { title.dataset.fixtureReady = 'true'; }, 1000);
}`;
const syncPack = `export function mount() { throw new Error('E2E synchronous startup failure'); }`;
const asyncPack = `export async function mount(container) {
  container.textContent = 'E2E asynchronous frontend starting';
  await Promise.resolve();
  throw new Error('E2E asynchronous startup failure');
}`;
const runtimePack = `export function mount(container, host) {
  history.replaceState(null, '', '/runtime/path?custom=1#/chat');
  const draft = document.createElement('textarea');
  draft.setAttribute('aria-label', 'E2E 草稿');
  const crash = document.createElement('button');
  crash.textContent = '触发运行错误';
  crash.onclick = () => { throw new Error('E2E runtime failure'); };
  const restore = document.createElement('button');
  restore.textContent = '返回默认界面';
  restore.onclick = () => void host.useDefaultFrontend();
  container.append('E2E runtime frontend', draft, crash, restore);
}`;
const emptyPack = `export function mount(container) { container.append(document.createComment('empty')); }`;
const overwritePrompt = '请覆盖 overwrite.txt 并报告结果。';
const overwriteBefore = '覆盖前第一行\n覆盖前第二行\n';
const overwriteEnd = '覆盖后最后一行 ' + '长'.repeat(500);
const overwriteAfter = '覆盖后新内容\n' + ('保留验证'.repeat(20) + '\n').repeat(220) + overwriteEnd + '\n';
const lingyuPrompt = '请在灵玉工作台写入 lingyu.txt 并报告。';

async function modelFixture(request, response, observations) {
  if (request.url?.startsWith('/csp-probe')) {
    observations.cspRequests.push({method: request.method, url: request.url});
    response.writeHead(200, {'content-type': 'text/plain', 'access-control-allow-origin': '*'}).end('probe reached');
    return;
  }
  if (request.method === 'GET' && request.url === '/v1/models') {
    observations.list.push({authorization: request.headers.authorization});
    response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({data: [{id: 'fixture-model'}, {id: 'fixture-alternate'}]}));
    return;
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404).end('Unknown fixture endpoint');
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  observations.generations.push({body, authorization: request.headers.authorization});
  const lastInput = body.messages.findLast(message => message.role === 'user')?.content;
  if (lastInput === lingyuPrompt) {
    if (body.messages.some(message => message.role === 'tool' && message.tool_call_id === 'lingyu-write')) {
      response.writeHead(200, {'content-type': 'text/event-stream'});
      for (const delta of [{reasoning_content: '核对写入结果'}, {content: '### 灵玉流式答复\n\n'}, {content: '**写入通过**'}]) {
        response.write(`data: ${JSON.stringify({choices: [{index: 0, delta, finish_reason: null}]})}\n\n`);
        await delay(40);
      }
      response.end(`data: ${JSON.stringify({choices: [{index: 0, delta: {}, finish_reason: 'stop'}]})}\n\ndata: [DONE]\n\n`);
    } else {
      const tool_calls = [{id: 'lingyu-write', type: 'function', function: {name: 'write',
        arguments: JSON.stringify({path: 'lingyu.txt', content: '灵玉验收\n'})}}];
      response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({choices: [{message: {content: null, tool_calls}, finish_reason: 'tool_calls'}]}));
    }
    return;
  }
  const overwrite = lastInput === overwritePrompt;
  const hasToolResult = body.messages.some(message => message.role === 'tool' && (!overwrite || message.tool_call_id === 'fixture-write'));
  const message = overwrite
    ? hasToolResult
      ? {content: '覆盖完成，已写入新内容。'}
      : {content: null, tool_calls: [{id: 'fixture-write', type: 'function', function: {name: 'write',
        arguments: JSON.stringify({path: 'overwrite.txt', content: overwriteAfter})}}]}
    : hasToolResult
      ? {content: ++observations.answers === 1 ? '首轮完成，文件已经修改。' : '重新生成的答复，保留了工具结果。', reasoning_content: '先检查实际结果'}
      : {content: null, tool_calls: [{id: 'fixture-edit', type: 'function', function: {name: 'edit',
        arguments: JSON.stringify({path: 'fixture.txt', oldText: '旧内容', newText: '新内容'})}}]};
  response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({choices: [{message,
    finish_reason: hasToolResult ? 'stop' : 'tool_calls'}], usage: {prompt_tokens: 42, completion_tokens: 12}}));
}

async function checkBadges(browser, selector) {
  const sizes = await evaluate(browser, selector => [...document.querySelectorAll(selector)].map(node => {
    const {width, height} = node.getBoundingClientRect();
    return [width, height, parseFloat(getComputedStyle(node).borderRadius) >= width / 2];
  }), selector);
  assert(sizes.length, selector);
  for (const size of sizes) assert.deepEqual(size, [32, 32, true], selector);
}

async function ensureSidebar(browser) {
  await waitFor('sidebar available after viewport change', () => evaluate(browser, () => {
    const workbench = document.querySelector('.workbench');
    if (!workbench || workbench.hasAttribute('data-compact') !== matchMedia('(max-width: 820px)').matches) return false;
    if (workbench.dataset.sidebar === 'closed') {
      const toggle = workbench.querySelector('button[aria-label="打开侧栏"]');
      if (toggle?.getClientRects().length) toggle.click();
      return false;
    }
    const sidebar = workbench.querySelector('.sidebar-slot');
    const box = sidebar?.getBoundingClientRect();
    return box && !sidebar.inert && box.left >= -1 && box.right <= innerWidth + 1;
  }));
}

async function openSettings(browser, section = '界面') {
  if (!await evaluate(browser, () => Boolean(document.querySelector('.settings-navigation')?.getClientRects().length))) {
    await ensureSidebar(browser);
    await clickButton(browser, '设置');
  }
  await click(browser, section => [...document.querySelectorAll('.settings-navigation button')]
    .find(node => node.textContent.trim() === section), section);
  await waitText(browser, section === '界面' ? '界面与前端包' : '提供商与模型');
}

async function selectPack(browser, name) {
  await click(browser, name => {
    const item = [...document.querySelectorAll('.settings-item')].find(node => node.querySelector('strong')?.textContent.trim() === name);
    return [...(item?.querySelectorAll('button') ?? [])].find(node => ['使用', '重试已保存界面', '保存选择'].includes(node.textContent.trim()));
  }, name);
}

async function expectGoodPack(browser) {
  await waitText(browser, 'E2E good frontend');
  await waitFor('third-party module, CSS and image assets', () => evaluate(browser, () => {
    const heading = document.querySelector('.e2e-pack-proof');
    const image = document.querySelector('img[alt="E2E pack asset"]');
    return heading?.dataset.fixtureReady === 'true' && getComputedStyle(heading).color === 'rgb(12, 85, 160)' && image?.complete && image.naturalWidth === 16 &&
      document.body.textContent.includes('module asset loaded / desktop / e2e-good / desktop');
  }));
}

async function assertNoBlankToolRows(browser) {
  const emptyRows = await evaluate(browser, () => [...document.querySelectorAll('.conversation-message.tool')]
    .filter(row => row.getClientRects().length && getComputedStyle(row).visibility !== 'hidden')
    .filter(row => ![...row.childNodes].some(node => {
      if (node.nodeType === Node.TEXT_NODE) return Boolean(node.textContent.trim());
      if (!(node instanceof HTMLElement) || node.matches('.conversation-message-label, .conversation-message-actions')) return false;
      return Boolean(node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden' && node.innerText.trim());
    }))
    .map(row => row.outerHTML));
  assert.deepEqual(emptyRows, [], `Visible tool messages have no content: ${emptyRows.join('\n')}`);
}

async function viewports(browser, artifacts) {
  const problems = [];
  for (const [label, width, height] of [['desktop', 1440, 900], ['mobile', 390, 844]]) {
    const backgrounds = {};
    await browser.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false});
    for (const theme of ['light', 'dark']) {
      await browser.send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: theme}]});
      await delay(250);
      const state = await evaluate(browser, () => {
        const rect = node => {
          if (!node) return null;
          const box = node.getBoundingClientRect();
          return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
        };
        const stage = document.querySelector('.workspace-stage');
        let background = '';
        for (let node = stage; node; node = node.parentElement) {
          const value = getComputedStyle(node).backgroundColor;
          if (value !== 'transparent' && value !== 'rgba(0, 0, 0, 0)') { background = value; break; }
        }
        if (!background) background = getComputedStyle(document.body).backgroundColor;
        return {width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth,
          dark: matchMedia('(prefers-color-scheme: dark)').matches, background,
          composer: rect(document.querySelector('textarea[aria-label="消息"]')),
          sidebar: rect(document.querySelector('.sidebar-slot')), stage: rect(stage),
          navigationButton: rect(document.querySelector('button[aria-label="打开侧栏"]'))};
      });
      await screenshot(browser, artifacts, `${label}-${theme}`);
      if (state.width !== width || state.height !== height || state.dark !== (theme === 'dark')) {
        problems.push(`${label} ${theme} viewport or color-scheme emulation was not applied`);
      }
      if (state.scrollWidth > width + 1) problems.push(`${label} ${theme} page overflows horizontally`);
      const box = state.composer;
      if (!box || box.width < 100 || box.height < 20 || box.top < 0 || box.bottom > height || box.left < 0 || box.right > width) {
        problems.push(`${label} ${theme} message composer is outside the viewport: ${JSON.stringify(box)}`);
      }
      if (label === 'desktop' && (!state.sidebar || state.sidebar.width < 160 || state.sidebar.width > 360 ||
          !state.stage || state.stage.left < 160 || state.stage.height < height - 8)) {
        problems.push(`${label} ${theme} workspace does not have a full-height sidebar and stage`);
      }
      if (label === 'mobile' && (!state.stage || state.stage.left > 4 || !state.navigationButton ||
          state.navigationButton.top < 0 || state.navigationButton.bottom > height)) {
        problems.push(`${label} ${theme} workspace or navigation control is outside the mobile viewport`);
      }
      await checkBadges(browser, '.entity-trigger .entity-badge');
      backgrounds[theme] = state.background;
    }
    if (backgrounds.light === backgrounds.dark) problems.push(`${label} light and dark themes use the same workspace background (${backgrounds.light})`);
  }
  try {
    await clickButton(browser, '打开上下文');
    await waitText(browser, '上下文占用');
    await waitFor('mobile drawer animation', () => evaluate(browser, () => {
      const box = document.querySelector('.workspace-drawer')?.getBoundingClientRect();
      return box && box.left >= -1 && box.right <= innerWidth + 1;
    }));
    const drawer = await evaluate(browser, () => {
      const node = document.querySelector('.workspace-drawer');
      const rect = node?.getBoundingClientRect();
      return rect && {role: node.getAttribute('role'), left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom};
    });
    if (!drawer || drawer.role !== 'dialog' || drawer.left < -1 || drawer.right > 391 || drawer.top < -1 || drawer.bottom > 845) {
      problems.push(`mobile context drawer is not contained in the viewport: ${JSON.stringify(drawer)}`);
    }
    await screenshot(browser, artifacts, 'mobile-context');
    await clickButton(browser, '关闭面板');
    await waitFor('mobile drawer to close', () => evaluate(browser, () => document.querySelector('.workbench')?.getAttribute('data-drawer') === 'closed'));
  } catch (error) { problems.push(`mobile context interaction failed: ${error.message}`); }
  try {
    await clickButton(browser, '打开侧栏');
    await waitFor('mobile navigation drawer', () => evaluate(browser, () => {
      const sidebar = document.querySelector('.sidebar-slot');
      const box = sidebar?.getBoundingClientRect();
      return document.querySelector('.workbench')?.getAttribute('data-sidebar') === 'open' && box && box.left >= -1 && box.right <= innerWidth + 1;
    }));
    await screenshot(browser, artifacts, 'mobile-navigation');
    await clickButton(browser, '收起侧栏');
    await waitFor('mobile navigation to close', () => evaluate(browser, () => document.querySelector('.workbench')?.getAttribute('data-sidebar') === 'closed'));
  } catch (error) { problems.push(`mobile navigation interaction failed: ${error.message}`); }
  await browser.send('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});
  await browser.send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: 'light'}]});
  return problems;
}

const temporary = await mkdtemp(join(tmpdir(), 'nexus-frontend-e2e-'));
const artifacts = process.env.NEXUS_E2E_ARTIFACTS ? resolve(process.env.NEXUS_E2E_ARTIFACTS)
  : await mkdtemp(join(tmpdir(), 'nexus-frontend-e2e-artifacts-'));
const home = join(temporary, 'data');
const workspace = join(temporary, 'workspace');
const profile = join(temporary, 'chrome');
await Promise.all([mkdir(artifacts, {recursive: true}), mkdir(workspace, {recursive: true}), mkdir(profile, {recursive: true})]);
await writeFile(join(workspace, 'fixture.txt'), '旧内容\n');
await writeFile(join(workspace, 'overwrite.txt'), overwriteBefore);
const packs = [
  ['good.zip', 'e2e-good', 'E2E 正常前端', goodPack],
  ['bad-sync.zip', 'e2e-sync', 'E2E 同步故障', syncPack],
  ['bad-async.zip', 'e2e-async', 'E2E 异步故障', asyncPack],
  ['runtime.zip', 'e2e-runtime', 'E2E 运行时故障', runtimePack],
  ['empty.zip', 'e2e-empty', 'E2E 空白界面', emptyPack],
];
for (const [file, id, name, source] of packs) await writeFile(join(temporary, file), archive(id, name, source));
const observations = {list: [], generations: [], cspRequests: [], answers: 0};
const upstream = createServer((request, response) => {
  void modelFixture(request, response, observations).catch(error => response.writeHead(500).end(String(error)));
});
let instance;
let browser;
try {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  instance = await startDesktop(home, workspace);
  browser = await startBrowser(profile);
  await browser.send('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});
  await navigate(browser, `${instance.base}/login?token=${encodeURIComponent(instance.token)}`);
  await waitText(browser, '给你的第一位伙伴起个名字。');
  assert.equal(await evaluate(browser, () => !!document.querySelector('.workbench')), false);
  assert.equal(await evaluate(browser, () => document.activeElement?.getAttribute('placeholder')), '例如：灵');
  await screenshot(browser, artifacts, 'entity-onboarding');
  await fill(browser, '个体名称', '小墨');
  await browser.send('Input.dispatchKeyEvent', {type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13});
  await browser.send('Input.dispatchKeyEvent', {type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13});
  await waitFor('built-in frontend mount', () => evaluate(browser, () => Boolean(document.querySelector('textarea[aria-label="消息"]'))));

  assert.deepEqual(await evaluate(browser, () => [
    document.querySelector('.stage-title')?.textContent, document.querySelector('.sidebar-main button')?.textContent,
    document.querySelector('.conversation-empty .entity-badge')?.textContent,
    document.querySelector('textarea[aria-label="消息"]')?.placeholder, document.title,
  ]), ['小墨', '小墨', '小', '给 小墨 发消息…', '小墨 — Nexus']);
  await openSettings(browser, '服务商与模型');
  await fill(browser, '提供商名称', '本地测试服务');
  await fill(browser, '接口地址', `http://127.0.0.1:${address.port}/v1`);
  await fill(browser, 'API Key', 'browser-e2e-key');
  await clickButton(browser, '测试连接');
  await waitFor('provider connectivity request', () => observations.list.length >= 1);
  await waitText(browser, '连接测试成功。');
  await clickButton(browser, '拉取模型列表');
  await waitFor('provider model choices', () => evaluate(browser, () =>
    [...document.querySelectorAll('.settings-model-results button')].some(option => option.textContent.trim() === 'fixture-model')));
  await clickButton(browser, 'fixture-model');
  await clickButton(browser, '保存提供商');
  await waitFor('saved provider card', () => evaluate(browser, () => [...document.querySelectorAll('.settings-section h3')]
    .some(heading => heading.textContent.trim() === '本地测试服务')));
  const savedCalls = observations.list.length;
  const savedProviderButton = text => {
    const card = [...document.querySelectorAll('.settings-section')].find(node => node.querySelector('h3')?.textContent.trim() === '本地测试服务');
    return [...(card?.querySelectorAll('button') ?? [])].find(node => node.textContent.trim() === text);
  };
  await click(browser, savedProviderButton, '测试连接');
  await waitFor('saved provider connectivity request', () => observations.list.length > savedCalls);
  await click(browser, savedProviderButton, '拉取模型列表');
  await waitFor('saved provider model request', () => observations.list.length > savedCalls + 1);
  assert(observations.list.length >= 2 && observations.list.every(item => item.authorization === 'Bearer browser-e2e-key'));
  console.log('Provider settings, saved credentials and model listing passed.');

  await clickButton(browser, '小墨');
  await click(browser, () => document.querySelector('textarea[aria-label="消息"]'));
  await browser.send('Input.insertText', {text: '请修改 fixture.txt 并报告结果。'});
  await clickButton(browser, '发送');
  await waitText(browser, '需要你的批准');
  const approval = await evaluate(browser, () => {
    const card = document.querySelector('[aria-label="需要你的批准"]');
    return card && {text: card.textContent, raw: Boolean(card.querySelector('pre')),
      removed: card.querySelector('.removed')?.textContent, added: card.querySelector('.added')?.textContent};
  });
  assert(approval && approval.text.includes('修改 fixture.txt'));
  assert(!approval.raw, 'Approval card displays raw parameters by default');
  assert(approval.removed?.includes('旧内容') && approval.added?.includes('新内容'));
  assert.equal(await readFile(join(workspace, 'fixture.txt'), 'utf8'), '旧内容\n');
  await screenshot(browser, artifacts, 'desktop-approval');
  await clickButton(browser, '批准本次');
  await waitText(browser, '首轮完成，文件已经修改。');
  assert.equal(await evaluate(browser, () => [...document.querySelectorAll('.conversation-message.assistant')]
    .find(article => article.textContent.includes('首轮完成'))?.querySelector('.conversation-message-label')?.childNodes[0].textContent.trim()), '小墨');
  assert.equal(await readFile(join(workspace, 'fixture.txt'), 'utf8'), '新内容\n');
  await waitText(browser, '修改 fixture.txt');
  assert.equal(await evaluate(browser, () => document.querySelectorAll('.conversation-tool-body').length), 0,
    'Tool results and parameters should be collapsed initially');
  await click(browser, () => [...document.querySelectorAll('.conversation-tool-toggle')]
    .find(node => node.textContent.includes('修改 fixture.txt')));
  await waitFor('expanded real tool result', () => evaluate(browser, () =>
    [...document.querySelectorAll('.conversation-tool-body')].some(node => node.textContent.includes('replaced'))));
  await click(browser, () => [...document.querySelectorAll('.conversation-tool-toggle')]
    .find(node => node.textContent.includes('修改 fixture.txt')));
  await assertNoBlankToolRows(browser);
  const strayZero = await evaluate(browser, () => {
    const message = [...document.querySelectorAll('.conversation-message.user')].find(node => node.textContent.includes('请修改 fixture.txt'));
    return [...(message?.childNodes ?? [])].some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim() === '0');
  });
  await click(browser, () => [...document.querySelectorAll('.conversation-message.assistant')]
    .find(node => node.textContent.includes('首轮完成，文件已经修改。')));
  await click(browser, () => [...document.querySelectorAll('.conversation-message.assistant')]
    .find(node => node.textContent.includes('首轮完成，文件已经修改。'))?.querySelector('[aria-label="重新生成"]'));
  await waitText(browser, '重新生成的答复，保留了工具结果。');
  await assertNoBlankToolRows(browser);
  assert(observations.generations.length >= 3);
  assert(observations.generations.at(-1).body.messages.some(message => message.role === 'tool' && message.tool_call_id === 'fixture-edit'));
  assert(observations.generations.every(item => item.authorization === 'Bearer browser-e2e-key'));
  console.log('Message, real file approval, tool timeline and regeneration passed.');

  await waitFor('regeneration to finish', async () => {
    const main = (await call(instance, 'snapshot')).runs.find(run => run.id === 'main');
    return main?.status === 'idle' && main.history.some(message => message.text === '重新生成的答复，保留了工具结果。');
  });
  await click(browser, () => document.querySelector('textarea[aria-label="消息"]'));
  await browser.send('Input.insertText', {text: overwritePrompt});
  await clickButton(browser, '发送');
  const overwritePending = await waitFor('overwrite approval', async () => {
    const main = (await call(instance, 'snapshot')).runs.find(run => run.id === 'main');
    return main?.status === 'approval' && main.pending?.name === 'write' ? main.pending : undefined;
  });
  assert.deepEqual(overwritePending.args, {path: 'overwrite.txt', content: overwriteAfter});
  assert.equal(overwritePending.writePreview.text, overwriteBefore);
  assert.equal(overwritePending.writePreview.truncated, false);
  assert.equal(overwritePending.writePreview.files[0].path, 'overwrite.txt');
  assert.equal(overwritePending.writePreview.files[0].before, overwriteBefore);
  assert.match(overwritePending.writePreview.versions['overwrite.txt'], /^\d+(?::\d+){3}$/);
  assert.equal(await readFile(join(workspace, 'overwrite.txt'), 'utf8'), overwriteBefore);
  await waitText(browser, '写入 overwrite.txt');
  const overwriteApproval = await evaluate(browser, () => {
    const card = document.querySelector('[aria-label="需要你的批准"]');
    const removed = card?.querySelector('[aria-label="修改预览"] .removed');
    const added = card?.querySelector('[aria-label="修改预览"] .added');
    const color = node => node && getComputedStyle(node).color.match(/\d+/g)?.map(Number);
    return {removed: removed?.textContent, added: added?.textContent, removedColor: color(removed), addedColor: color(added),
      raw: Boolean(card?.querySelector('pre'))};
  });
  assert(overwriteApproval.removed?.includes('覆盖前第一行') && overwriteApproval.added?.includes('覆盖后新内容'));
  assert(overwriteApproval.removedColor?.[0] > overwriteApproval.removedColor?.[1], 'Old content should be red');
  assert(overwriteApproval.addedColor?.[1] > overwriteApproval.addedColor?.[0], 'New content should be green');
  assert(!overwriteApproval.raw, 'Overwrite approval displays raw parameters by default');
  await screenshot(browser, artifacts, 'desktop-overwrite-approval');
  await clickButton(browser, '展开完整 Diff');
  await waitText(browser, overwriteEnd);
  assert.equal(overwritePending.writePreview.files[0].after, overwriteAfter);
  await clickButton(browser, '批准本次');
  await waitText(browser, '覆盖完成，已写入新内容。');
  assert.equal(await readFile(join(workspace, 'overwrite.txt'), 'utf8'), overwriteAfter);
  assert(observations.generations.at(-1).body.messages.some(message => message.role === 'tool' && message.tool_call_id === 'fixture-write'));
  console.log('Overwrite approval showed the actual old file in red and the new content in green.');

  await clickButton(browser, '打开上下文');
  await waitText(browser, '上下文占用');
  await waitFor('context meters', () => evaluate(browser, () => document.querySelectorAll('[role="progressbar"]').length >= 4));
  await waitFor('desktop drawer animation', () => evaluate(browser, () => {
    const box = document.querySelector('.workspace-drawer')?.getBoundingClientRect();
    return box && box.width >= 300 && box.right <= innerWidth + 1;
  }));
  await screenshot(browser, artifacts, 'desktop-context');
  const desktopDrawer = await evaluate(browser, () => {
    const box = document.querySelector('.workspace-drawer')?.getBoundingClientRect();
    return box && {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width};
  });
  await clickButton(browser, '关闭右侧抽屉');
  const visualProblems = await viewports(browser, artifacts);
  if (strayZero) visualProblems.push('An empty attachment array renders a stray 0 under the user message');
  if (!desktopDrawer || desktopDrawer.width < 300 || desktopDrawer.width > 550 || desktopDrawer.left < 800 || Math.abs(desktopDrawer.right - 1440) > 1) {
    visualProblems.push(`desktop context drawer is not on the right side: ${JSON.stringify(desktopDrawer)}`);
  }

  await openSettings(browser);
  for (const [file, , name] of packs) {
    await chooseFile(browser, join(temporary, file));
    await waitText(browser, name);
  }
  const imported = await call(instance, 'frontend.list');
  assert(packs.every(([, id]) => imported.packs.some(pack => pack.id === id)), 'Imported ZIP packages are missing');
  await selectPack(browser, 'E2E 正常前端');
  await expectGoodPack(browser);
  await evaluate(browser, () => history.replaceState(null, '', '/chat?extra=1#/messages'));
  await clickButton(browser, '重新加载前端');
  await expectGoodPack(browser);
  assert.deepEqual(await evaluate(browser, () => [location.pathname, location.search, location.hash]), ['/', '', '']);

  const externalUrl = `http://127.0.0.1:${address.port}/csp-probe`;
  const csp = await evaluate(browser, async url => {
    const violation = new Promise(resolve => {
      const timer = setTimeout(() => { window.removeEventListener('securitypolicyviolation', listener); resolve(null); }, 3_000);
      function listener(event) {
        if (event.effectiveDirective !== 'connect-src' || !event.blockedURI.startsWith(new URL(url).origin)) return;
        clearTimeout(timer);
        window.removeEventListener('securitypolicyviolation', listener);
        resolve({directive: event.effectiveDirective, blockedURI: event.blockedURI});
      }
      window.addEventListener('securitypolicyviolation', listener);
    });
    let fetchResult;
    try {
      await fetch(url, {mode: 'no-cors'});
      fetchResult = {resolved: true};
    } catch (error) {
      fetchResult = {resolved: false, name: error.name, message: error.message};
    }
    return {fetchResult, violation: await violation};
  }, externalUrl);
  assert.equal(csp.fetchResult.resolved, false, 'Browser unexpectedly reached the external origin');
  assert.equal(csp.fetchResult.name, 'TypeError');
  assert.equal(csp.violation?.directive, 'connect-src', 'Chromium did not report a connect-src CSP violation');
  assert.equal(observations.cspRequests.length, 0, 'The external server received a CSP-blocked request');
  console.log('Chromium CSP blocked the external frontend fetch before it reached the server.');

  const activeBefore = await call(instance, 'frontend.list');
  const entryPath = join(home, 'frontends', 'e2e-good', 'entry.js');
  const entryBefore = await readFile(entryPath, 'utf8');
  const traversal = zipSync({
    'manifest.json': strToU8(JSON.stringify({id: 'e2e-traversal', name: 'Traversal fixture', version: '1.0.0',
      description: 'Invalid archive path fixture', author: 'Nexus E2E', entry: 'entry.js', apiVersion: 1, platforms: ['desktop']})),
    'entry.js': strToU8('export function mount() {}'),
    '../e2e-good/entry.js': strToU8('export function mount() { throw new Error("unexpected overwrite"); }'),
  });
  const rejected = await evaluate(browser, async data => {
    try {
      await window.__e2eFrontendChannel.call('frontend.import', {data});
      return {rejected: false};
    } catch (error) {
      return {rejected: true, message: error.message};
    }
  }, Buffer.from(traversal).toString('base64'));
  assert(rejected.rejected, 'Archive traversal was accepted');
  assert.match(rejected.message, /relative path|路径无效|traversal|\.\.\//i);
  assert.equal(activeBefore.selected, 'e2e-good');
  const activeAfter = await call(instance, 'frontend.list');
  assert.equal(activeAfter.selected, activeBefore.selected);
  assert.deepEqual(activeAfter.packs, activeBefore.packs);
  assert.equal(await readFile(entryPath, 'utf8'), entryBefore, 'Traversal changed the active package entry');
  await expectGoodPack(browser);
  await browser.send('Page.reload');
  await expectGoodPack(browser);
  assert.equal((await call(instance, 'frontend.list')).selected, 'e2e-good');
  console.log('Traversal archive was rejected and the active package remained intact after reload.');

  await evaluate(browser, () => history.replaceState(null, '', '/chat?thirdParty=1#/messages'));
  await clickButton(browser, '返回默认界面');
  await waitFor('canonical entry after default selection', () => evaluate(browser, () => location.pathname === '/' && !location.search && !location.hash));
  await openSettings(browser);
  for (const [id, name, reason] of [
    ['e2e-sync', 'E2E 同步故障', 'E2E synchronous startup failure'],
    ['e2e-async', 'E2E 异步故障', 'E2E asynchronous startup failure'],
    ['e2e-empty', 'E2E 空白界面', '界面挂载后为空'],
  ]) {
    await selectPack(browser, name);
    await waitText(browser, '已临时使用默认界面');
    await waitText(browser, reason);
    const list = await call(instance, 'frontend.list');
    assert.equal(list.selected, id);
    assert(list.packs.some(pack => pack.id === id));
    await openSettings(browser);
  }
  const repaired = archive('e2e-empty', 'E2E 空白界面', `export function mount(container, host) {
    container.textContent = 'E2E fixed frontend';
    const restore = document.createElement('button');
    restore.textContent = '返回默认界面';
    restore.onclick = () => void host.useDefaultFrontend();
    container.append(restore);
  }`, '2.0.0');
  await writeFile(join(temporary, 'repaired.zip'), repaired);
  await chooseFile(browser, join(temporary, 'repaired.zip'));
  await waitText(browser, '2.0.0');
  await clickButton(browser, '重试已保存界面');
  await waitText(browser, 'E2E fixed frontend');
  assert.equal((await call(instance, 'frontend.list')).selected, 'e2e-empty');
  await clickButton(browser, '返回默认界面');
  await openSettings(browser);
  console.log('Broken startup falls back temporarily, and a same-ID ZIP upgrade can be retried from settings.');

  await selectPack(browser, 'E2E 运行时故障');
  await waitText(browser, 'E2E runtime frontend');
  await evaluate(browser, () => { document.querySelector('[aria-label="E2E 草稿"]').value = '保留未发送草稿'; });
  await clickButton(browser, '触发运行错误');
  await waitText(browser, 'E2E runtime failure');
  assert.deepEqual(await evaluate(browser, () => [
    location.pathname, location.search, location.hash, document.querySelector('[aria-label="E2E 草稿"]').value,
    Boolean(document.querySelector('.host-safe-mode')),
  ]), ['/runtime/path', '?custom=1', '#/chat', '保留未发送草稿', false]);
  assert.equal((await call(instance, 'frontend.list')).selected, 'e2e-runtime');
  await click(browser, () => document.querySelector('.host-notice button'));
  assert(!await evaluate(browser, () => Boolean(document.querySelector('.host-notice'))));
  console.log('Runtime errors display a dismissible notice and preserve the frontend draft.');
  await call(instance, 'frontend.select', {id: 'e2e-good'});
  await navigate(browser, `${instance.base}/`);
  await expectGoodPack(browser);
  await navigate(browser, `${instance.base}/?safe=1`);
  await waitFor('safe URL uses built-in frontend', () => evaluate(browser, () => Boolean(document.querySelector('textarea[aria-label="消息"]'))));
  assert.equal((await call(instance, 'frontend.list')).selected, 'e2e-good');
  await navigate(browser, `${instance.base}/`);
  await expectGoodPack(browser);

  const port = Number(new URL(instance.base).port);
  await stop(instance.child);
  instance = await startDesktop(home, workspace, port, true);
  await navigate(browser, `${instance.base}/login?token=${encodeURIComponent(instance.token)}`);
  await waitFor('--default-ui uses built-in frontend', () => evaluate(browser, () => Boolean(document.querySelector('textarea[aria-label="消息"]'))));
  const forced = await call(instance, 'frontend.list');
  assert.equal(forced.selected, 'e2e-good');
  assert.equal(forced.forcedDefault, true);
  await stop(instance.child);
  instance = await startDesktop(home, workspace, port);
  await navigate(browser, `${instance.base}/login?token=${encodeURIComponent(instance.token)}`);
  await expectGoodPack(browser);
  await clickButton(browser, '返回默认界面');
  await waitFor('default frontend after switching back', () => evaluate(browser, () => Boolean(document.querySelector('textarea[aria-label="消息"]'))));
  assert.equal((await call(instance, 'frontend.list')).selected, 'builtin:default');
  console.log('Safe URL and --default-ui selection persistence passed.');
  await openSettings(browser);
  await evaluate(browser, () => { window.confirm = () => true; });
  await clickButton(browser, '移除前端包 E2E 正常前端');
  await waitFor('removed frontend pack state', async () =>
    !(await call(instance, 'frontend.list')).packs.some(pack => pack.id === 'e2e-good'));
  const removedAsset = await fetch(`${instance.base}/frontends/e2e-good/entry.js`, {
    headers: {authorization: `Bearer ${instance.token}`},
  });
  assert.equal(removedAsset.status, 404);
  console.log('Removing the frontend pack revoked its static asset route.');

  await browser.send('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});
  await chooseFile(browser, join(root, 'dist/frontends/nexus-lingyu.zip'));
  await waitText(browser, '灵玉 / 星枢');
  await selectPack(browser, '灵玉 / 星枢');
  await waitFor('Lingyu ZIP mounted', () => evaluate(browser, () =>
    document.documentElement.dataset.lingyu === 'jade' && Boolean(document.querySelector('textarea[aria-label="消息"]'))));
  await ensureSidebar(browser);
  await click(browser, () => document.querySelector('.lingyu-choice button:last-child'));
  await waitFor('star palette selected', () => evaluate(browser, () => document.documentElement.dataset.lingyu === 'star'));
  await clickButton(browser, '选择模型和思考强度');
  await click(browser, () => document.querySelector('.conversation-model-list .conversation-option'));
  await waitFor('Lingyu model chooser closes', () => evaluate(browser, () => !document.querySelector('.conversation-model-panel[open]')));
  await click(browser, () => document.querySelector('textarea[aria-label="消息"]'));
  await waitFor('Lingyu composer has focus', () => evaluate(browser, () =>
    document.activeElement === document.querySelector('textarea[aria-label="消息"]')));
  await browser.send('Input.insertText', {text: lingyuPrompt});
  await clickButton(browser, '发送');
  await waitText(browser, '需要你的批准');
  const lingyuDiff = await evaluate(browser, () => document.querySelector('.conversation-pending .added')?.textContent);
  assert(lingyuDiff?.includes('灵玉验收'));
  await clickButton(browser, '批准本次');
  await waitFor('Lingyu streamed Markdown', () => evaluate(browser, () =>
    [...document.querySelectorAll('.conversation-message.assistant strong')].some(node => node.textContent === '写入通过')));
  assert.equal(await readFile(join(workspace, 'lingyu.txt'), 'utf8'), '灵玉验收\n');
  await waitFor('stored Lingyu reasoning', async () => (await call(instance, 'history.list', {runId: 'main'})).messages.some(message =>
    message.text?.includes('灵玉流式答复') && message.thinking === '核对写入结果'));
  await waitFor('stored reply thinking control', () => evaluate(browser, () => {
    const article = [...document.querySelectorAll('.conversation-message.assistant')].find(node =>
      node.querySelector('.conversation-message-text')?.textContent.includes('灵玉流式答复'));
    const toggle = article?.querySelector('.conversation-thinking button');
    if (!toggle?.getClientRects().length) return false;
    if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
    return true;
  }));
  await waitText(browser, '核对写入结果');
  await waitText(browser, '灵玉流式答复');
  const demoArtifacts = join(artifacts, 'lingyu');
  await mkdir(demoArtifacts, {recursive: true});
  const sampleVisualProblems = await viewports(browser, demoArtifacts);
  assert.deepEqual(sampleVisualProblems, [], sampleVisualProblems.join('\n'));

  await call(instance, 'plugin.install', {sampleId: 'memory'});
  await call(instance, 'plugin.install', {sampleId: 'compactor'});
  const selectedCompactor = async () => (await call(instance, 'slot.list')).find(slot => slot.name === 'context.compactor')?.pluginId;
  await clickButton(browser, '插件');
  await waitText(browser, '记忆与成长');
  await clickButton(browser, '交接摘要');
  await waitFor('Lingyu binds the compactor', async () => await selectedCompactor() === 'compactor');
  await click(browser, () => [...document.querySelectorAll('.settings-plugin-item')]
    .find(node => node.textContent.includes('记忆与成长')));
  await clickButton(browser, '记忆库');
  await clickButton(browser, '新增记忆');
  await fill(browser, '记忆内容', '示范包保存的长期记忆');
  await clickButton(browser, '保存记忆');
  await waitText(browser, '示范包保存的长期记忆');
  await clickButton(browser, '查看原文');
  await clickButton(browser, '编辑记忆');
  await fill(browser, '记忆内容', '示范包编辑后的长期记忆');
  await clickButton(browser, '保存记忆');
  await waitText(browser, '示范包编辑后的长期记忆');
  await openSettings(browser);
  await selectPack(browser, 'Nexus 默认界面');
  await waitFor('native UI restored after Lingyu', () => evaluate(browser, () =>
    !document.documentElement.dataset.lingyu && Boolean(document.querySelector('textarea[aria-label="消息"]'))));
  assert.equal((await call(instance, 'frontend.list')).selected, 'builtin:default');
  await ensureSidebar(browser);
  await clickButton(browser, '插件');
  await waitFor('official UI shows the saved compactor', () => evaluate(browser, () =>
    [...document.querySelectorAll('button[aria-pressed="true"]')].some(node => node.textContent.trim() === '交接摘要')));
  await clickButton(browser, '系统默认');
  await waitFor('official UI restores the default compactor', async () => await selectedCompactor() === null);
  console.log('Lingyu and the official UI shared live chat, plugin records and slot bindings.');
  await ensureSidebar(browser);
  await clickButton(browser, '切换个体，当前为 小墨');
  await checkBadges(browser, '.entity-choice .entity-badge');
  await clickButton(browser, '创建新个体');
  await fill(browser, '个体名称', '小禾');
  await clickButton(browser, '开始相处');
  await waitFor('second entity shows its own empty conversation', () => evaluate(browser, () =>
    document.querySelector('.stage-title')?.textContent === '小禾' && !!document.querySelector('.conversation-empty')));
  const second = await call(instance, 'snapshot');
  assert.deepEqual(second.runs[0].history, []);
  assert.deepEqual(second.plugins, []);
  assert(second.models.some(model => model.model === 'fixture-model'));
  await ensureSidebar(browser);
  await clickButton(browser, '切换个体，当前为 小禾');
  await clickButton(browser, '编辑名称与标识色');
  await fill(browser, '个体名称', '青禾');
  await clickButton(browser, '保存');
  await waitFor('rename updates the current title without a new epoch', () => evaluate(browser, () =>
    document.querySelector('.stage-title')?.textContent === '青禾' && document.title === '青禾 — Nexus'));
  assert.equal((await call(instance, 'snapshot')).epoch, second.epoch);

  await openSettings(browser);
  await selectPack(browser, '灵玉 / 星枢');
  await waitFor('Lingyu renders the active entity', () => evaluate(browser, () =>
    document.documentElement.dataset.lingyu && document.querySelector('.stage-title')?.textContent === '青禾'));
  await ensureSidebar(browser);
  await clickButton(browser, '切换个体，当前为 青禾');
  await click(browser, () => [...document.querySelectorAll('.entity-choice')].find(item => item.querySelector('strong')?.textContent === '小墨'));
  await waitFor('Lingyu restores the first conversation on switch', () => evaluate(browser, () =>
    document.querySelector('.stage-title')?.textContent === '小墨' && document.body.innerText.includes('灵玉流式答复')));
  await clickButton(browser, '打开上下文');
  for (const width of [360, 390]) {
    await browser.send('Emulation.setDeviceMetricsOverride', {width, height: 844, deviceScaleFactor: 1, mobile: true});
    await waitFor('mobile toolbar and closed drawer', () => evaluate(browser, () =>
      !!document.querySelector('.workbench[data-compact][data-drawer="closed"] .toolbar-model')));
    assert(await evaluate(browser, () => {
      const title = document.querySelector('.stage-title');
      const model = document.querySelector('.toolbar-model .conversation-model-trigger span');
      return title.scrollWidth <= title.clientWidth && model.clientWidth >= Math.min(model.scrollWidth, 80)
        && document.querySelector('.toolbar-end').getBoundingClientRect().right <= innerWidth;
    }), 'Entity and model names fit at ' + width);
  }
  await ensureSidebar(browser);
  await clickButton(browser, '切换个体，当前为 小墨');
  await waitFor('mobile entity picker opened', () => evaluate(browser, () =>
    !!document.querySelector('dialog[open][aria-label="切换个体"]')));
  await checkBadges(browser, '.entity-choice .entity-badge');
  const dialogFit = await evaluate(browser, () => {
    const box = document.querySelector('dialog[open]')?.getBoundingClientRect();
    return box && box.width <= innerWidth && box.height <= innerHeight;
  });
  assert(dialogFit, 'Entity picker fits the mobile Lingyu layout');
  await click(browser, () => [...document.querySelectorAll('.entity-choice')].find(item => item.querySelector('strong')?.textContent === '青禾'));
  await waitFor('Lingyu shows the second entity on mobile', () => evaluate(browser, () =>
    document.querySelector('.stage-title')?.textContent === '青禾' &&
    !!document.querySelector('.stage-title').getClientRects().length && !!document.querySelector('.conversation-empty')));
  await screenshot(browser, demoArtifacts, 'entity-switch-mobile');
  assert.deepEqual(visualProblems, [], visualProblems.join('\n'));
  console.log(`Desktop browser E2E passed. Screenshots: ${artifacts}`);
} catch (error) {
  if (browser) await screenshot(browser, artifacts, 'failure').catch(() => {});
  console.error(`Desktop browser E2E artifacts: ${artifacts}`);
  throw error;
} finally {
  browser?.socket.close();
  await stop(browser?.child);
  await stop(instance?.child);
  upstream.closeAllConnections();
  await new Promise(finish => upstream.close(finish));
  assert(resolve(temporary).startsWith(resolve(tmpdir()) + sep));
  await rm(temporary, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
}
