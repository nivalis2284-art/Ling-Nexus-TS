import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {promisify} from 'node:util';
import { setup } from './loop-fixture.js';
import type { WebDocument } from '../src/core/types.js';
import { validatePackage } from '../src/plugins/index.js';
import { readWeb } from '../src/desktop/web-read.js';

test('desktop web reader accepts local ports, headers and JSON POST and truncates large responses', async () => {
  const server = http.createServer(async (request, response) => {
    if (request.url === '/large') {
      response.writeHead(200, {'content-type': 'text/plain', 'content-encoding': 'gzip'});
      response.end(gzipSync(Buffer.from('x'.repeat(900_000))));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    response.writeHead(200, {'content-type': 'application/json'});
    response.end(JSON.stringify({method: request.method, custom: request.headers['x-custom-header'], subscription: request.headers['x-subscription-token'],
      type: request.headers['content-type'], body: Buffer.concat(chunks).toString()}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const redirect = http.createServer((_request, response) => response.writeHead(302, {location: base + '/target'}).end());
  redirect.listen(0, '127.0.0.1');
  await once(redirect, 'listening');
  const redirectAddress = redirect.address();
  assert(redirectAddress && typeof redirectAddress !== 'string');
  try {
    const response = await readWeb(base + '/post', {'x-custom-header': 'allowed'}, undefined, {json: '{"query":"中文"}'});
    assert.deepEqual(JSON.parse(response.body), {method: 'POST', custom: 'allowed', type: 'application/json', body: '{"query":"中文"}'});
    const large = await readWeb(base + '/large', {});
    assert.equal(large.status, 200);
    assert.equal(large.body.slice(0, 768 * 1024), 'x'.repeat(768 * 1024));
    assert.match(large.body, /网页内容过长，已截断/);
    assert.equal((large as {truncated?: boolean}).truncated, true);
    const redirected = await readWeb(`http://127.0.0.1:${redirectAddress.port}/`, {'x-subscription-token': 'test-secret', 'x-custom-header': 'retained'});
    assert.deepEqual(JSON.parse(redirected.body), {method: 'GET', custom: 'retained', body: ''});
  } finally {
    await new Promise<void>((resolve, reject) => redirect.close(error => error ? reject(error) : resolve()));
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('desktop web requests honor configured HTTP proxy settings', async () => {
  let target = '';
  const proxy = http.createServer((request, response) => {
    target = request.url ?? '';
    response.writeHead(200, {'content-type': 'text/plain'}).end('through proxy');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  assert(address && typeof address !== 'string');
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  try {
    const module = new URL('../src/desktop/web-read.ts', import.meta.url).href;
    const code = `import {readWeb} from ${JSON.stringify(module)}; console.log((await readWeb('http://unresolvable.invalid:4321/path', {})).body);`;
    const {stdout} = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      env: {...process.env, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, NO_PROXY: '', no_proxy: ''}, windowsHide: true, timeout: 5_000,
    });
    assert.match(stdout, /through proxy/);
    assert.equal(target, 'http://unresolvable.invalid:4321/path');
  } finally {
    await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve()));
  }
});

test('net.fetch honors methods, binary limits, credential redaction and every redirect domain in both network APIs', async t => {
  const reached: string[] = [];
  const listen = async (handler: http.RequestListener) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {server.closeAllConnections(); server.close();});
    const address = server.address();
    assert(address && typeof address === 'object');
    return 'http://127.0.0.1:' + address.port;
  };
  const target = await listen(async (req, res) => {
    reached.push(req.url!);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === '/large') { res.end(Buffer.alloc(600000, 255)); return; }
    if (req.url === '/binary') { res.end(Buffer.concat(chunks)); return; }
    if (req.url === '/expanded') { res.end('x'.repeat(120000)); return; }
    if (req.url === '/secret') { res.end('fixture-secret private'); return; }
    if (req.url === '/second') {
      res.writeHead(307, {location: target.replace('127.0.0.1','localhost') + '/blocked'}).end();
      return;
    }
    res.end(JSON.stringify({method: req.method, type: req.headers['content-type'], body: Buffer.concat(chunks).toString(),
      auth: req.headers.authorization, key: req.headers['x-api-key'], token: req.headers['x-subscription-token'],
      cookie: req.headers.cookie, custom: req.headers['x-example'], echo: 'fixture-secret'}));
  });
  const start = await listen((req, res) => res.writeHead(302, {location: target + req.url}).end());
  const {channel, nexus} = await setup({platform:'desktop', readWeb});
  t.after(() => nexus.close());
  await channel.call('settings.save', {mode:'allow'});
  const pack = {
    manifest: {id:'http',name:'HTTP',version:'1',networkDomains:['127.0.0.1'],capabilities:['web.read','net.fetch'],
      actions:[{name:'send',handler:'send',readOnly:false},{name:'get',handler:'send',readOnly:true}]},
    source:"globalThis.nexusPlugin = {send:({api,request},host)=>host[api](request)}",
  };
  await channel.call('plugin.install',{package:pack});
  const call = (request: unknown, api = 'net.fetch', action = 'send') =>
    channel.call<WebDocument>('plugin.action',{id:'http',action,args:{api,request}});
  for (const method of ['GET','POST','PUT','PATCH','DELETE']) {
    const body = method === 'GET' ? undefined : '测试正文';
    const response = await call({url:target, method, body, contentType:'text/markdown'});
    const value = JSON.parse(response.body);
    assert.equal(value.method,method);
    assert.equal(value.type,'text/markdown');
    assert.equal(value.body,body ?? '');
  }
  const binary = Buffer.from([255,0,1,45,128]).toString('base64');
  const sent = await call({url:target + '/binary', method:'PATCH', bodyBase64:binary, responseType:'base64'});
  assert.equal(sent.encoding,'base64');
  assert.equal(sent.body,binary);
  const large = await call({url:target+'/large',responseType:'base64'});
  assert.equal(large.truncated,true);
  assert.equal(Buffer.from(large.body,'base64').length,512*1024);
  await assert.rejects(call({url:target,method:'POST',bodyBase64:'!bad'}), /Base64/);
  await assert.rejects(call({url:target,method:'POST',bodyBase64:Buffer.alloc(530000).toString('base64')}), /512 KiB/);
  await assert.rejects(call({url:target,method:'PATCH'},'net.fetch','get'), /只读/);
  await assert.rejects(call({url:target,method:'TRACE'}), /HTTP/);
  await assert.rejects(call({url:target,headers:{HOST:'elsewhere'}}), /请求头/);
  const headers = {Authorization:'Bearer fixture-secret','X-Api-Key':'key-123','X-Subscription-Token':'token-123',
    'X-Example':'keep', Cookie:'session=private'};
  const expanded = await call({url:target+'/expanded',headers:{Authorization:'Bearer x'}});
  assert.equal(expanded.truncated,true);
  assert(Buffer.byteLength(expanded.body)<=768*1024);
  assert(expanded.body.endsWith('[内容已截断]'));
  assert(!expanded.body.includes('\ufffd'));
  const redacted = await call({url:target+'/secret',responseType:'base64',headers});
  assert.equal(Buffer.from(redacted.body,'base64').toString(),'[redacted] [redacted]');
  for (const api of ['web.read','net.fetch']) {
    const redirected = await call({url:start + '/echo', headers}, api);
    assert.deepEqual(JSON.parse(redirected.body),{method:'GET',body:'',custom:'keep',echo:'[已隐藏]'});
    const count = reached.length;
    await assert.rejects(call({url:target.replace('127.0.0.1','localhost') + '/blocked'},api), /networkDomains/);
    await assert.rejects(call({url:'http://127.0.0.1.not-allowed.invalid/'},api), /networkDomains/);
    assert.equal(reached.length,count);
    await assert.rejects(call({url:start+'/second'},api), /networkDomains/);
    assert.deepEqual(reached.slice(count),['/second']);
  }
  await channel.call('plugin.install',{package:{...pack,manifest:{...pack.manifest,networkDomains:[]}}});
  await assert.rejects(call({url:target}), /networkDomains/);
  for (const networkDomains of ['x.test', ['https://x.test'], ['x.test:80'], ['*.test'], ['x.test', 'X.TEST']]) {
    assert.throws(()=>validatePackage({...pack,manifest:{...pack.manifest,networkDomains}}),/networkDomains/);
  }
});
