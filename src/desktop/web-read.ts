import http from 'node:http';
import https from 'node:https';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { binaryLimit, checkedWebUrl, credentialHeader, webHeaders, type WebOptions } from '../core/plugin-network.js';
import type { WebDocument, WebPost } from '../core/types.js';

const cap = 768 * 1024;
const redirects = new Set([301, 302, 303, 307, 308]);
async function proxyEnvironment(): Promise<NodeJS.ProcessEnv> {
  if (process.platform !== 'win32' || Object.keys(process.env).some(name => /^(?:http|https|all)_proxy$/i.test(name))) return process.env;
  try {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const {stdout: output} = await promisify(execFile)('reg.exe', ['query', key], {encoding: 'utf8', windowsHide: true});
    const value = (name: string) => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.+)$`, 'im').exec(output)?.[1].trim();
    if (Number(value('ProxyEnable')) !== 1) return process.env;
    const configured = value('ProxyServer');
    if (!configured) return process.env;
    const entries = Object.fromEntries(configured.split(';').map(item => item.split('=', 2)).filter(parts => parts.length === 2));
    const proxyUrl = (setting: string | undefined) => setting && (/^https?:\/\//i.test(setting) ? setting : `http://${setting}`);
    const common = configured.includes('=') ? undefined : configured;
    const bypass = value('ProxyOverride')?.split(';').flatMap(item => item.toLowerCase() === '<local>'
      ? ['localhost', '127.0.0.1', '[::1]'] : item ? [item] : []).join(',');
    return {...process.env, HTTP_PROXY: proxyUrl(entries.http ?? common), HTTPS_PROXY: proxyUrl(entries.https ?? common),
      NO_PROXY: process.env.NO_PROXY ?? process.env.no_proxy ?? bypass};
  } catch { return process.env; }
}

const agents = proxyEnvironment().then(proxyEnv => ({'http:': new http.Agent({proxyEnv}), 'https:': new https.Agent({proxyEnv})}));

export async function readWeb(url: string, headers: Record<string, string>, signal?: AbortSignal, post?: WebPost,
  options?: WebOptions): Promise<WebDocument> {
  let target = checkedWebUrl(url, options);
  let method = options?.method ?? (post ? 'POST' : 'GET');
  let payload = post ? Buffer.from(post.json) : options?.bodyBase64 !== undefined ? Buffer.from(options.bodyBase64, 'base64')
    : options?.body !== undefined ? Buffer.from(options.body) : undefined;
  if (!post && payload && payload.length > binaryLimit) throw new Error('请求正文超过 512 KiB');
  let requestHeaders = Object.fromEntries(Object.entries(webHeaders(headers)).map(([key, value]) => [key.toLowerCase(), value]));
  if (post) requestHeaders['content-type'] = 'application/json';
  const secrets = new Set<string>();
  for (const [key, value] of Object.entries(requestHeaders)) {
    if (!credentialHeader(key) || !value) continue;
    secrets.add(value);
    const token = value.replace(/^(Bearer|Basic)\s+/i, '');
    if (token) secrets.add(token);
    if (key === 'cookie') for (const part of value.split(';')) {
      const cookie = part.slice(part.indexOf('=') + 1).trim();
      if (cookie) secrets.add(cookie);
    }
  }
  if (target.password) secrets.add(decodeURIComponent(target.password));
  const binary = options?.responseType === 'base64';
  const cancellation = AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]);
  for (let hop = 0; hop <= 4; hop++) {
    const {response, data, truncated} = await request(target, requestHeaders, cancellation, method, payload, binary ? binaryLimit : cap);
    const status = response.statusCode ?? 0;
    if (redirects.has(status) && response.headers.location) {
      const next = checkedWebUrl(new URL(response.headers.location, target).href, options);
      if (post) throw new Error('网页 JSON 请求不跟随重定向');
      if (status === 303 || (status === 301 || status === 302) && method === 'POST') {
        method = 'GET';
        payload = undefined;
        delete requestHeaders['content-type'];
      }
      if (target.origin !== next.origin) {
        if (payload?.length) throw new Error('跨源重定向禁止转发请求正文');
        requestHeaders = Object.fromEntries(Object.entries(requestHeaders).filter(([key]) => !credentialHeader(key)));
        next.username = next.password = '';
      }
      target = next;
      continue;
    }
    const contentType = response.headers['content-type'] ?? 'application/octet-stream';
    if (binary) {
      let bytes = data.toString('latin1');
      for (const secret of secrets) bytes = bytes.replaceAll(Buffer.from(secret).toString('latin1'), '[redacted]').slice(0, binaryLimit + 1);
      const safe = Buffer.from(bytes, 'latin1');
      return {url: target.href, status, contentType, encoding: 'base64', body: safe.subarray(0, binaryLimit).toString('base64'),
        truncated: truncated || safe.length > binaryLimit};
    }
    const charset = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType)?.[1] ?? 'utf-8';
    let body: string;
    try { body = new TextDecoder(charset).decode(data); } catch { body = new TextDecoder().decode(data); }
    for (const secret of secrets) body = body.replaceAll(secret, '[已隐藏]').slice(0, cap + 1);
    // net.fetch shares Android's byte budget, including the marker. Preserve web.read's legacy paging text.
    if (options?.method && (truncated || Buffer.byteLength(body) > cap)) {
      const marker = '\n[内容已截断]';
      const bytes = Buffer.from(body);
      const end = cap - Buffer.byteLength(marker);
      const text = new TextDecoder().decode(bytes.subarray(0, end), {stream: true});
      return {url: target.href, status, contentType, body: text + marker, truncated: true};
    }
    const clipped = truncated || body.length > cap;
    return {url: target.href, status, contentType, body: body.slice(0, cap) + (clipped ? '\n\n[网页内容过长，已截断]' : ''), ...(clipped ? {truncated: true} : {})};
  }
  throw new Error('网页重定向次数超限');
}

