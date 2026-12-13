import DOMPurify from 'dompurify';
import { Marked, Renderer } from 'marked';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import graphql from 'highlight.js/lib/languages/graphql';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import less from 'highlight.js/lib/languages/less';
import lua from 'highlight.js/lib/languages/lua';
import makefile from 'highlight.js/lib/languages/makefile';
import markdown from 'highlight.js/lib/languages/markdown';
import objectivec from 'highlight.js/lib/languages/objectivec';
import perl from 'highlight.js/lib/languages/perl';
import php from 'highlight.js/lib/languages/php';
import phpTemplate from 'highlight.js/lib/languages/php-template';
import plaintext from 'highlight.js/lib/languages/plaintext';
import python from 'highlight.js/lib/languages/python';
import pythonRepl from 'highlight.js/lib/languages/python-repl';
import r from 'highlight.js/lib/languages/r';
import ruby from 'highlight.js/lib/languages/ruby';
import rust from 'highlight.js/lib/languages/rust';
import scss from 'highlight.js/lib/languages/scss';
import shell from 'highlight.js/lib/languages/shell';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import vbnet from 'highlight.js/lib/languages/vbnet';
import wasm from 'highlight.js/lib/languages/wasm';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

// Keep the language set in step with the offline highlighter on main.
for (const [name, language] of Object.entries({
  bash, c, cpp, csharp, css, diff, go, graphql, ini, java, javascript, json, kotlin, less,
  lua, makefile, markdown, objectivec, perl, php, 'php-template': phpTemplate, plaintext,
  python, 'python-repl': pythonRepl, r, ruby, rust, scss, shell, sql, swift, typescript,
  vbnet, wasm, xml, yaml,
})) hljs.registerLanguage(name, language);

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!);
}

const renderer = new Renderer();
// Message text is untrusted. Keep literal HTML readable as in the existing app.
renderer.html = ({ text, block }) => block
  ? `<p class="markdown-raw">${escapeHtml(text)}</p>` : escapeHtml(text);
const parser = new Marked({ gfm: true, breaks: true, renderer });
const sourceOf = new WeakMap<Node, string>();

function prepare(source: string): DocumentFragment {
  const html = parser.parse(source, { async: false });
  const fragment = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ['style', 'iframe', 'object', 'embed', 'form', 'button', 'textarea', 'select', 'link', 'meta', 'base'],
    FORBID_ATTR: ['style'],
  });

  for (const link of fragment.querySelectorAll<HTMLAnchorElement>('a')) {
    const href = link.getAttribute('href') ?? '';
    if (!/^(https?:|mailto:|tel:)/i.test(href)) {
      link.replaceWith(...link.childNodes);
      continue;
    }
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  for (const input of fragment.querySelectorAll<HTMLInputElement>('input')) {
    if (input.type !== 'checkbox') { input.remove(); continue; }
    input.disabled = true;
    input.setAttribute('aria-label', input.checked ? '已完成' : '未完成');
  }
  return fragment;
}

function languageOf(code: HTMLElement): string {
  return [...code.classList].find(name => name.startsWith('language-'))?.slice('language-'.length) ?? '';
}

function updateCode(target: HTMLElement, source: HTMLElement): string {
  const text = (source.textContent ?? '').replace(/\n$/, '');
  target.className = source.className;
  delete target.dataset.highlighted;
  target.textContent = text;
  const language = languageOf(target);
  if (language && hljs.getLanguage(language)) {
    try { hljs.highlightElement(target); } catch { target.textContent = text; }
  }
  return language;
}

export async function copyText(text: string, trigger: HTMLButtonElement): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return; } catch { /* Try the WebView fallback. */ }
  }
  const buffer = document.createElement('textarea');
  buffer.className = 'markdown-copy-buffer';
  buffer.value = text;
  buffer.readOnly = true;
  buffer.tabIndex = -1;
  buffer.setAttribute('aria-hidden', 'true');
  document.body.append(buffer);
  try {
    buffer.focus({ preventScroll: true });
    buffer.select();
    if (!document.execCommand('copy')) throw new Error('copy failed');
  } finally {
    buffer.remove();
    trigger.focus({ preventScroll: true });
  }
}

function decorateCode(pre: HTMLElement): HTMLElement {
  const code = pre.querySelector<HTMLElement>('code');
  if (!code) return pre;
  const language = updateCode(code, code);
  const block = document.createElement('div');
  block.className = 'markdown-code-block';
  const head = document.createElement('div');
  head.className = 'markdown-code-head';
  const label = document.createElement('span');
  label.className = 'markdown-code-language';
  label.textContent = language || '代码';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'markdown-code-copy button small plain';
  copy.textContent = '复制';
  copy.setAttribute('aria-label', '复制代码');
  const status = document.createElement('span');
  status.className = 'markdown-copy-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  let timer: ReturnType<typeof setTimeout> | undefined;
  copy.addEventListener('click', async () => {
    if (timer) clearTimeout(timer);
    try {
      await copyText(code.textContent ?? '', copy);
      copy.textContent = '已复制';
      status.textContent = '代码已复制';
    } catch {
      copy.textContent = '复制失败';
      status.textContent = '复制失败，请手动选择代码复制';
    }
    timer = setTimeout(() => { copy.textContent = '复制'; status.textContent = ''; }, 1500);
  });
  head.append(label, copy, status);
  pre.classList.add('message-code');
  pre.replaceWith(block);
  block.append(head, pre);
  return block;
}

function decorate(node: Node): Node {
  if (!(node instanceof HTMLElement)) return node;
  let root = node;
  const tables = [...(root.matches('table') ? [root] : []), ...root.querySelectorAll<HTMLElement>('table')];
  for (const table of tables) {
    const wrapper = document.createElement('div');
    wrapper.className = 'markdown-table';
    table.replaceWith(wrapper);
    wrapper.append(table);
    if (root === table) root = wrapper;
  }
  const blocks = [...(root.matches('pre') ? [root] : []), ...root.querySelectorAll<HTMLElement>('pre')];
  for (const pre of blocks) {
    const block = decorateCode(pre);
    if (root === pre) root = block;
  }
  return root;
}

/** Update in place; unchanged blocks and an active code block retain their DOM nodes. */
export function updateMarkdown(body: HTMLElement, text: string): void {
  body.classList.add('message-body', 'markdown-body');
  const fragment = prepare(text);
  const blocks = [...fragment.childNodes].filter(node => node.nodeType !== Node.TEXT_NODE || node.textContent?.trim());
  for (const [index, source] of blocks.entries()) {
    const signature = source instanceof Element ? source.outerHTML : source.textContent ?? '';
    const previous = body.childNodes[index];
    if (previous && sourceOf.get(previous) === signature) continue;
    if (previous instanceof HTMLElement && previous.classList.contains('markdown-code-block') &&
        source instanceof HTMLElement && source.matches('pre')) {
      const oldCode = previous.querySelector<HTMLElement>('pre > code');
      const newCode = source.querySelector<HTMLElement>('code');
      const label = previous.querySelector<HTMLElement>('.markdown-code-language');
      if (oldCode && newCode && label) {
        label.textContent = updateCode(oldCode, newCode) || '代码';
        sourceOf.set(previous, signature);
        continue;
      }
    }
    const next = decorate(source);
    sourceOf.set(next, signature);
    if (previous) previous.replaceWith(next);
    else body.append(next);
  }
  while (body.childNodes.length > blocks.length) body.lastChild?.remove();
}

/** Create a message body ready to attach to the history or a live stream. */
export function renderMarkdown(text: string): HTMLElement {
  const body = document.createElement('div');
  updateMarkdown(body, text);
  return body;
}
