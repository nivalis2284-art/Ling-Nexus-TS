import { Parser } from 'htmlparser2';
import type { PluginManifest } from '../src/plugins/types.js';

type Host = Record<string, (input: unknown) => Promise<unknown>>;
type WebResponse = { status: number; body: string; url?: string; contentType?: string; snapshot?: string; truncated?: boolean; headers?: Record<string, string> };

const mwmbl = 'Mwmbl（免密钥）';
const brave = 'Brave Search';
const tavily = 'Tavily';
const searxng = 'SearXNG';
const providers = [mwmbl, brave, tavily, searxng];

export const manifest: PluginManifest = {
  id: 'web',
  name: '多引擎网页研究',
  version: '2.1.0',
  capabilities: ['web.read', 'secret.get', 'config.get'],
  fields: [
    { key: 'search_provider', label: '搜索服务', type: 'select', options: providers },
    { key: 'brave_api_key', label: 'Brave Search API 密钥', type: 'password', visibleWhen: {key: 'search_provider', equals: 'Brave Search'} },
    { key: 'search_language', label: 'Brave 搜索语言', type: 'text', visibleWhen: {key: 'search_provider', equals: 'Brave Search'} },
    { key: 'tavily_api_key', label: 'Tavily API 密钥', type: 'password', visibleWhen: {key: 'search_provider', equals: tavily} },
    { key: 'tavily_depth', label: '搜索深度', type: 'select', options: ['basic', 'advanced'], visibleWhen: {key: 'search_provider', equals: tavily} },
    { key: 'searxng_url', label: 'SearXNG 实例地址', type: 'text', visibleWhen: {key: 'search_provider', equals: searxng} },
    { key: 'searxng_language', label: 'SearXNG 搜索语言', type: 'text', visibleWhen: {key: 'search_provider', equals: searxng} },
    { key: 'search_fallback', label: '搜索失败或无结果时尝试公开的 Mwmbl', type: 'boolean' },
  ],
  pages: [{ id: 'settings', title: '搜索设置', fields: ['search_provider', 'brave_api_key', 'search_language', 'tavily_api_key', 'tavily_depth', 'searxng_url', 'searxng_language', 'search_fallback'],
    description: '搜索词发送给所选服务。Tavily 提供带来源的研究摘要。SearXNG 实例需启用 JSON 输出。开启回退后，失败或无结果的查询也会发送给 Mwmbl。' }],
  tools: [
    {
      name: 'web_search', handler: 'search', description: '使用所选搜索服务搜索网页；结果不足时尝试其他关键词，打开相关结果核实内容，并在回答中引用来源链接。',
      inputSchema: { type: 'object', properties: { query: { type: 'string' }, count: { type: 'number' } }, required: ['query'] },
      readOnly: true, mutatesWorkspace: false, scopes: ['main', 'work', 'child'],
    },
    {
      name: 'web_read', handler: 'read', description: '读取网页的纯文本和页面链接；使用 nextCursor 和 snapshot 继续读取同一正文。',
      inputSchema: { type: 'object', properties: { url: { type: 'string' }, cursor: { type: 'number' }, snapshot: {type: 'string'}, limit: { type: 'number' } }, required: ['url'] },
      readOnly: true, mutatesWorkspace: false, scopes: ['main', 'work', 'child'],
    },
  ],
};

function response(value: unknown, showDetails = false): WebResponse {
  if (!value || typeof value !== 'object') throw new Error('网页服务返回了无效结果');
  const result = value as WebResponse;
  if (typeof result.status !== 'number' || typeof result.body !== 'string') throw new Error('网页服务返回了无效结果');
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`网页请求失败，HTTP ${result.status}${showDetails ? ': ' + result.body.slice(0, 500) : ''}`);
  }
  return result;
}