async function request(target: URL, headers: Record<string, string>, signal: AbortSignal, method: string, payload: Buffer | undefined, limit: number) {
  const proxyAgents = await agents;
  signal.throwIfAborted();
  return new Promise<{response: http.IncomingMessage; data: Buffer; truncated: boolean}>((resolve, reject) => {
    const transport = target.protocol === 'https:' ? https : http;
    const req = transport.request(target, {
      agent: proxyAgents[target.protocol as keyof typeof proxyAgents], signal, method,
      headers: {'user-agent': 'Mozilla/5.0 (compatible; Nexus)', accept: 'text/html,text/plain,application/json',
        'accept-encoding': 'gzip, deflate, br', ...headers,
        ...(payload ? {'content-length': payload.length} : {})},
    }, response => {
      if (redirects.has(response.statusCode ?? 0) && response.headers.location) {
        response.resume();
        resolve({response, data: Buffer.alloc(0), truncated: false});
        return;
      }
      const encoding = response.headers['content-encoding']?.toLowerCase();
      const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'deflate' ? createInflate()
        : encoding === 'br' ? createBrotliDecompress() : undefined;
      const stream = decoder ? response.pipe(decoder) : response;
      const chunks: Buffer[] = [];
      let length = 0;
      let settled = false;
      const finish = (truncated: boolean) => {
        if (settled) return;
        settled = true;
        resolve({response, data: Buffer.concat(chunks), truncated});
        if (truncated) { response.destroy(); decoder?.destroy(); }
      };
      response.on('error', error => { if (!settled) reject(error); });
      stream.on('error', error => { if (!settled) reject(error); });
      stream.on('data', (chunk: Buffer) => {
        const remaining = limit - length;
        chunks.push(chunk.subarray(0, remaining));
        length += Math.min(chunk.length, remaining);
        if (chunk.length > remaining) finish(true);
      });
      stream.on('end', () => finish(false));
    });
    req.on('error', reject);
    req.end(payload);
  });
}
