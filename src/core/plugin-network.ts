import { nonempty, object, string, type Input } from './input.js';

export interface WebOptions {
  domains?: string[];
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: string;
  bodyBase64?: string;
  responseType?: 'text' | 'base64';
}

export const binaryLimit = 512 * 1024;
export const credentialHeader = (name: string) =>
  /^(authorization|proxy-authorization|cookie|cookie2|x-subscription-token|x-api-key)$|(?:^|[-_])(token|secret|auth|api[-_]?key)$/i.test(name);

export function checkedWebUrl(raw: string, options?: WebOptions) {
  const target = new URL(raw);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('网页读取只接受 HTTP(S) 地址');
  if (options?.domains && !options.domains.some(domain => domain.toLowerCase() === target.hostname)) {
    throw new Error('目标域名不在 networkDomains 白名单中：' + target.hostname);
  }
  if (options?.method && (target.username || target.password)) throw new Error('请通过请求头传递认证信息');
  return target;
}

export function webHeaders(input: unknown) {
  const headers: Record<string, string> = Object.create(null);
  const names = new Set<string>();
  for (const [name, raw] of Object.entries(object(input ?? {}))) {
    const value = string(raw, '网络请求头');
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n\0]/.test(value)
        || /^(host|content-length|transfer-encoding|connection|upgrade|trailer)$/i.test(name)) throw new Error('无效或受限的网络请求头');
    if (names.has(name.toLowerCase())) throw new Error('重复请求头');
    names.add(name.toLowerCase());
    headers[name] = value;
  }
  return {...headers};
}

export function fetchRequest(input: Input, domains: string[] | undefined, writable: boolean) {
  const method = input.method ?? 'GET';
  if (method !== 'GET' && method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') throw new Error('不支持的 HTTP 动词');
  if (!writable && method !== 'GET') throw new Error('只读阶段仅允许 GET');
  const options: WebOptions = {method, domains};
  const url = checkedWebUrl(nonempty(input.url, '网络地址'), options).href;
  const headers = webHeaders(input.headers);
  if (input.contentType !== undefined) {
    if (Object.keys(headers).some(name => name.toLowerCase() === 'content-type')) throw new Error('重复 Content-Type');
    Object.assign(headers, webHeaders({'Content-Type': input.contentType}));
  }
  if (input.body !== undefined && input.bodyBase64 !== undefined) throw new Error('只能提供一种请求正文');
  if (input.body !== undefined || input.bodyBase64 !== undefined) {
    if (method === 'GET') throw new Error('GET 不允许请求正文');
    if (input.bodyBase64 !== undefined) {
      const base64 = string(input.bodyBase64, 'Base64 正文');
      if (base64.length > Math.ceil(binaryLimit / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)
          || base64.length % 4 || atob(base64).length > binaryLimit) throw new Error('Base64 正文无效或超过 512 KiB');
      options.bodyBase64 = base64;
    } else {
      options.body = string(input.body, '请求正文');
      if (new TextEncoder().encode(options.body).length > binaryLimit) throw new Error('请求正文超过 512 KiB');
    }
  }
  if (input.responseType !== undefined && input.responseType !== 'text' && input.responseType !== 'base64') throw new Error('无效的响应格式');
  options.responseType = input.responseType ?? 'text';
  return {url, headers, options};
}
