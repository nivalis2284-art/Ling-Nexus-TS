import type { Channel } from '../core/types.js';
import { BUILTIN_FRONTEND_ID, builtinFrontend, type FrontendHost, type FrontendList,
  type FrontendPack, type FrontendPlatform, type MountFrontend } from './types.js';

const entryUrl = new URL(location.pathname, location.href);
const defaultRequested = new URLSearchParams(location.search).get('safe') === '1';
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 360);

function messageBox(kind: 'notice' | 'failed', message: string, buttonText: string, action?: () => void) {
  const box = document.createElement('div');
  box.className = `host-${kind}`; box.setAttribute('role', 'alert');
  const label = document.createElement('span');
  label.textContent = message;
  const button = document.createElement('button');
  button.textContent = buttonText;
  button.onclick = action ?? (() => box.remove());
  box.append(label, button); return box;
}
function notice(message: string): void {
  document.querySelector('.host-notice')?.remove();
  document.body.append(messageBox('notice', message, '关闭'));
}
export function showStartupError(error: unknown): void {
  (document.getElementById('app') ?? document.body).replaceChildren(
    messageBox('failed', `Nexus 启动失败：${errorText(error)}`, '重新启动',
    () => location.replace(defaultRequested ? new URL('?safe=1', entryUrl) : entryUrl)));
}

async function mountPack(pack: FrontendPack, container: HTMLElement, host: FrontendHost): Promise<void> {
  const base = new URL(pack.id === BUILTIN_FRONTEND_ID ? './builtin/' : `/frontends/${encodeURIComponent(pack.id)}/`, entryUrl);
  const asset = (path: string) => new URL(path.split('/').map(encodeURIComponent).join('/'), base).href;
  const links: HTMLLinkElement[] = [];
  let cleanup: void | (() => void) = undefined;
  const hasContent = () => container.firstElementChild || container.textContent?.trim();
  try {
    await Promise.all((pack.styles ?? []).map(path => new Promise<void>((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet'; link.href = asset(path);
      link.onload = () => resolve(); link.onerror = () => reject(new Error(`无法加载样式 ${path}`));
      links.push(link); document.head.append(link);
    })));
    const module = await import(asset(pack.entry)) as {mount?: MountFrontend};
    if (typeof module.mount !== 'function') throw new Error('入口缺少 mount(container, host) 导出');
    cleanup = await module.mount(container, host);
    if (pack.id !== BUILTIN_FRONTEND_ID && !hasContent()) {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (!hasContent()) throw new Error('界面挂载后为空');
    }
    if (cleanup) window.addEventListener('pagehide', event => {if (!event.persisted) cleanup?.();});
  } catch (error) {
    links.forEach(link => link.remove());
    try { cleanup?.(); } catch (cause) { console.error(cause); }
    throw error;
  }
}

export async function bootFrontend(channel: Channel, platform: FrontendPlatform): Promise<void> {
  const container = document.getElementById('app');
  if (!container) throw new Error('未找到 Nexus 界面容器');
  let list: FrontendList = {packs: [], selected: BUILTIN_FRONTEND_ID};
  try {list = await channel.call<FrontendList>('frontend.list');}
  catch (error) {notice(`无法读取前端包设置：${errorText(error)}`);}
  const forced = defaultRequested || Boolean(list.forcedDefault);
  const pack = (forced ? undefined : list.packs.find(pack => pack.id === list.selected && pack.platforms.includes(platform))) ?? builtinFrontend;
  const host = (current: FrontendPack, safeMode: boolean): FrontendHost => ({
    channel, platform, pack: current, safeMode,
    reloadFrontend: () => location.replace(entryUrl),
    async useDefaultFrontend() {await channel.call('frontend.select', {id: BUILTIN_FRONTEND_ID}); location.replace(entryUrl);},
  });
  window.addEventListener('error', event => notice(`界面出现错误：${errorText(event.error ?? event.message)}`));
  window.addEventListener('unhandledrejection', event => notice(`界面出现错误：${errorText(event.reason)}`));
  try {await mountPack(pack, container, host(pack, forced));}
  catch (error) {
    if (pack.id === BUILTIN_FRONTEND_ID) throw error;
    const fallback = document.createElement('div');
    fallback.id = 'app'; container.replaceWith(fallback);
    await mountPack(builtinFrontend, fallback, host(builtinFrontend, true));
    notice(`前端包「${pack.name}」启动失败，已临时使用默认界面：${errorText(error)}。可在设置中重试。`);
  }
}