function resolveLink(base: string, href: string): string | undefined {
  const value = href.trim();
  if (!value || value.startsWith('#')) return undefined;
  if (/^https?:\/\//i.test(value)) return value.split('#')[0];
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return undefined;
  const match = /^(https?):\/\/([^/?#]+)([^?#]*)/i.exec(base);
  if (!match) return undefined;
  const [, scheme, authority, basePath] = match;
  if (value.startsWith('//')) return `${scheme}:${value.split('#')[0]}`;
  const link = /^([^?#]*)(\?[^#]*)?/.exec(value);
  if (!link) return undefined;
  const path = link[1] || basePath || '/';
  const fullPath = path.startsWith('/') ? path : `${basePath.slice(0, basePath.lastIndexOf('/') + 1) || '/'}${path}`;
  const segments: string[] = [];
  for (const part of fullPath.split('/').slice(1)) {
    if (part === '..') segments.pop();
    else if (part !== '.') segments.push(part);
  }
  if (/\/\.{1,2}$/.test(fullPath)) segments.push('');
  return `${scheme}://${authority}/${segments.join('/')}${link[2] ?? ''}`;
}

function textFromHtml(html: string, base: string): {title: string; body: string; links: {title: string; url: string}[]} {
  const parts: string[] = [];
  const title: string[] = [];
  const links: {title: string; url: string}[] = [];
  const seen = new Set<string>();
  let anchor: {href: string; text: string[]; label: string} | undefined;
  let inTitle = false;
  const ignored = new Set(['head', 'script', 'style', 'noscript', 'template', 'svg', 'nav', 'aside', 'form']);
  const blocks = new Set(['p', 'div', 'section', 'article', 'main', 'header', 'footer', 'li', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'pre', 'blockquote', 'dt', 'dd', 'ul', 'ol']);
  let ignoredDepth = 0;
  const parser = new Parser({
    onopentag(name, attributes) {
      if (name === 'title') inTitle = true;
      if (ignoredDepth > 0 || ignored.has(name)) ignoredDepth++;
      else {
        if (name === 'a' && attributes.href) anchor = {href: attributes.href, text: [], label: attributes['aria-label'] ?? attributes.title ?? ''};
        if (blocks.has(name)) parts.push(/^(h[1-6]|p|pre|blockquote)$/.test(name) ? '\n\n' : '\n');
        if (/^h[1-6]$/.test(name)) parts.push('#'.repeat(Number(name[1])), ' ');
        if (name === 'li') parts.push('- ');
      }
    },
    ontext(text) {
      if (inTitle) title.push(text);
      if (ignoredDepth === 0) {
        parts.push(text);
        anchor?.text.push(text);
      }
    },
    onclosetag(name) {
      if (name === 'title') inTitle = false;
      if (ignoredDepth > 0) ignoredDepth--;
      else {
        if (name === 'a' && anchor) {
          const url = resolveLink(base, anchor.href);
          if (url && !seen.has(url) && links.length < 30) {
            seen.add(url);
            links.push({title: (anchor.text.join('').replace(/\s+/g, ' ').trim() || anchor.label).slice(0, 200), url});
          }
          anchor = undefined;
        }
        if (blocks.has(name)) parts.push('\n');
      }
    },
  }, { decodeEntities: true });
  parser.end(html);
  return {
    title: title.join('').replace(/\s+/g, ' ').trim(),
    body: parts.join('').replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim(),
    links,
  };
}

type SearchResult = {title: string; url: string; description: string};
type SearchResponse = {results: SearchResult[]; answer?: string};

function text(value: unknown, limit = 1600): string {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function results(rows: unknown, count: number, provider: string): SearchResult[] {
  if (!Array.isArray(rows)) throw new Error(`${provider} 返回了无效的搜索结果`);
  return rows.filter(item => typeof item?.url === 'string' && /^https?:\/\//i.test(item.url))
    .slice(0, count).map(item => ({title: text(item.title, 240), url: item.url, description: text(item.description ?? item.content)}));
}

async function searchProvider(provider: string, query: string, count: number, host: Host, savedBrave?: unknown): Promise<SearchResponse> {
  const headers = {Accept: 'application/json'};
  const get = async (url: string, extra: Record<string, unknown> = {}) => {
    const body = response(await host['web.read']({url, headers, ...extra})).body;
    try { return JSON.parse(body); }
    catch { throw new Error(`${provider} 返回了非 JSON 响应，请检查服务地址和输出格式`); }
  };
  const q = encodeURIComponent(query);
  switch (provider) {
    case brave: {
      const key = text(savedBrave ?? await host['secret.get']({key: 'brave_api_key'}));
      if (!key) throw new Error('请先配置 Brave Search API 密钥');
      const lang = text(await host['config.get']({key: 'search_language'}));
      const data = await get(`https://api.search.brave.com/res/v1/web/search?q=${q}&count=${count}${lang ? '&search_lang=' + encodeURIComponent(lang) : ''}`,
        {headers: {...headers, 'X-Subscription-Token': key}});
      return {results: results(data.web?.results ?? [], count, brave)};
    }
    case tavily: {
      const key = text(await host['secret.get']({key: 'tavily_api_key'}));
      if (!key) throw new Error('请先配置 Tavily API 密钥');
      const search_depth = await host['config.get']({key: 'tavily_depth'}) === 'advanced' ? 'advanced' : 'basic';
      const data = await get('https://api.tavily.com/search', {headers: {...headers, Authorization: `Bearer ${key}`},
        json: {query, max_results: count, search_depth, include_answer: 'basic'}});
      return {results: results(data.results, count, tavily), answer: text(data.answer, 2200)};
    }
    case searxng: {
      const base = text(await host['config.get']({key: 'searxng_url'})).replace(/\/+$/, '');
      if (!/^https?:\/\/(?:[^/?#@\s]+@)?[^/?#@\s]+(?:\/[^?#\s]*)?$/i.test(base)) throw new Error('请填写 SearXNG 实例地址，例如 https://search.example.org');
      const lang = text(await host['config.get']({key: 'searxng_language'}));
      const endpoint = base.endsWith('/search') ? base : `${base}/search`;
      const data = await get(`${endpoint}?q=${q}&format=json${lang ? '&language=' + encodeURIComponent(lang) : ''}`);
      return {results: results(data.results, count, searxng)};
    }
    default: {
      const data = await get(`https://api.mwmbl.org/api/v2/search/?q=${q}`);
      return {results: results(Array.isArray(data.results)
        ? data.results.map((item: {content?: unknown; url?: unknown; title?: unknown} | null) => item && ({...item, description: item.content}))
        : data.results, count, 'Mwmbl')};
    }
  }
}

export const handlers = {
  async search(input: unknown, host: Host): Promise<unknown> {
    const args = input as {query?: unknown; count?: unknown};
    const query = text(args?.query, 400);
    if (!query) throw new Error('请输入搜索词');
    const count = typeof args.count === 'number' && Number.isFinite(args.count) ? Math.max(1, Math.min(10, Math.floor(args.count))) : 5;
    const configured = await host['config.get']({key: 'search_provider'});
    const selected = typeof configured === 'string' && providers.includes(configured) ? configured : undefined;
    const savedBrave = selected ? undefined : await host['secret.get']({key: 'brave_api_key'});
    const provider = selected ?? (text(savedBrave) ? brave : mwmbl);
    const fallback = provider !== mwmbl && await host['config.get']({key: 'search_fallback'}) === true;
    let fallbackReason = '搜索未返回匹配结果';
    try {
      const found = await searchProvider(provider, query, count, host, savedBrave);
      if (!fallback || found.results.length) return provider === tavily ? {provider, ...found} : found.results;
    } catch (error) {
      if (!fallback) throw error;
      fallbackReason = error instanceof Error ? error.message : String(error);
    }
    try {
      const found = await searchProvider(mwmbl, query, count, host);
      return {provider: mwmbl, fallbackFrom: provider, fallbackReason, results: found.results};
    } catch (error) {
      throw new Error(`${provider}：${fallbackReason}；Mwmbl 回退失败：${error instanceof Error ? error.message : String(error)}`);
    }
  },

  async read(input: unknown, host: Host): Promise<unknown> {
    const args = input as { url?: unknown; cursor?: unknown; snapshot?: unknown; limit?: unknown };
    if (typeof args?.url !== 'string' || !args.url.trim()) throw new Error('请输入网址');
    const cursor = typeof args.cursor === 'number' && Number.isFinite(args.cursor) ? Math.max(0, Math.floor(args.cursor)) : 0;
    const result = response(await host['web.read']({url: args.url, page: cursor ? 'continue' : 'start', ...(typeof args.snapshot === 'string' ? {snapshot: args.snapshot} : {})}), true);
    const contentType = result.contentType ?? result.headers?.['content-type'] ?? '';
    const {title, body, links} = /html|xhtml/i.test(contentType) || /^\s*<(?:!doctype|html|head|body|article|main|div|p)\b/i.test(result.body)
      ? textFromHtml(result.body, result.url ?? args.url) : {title: '', body: result.body.trim(), links: []};
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.min(12_000, Math.floor(args.limit))) : 6000;
    const end = Math.min(body.length, cursor + limit);
    return {url: result.url ?? args.url, ...(title ? {title} : {}), text: body.slice(cursor, end), ...(links.length ? {links} : {}),
      cursor, nextCursor: end < body.length ? end : null, length: body.length,
      ...(result.snapshot ? {snapshot: result.snapshot} : {}), ...(result.truncated ? {truncated: true} : {})};
  },
};
