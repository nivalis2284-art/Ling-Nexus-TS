import {useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties} from 'react';
import {Bell, ChevronRight, Check, ChevronDown, ChevronLeft, CircleHelp, FolderOpen, ListChecks, Menu, MessageSquare,
  Pause, PanelLeft, Plus, Puzzle, Settings, X, BriefcaseBusiness, TriangleAlert} from 'lucide-react';
import type { ContextView, Attachment, Channel, EntityProfile, RunView, Snapshot } from '../../core/types.js';
import type { FrontendHost } from '../../frontend-host/types.js';
import { Dialog, useDialogDismiss } from '../Dialog.js';
import { ContextPanel, WorkPanel } from '../context/index.js';
import { Conversation } from '../conversation/index.js';
import type { Artifact } from '../conversation/MarkdownView.js';
import { useLiveState } from '../live-state.js';

import {EntityForm} from '../entities.js';
import {NewWorkDialog} from '../workbench.js';
import {isActive, isIdle, statusLabels as statuses, invoke} from '../conversation/shared.js';
import {confirmAction} from '../confirm.js';
import {WorkCenter} from './Works.js';
import {Mark, Slider, useReplayMotion, useSwap, type SwapDir} from './Motion.js';
import {SettingsBody, SettingsMenu, type Theme} from './Settings.js';
import {PluginGrid, PluginWing, PluginToggle} from './Plugins.js';
import {ArtifactView} from './Artifact.js';
import {SelectOverlay} from './SelectOverlay.js';

type View = 'chat' | 'works' | 'plugins' | 'settings' | 'work';
type Route = {view: View; work?: string; section?: string; plugin?: string};
type Drawer = 'context' | 'work' | 'artifact';
type Notice = {message: string; kind: 'error' | 'success'; targetId?: string};
type Notify = (message: string, kind?: 'error' | 'success', targetId?: string) => void;
const shortPath = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path;
const modeQuery = '(max-width: 860px)';
const ringCircumference = 2 * Math.PI * 7.5;

function routeDir(from: Route, to: Route): SwapDir {
  if (from.view === 'works' && to.view === 'work') return 'forward';
  if (from.view === 'work' && to.view === 'works') return 'back';
  if (from.view === 'settings' && to.view === 'settings') {
    if (!from.section && to.section) return 'forward';
    if (from.section && !to.section) return 'back';
    return 'fade';
  }
  if (from.view === 'plugins' && to.view === 'plugins') {
    if (!from.plugin && to.plugin) return 'forward';
    if (from.plugin && !to.plugin) return 'back';
    return 'fade';
  }
  if (from.view !== 'settings' && to.view === 'settings') return 'forward';
  if (from.view === 'settings' && to.view !== 'settings') return 'back';
  return 'fade';
}

function getTheme(): Theme {
  try {
    const stored = localStorage.getItem('nexus:default-theme');
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored;
  } catch { /* The current document can still set a theme. */ }
  return 'light';
}

function useCompact(): boolean {
  const [compact, setCompact] = useState(() => matchMedia(modeQuery).matches);
  useEffect(() => {
    const query = matchMedia(modeQuery);
    const change = () => setCompact(query.matches);
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, []);
  return compact;
}

function ContextRing({channel, run, compact}: {channel: Channel; run?: RunView; compact: boolean}) {
  const [value, set] = useState<number>();
  useEffect(() => {
    set(undefined);
    if (!run) return;
    let live = true;
    const timer = setTimeout(() => {
      channel.call<ContextView | null>('context', {runId: run.id}).then(item => {
        if (live && item?.contextWindow && item.estimatedInputTokens !== undefined)
          set(Math.round(100 * item.estimatedInputTokens / item.contextWindow));
      }).catch(() => {});
    }, 180);
    return () => { live = false; clearTimeout(timer); };
  }, [channel, run?.id, run?.historyCount, run?.historyVersion, run?.modelId]);
  const pct = value === undefined ? 0 : Math.min(100, Math.max(0, value));
  const offset = ringCircumference * (1 - pct / 100);
  const stroke = pct >= 85 ? 'var(--err)' : pct >= 68 ? 'var(--warn)' : 'var(--iris-500)';
  return <>
    <svg width="18" height="18" viewBox="0 0 20 20" role="img" aria-label={value === undefined ? '上下文占用' : '上次请求占用 ' + value + '%'}>
      <circle cx="10" cy="10" r="7.5" stroke="var(--iris-150)" strokeWidth="2.2" fill="none" />
      <circle className="ctx-ring-progress" cx="10" cy="10" r="7.5" stroke={value === undefined ? 'var(--line-strong)' : stroke}
        strokeWidth="2.2" strokeLinecap="round" fill="none" transform="rotate(-90 10 10)"
        strokeDasharray={ringCircumference.toFixed(2)} strokeDashoffset={value === undefined ? (ringCircumference * 0.72).toFixed(2) : offset.toFixed(2)} />
    </svg>
    {!compact && <span className="tabular">{value !== undefined ? value + '%' : '上下文'}</span>}
  </>;
}

function StatusDot({status}: {status: RunView['status']}) {
  return <span className="work-status-dot" data-status={status} title={statuses[status]} aria-label={statuses[status]} role="img" />;
}

export function Workbench({host}: {host: FrontendHost}) {
  const {channel} = host;
  const {snapshot, error, reload} = useLiveState(channel);
  const [theme, setTheme] = useState<Theme>(getTheme);
  const scope = snapshot && !snapshot.needsOnboarding ? `${snapshot.entity?.id ?? 'default'}:${snapshot.epoch}` : undefined;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const [notice, setNotice] = useState<Notice>();
  const [displayedNotice, setDisplayedNotice] = useState<Notice>();
  const [noticeLeaving, setNoticeLeaving] = useState(false);

  const dismissNotice = useCallback(() => setNotice(undefined), []);

  // Only a switch or restore result may follow its target into a new runtime.
  const notify = useCallback<Notify>((message, kind = 'success', targetId) => {
    if (currentScope.current === scope || (targetId && currentScope.current?.startsWith(targetId + ':'))) {
      setNotice({message, kind, targetId});
    }
  }, [scope]);

  // Synchronously drop stale notices when switching epoch/entity so nothing leaks across scopes.
  useLayoutEffect(() => {
    setNotice(previous => {
      const kept = previous?.targetId && previous.targetId === snapshot?.entity?.id
        ? {...previous, targetId: undefined} : undefined;
      setDisplayedNotice(kept);
      setNoticeLeaving(false);
      return kept;
    });
  }, [scope]);

  useEffect(() => {
    if (notice) {
      setDisplayedNotice(notice);
      setNoticeLeaving(false);
      return;
    }
    if (!displayedNotice) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setDisplayedNotice(undefined);
      setNoticeLeaving(false);
      return;
    }
    setNoticeLeaving(true);
    const timer = window.setTimeout(() => {
      setDisplayedNotice(undefined);
      setNoticeLeaving(false);
    }, 240);
    return () => clearTimeout(timer);
  }, [notice]);

  const entityName = snapshot?.entity?.name;

  useEffect(() => {
    document.title = entityName ? entityName + ' — Ling Nexus' : 'Ling Nexus';
  }, [entityName]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('nexus:default-theme', theme); } catch { /* Theme is usable without storage. */ }
  }, [theme]);
  useEffect(() => {
    if (!notice || notice.kind === 'error') return;
    const timer = setTimeout(() => setNotice(undefined), 3_800);
    return () => clearTimeout(timer);
  }, [notice]);

  if (!snapshot) {
    return <div className="connection-view"><Mark size={36} /><h1>Ling Nexus</h1>
      <p role={error ? 'alert' : 'status'} className={error ? 'error-text' : 'muted'}>{error || '正在连接本地服务…'}</p>
      {error && <button type="button" className="button" onClick={() => void reload()}>重新连接</button>}</div>;
  }
  if (snapshot.needsOnboarding) {
    return <main className="shell entity-onboarding">
      <div className="onboarding-card stagger-wave">
        <EntityForm action="开始相处" submit={async input => { await channel.call('entity.create', input); await reload(); }}
          preview={<header className="onboarding-head">
            <span className="empty-orb onboarding-orb"><Mark size={30} /></span>
            <h1>欢迎来到 Ling Nexus</h1>
            <p className="muted">给你的第一位伙伴起个名字。</p>
          </header>} />
      </div>
    </main>;
  }
  return <>
    <EntityWorkbench key={scope} {...{host, snapshot, error, reload, theme, setTheme, notify, dismissNotice}} />
    <SelectOverlay />
    {displayedNotice && <div className={'workspace-toast' + (noticeLeaving ? ' is-leaving' : '')}
      role={displayedNotice.kind === 'error' ? 'alert' : 'status'} data-kind={displayedNotice.kind}>
      {displayedNotice.kind === 'error' ? <CircleHelp size={18} /> : <Check size={18} />}
      <span>{displayedNotice.message}</span>
      <button type="button" className="icon-button" aria-label="关闭提示" onClick={dismissNotice}><X size={15} /></button>
    </div>}
  </>;
}

function EntityWorkbench({host, snapshot, error, reload, theme, setTheme, notify, dismissNotice}: {
  host: FrontendHost; snapshot: Snapshot; error: string; reload: () => Promise<void>;
  theme: Theme; setTheme: (theme: Theme) => void; notify: Notify; dismissNotice: () => void;
}) {
  const {channel} = host;

  const [stack, setStack] = useState<Route[]>([{view: 'chat'}]);
  const target = stack.at(-1)!;
  const swap = useSwap(target, routeDir, 240);
  const route = swap.current;
  const {view, work: selectedWorkId} = route;
  const [section, setSection] = useState('服务商与模型');
  const [settingsVisited, visitSettings] = useState(false);
  const [selectedPlugin, setPlugin] = useState<string>();
  const [removingWorkId, setRemovingWorkId] = useState<string>();
  const selectedWork = useRef(selectedWorkId);
  selectedWork.current = selectedWorkId;
  const workId = selectedWorkId === removingWorkId || (swap.leaving && !snapshot.runs.some(run => run.id === selectedWorkId)) ? undefined : selectedWorkId;
  const [fallbackWork, setFallbackWork] = useState<RunView>();
  const [workLookup, setWorkLookup] = useState(false);
  const [drawer, setDrawer] = useState<Drawer>();
  const [artifact, setArtifact] = useState<Artifact>();
  const [rail, setRail] = useState(true);
  const [mobileRail, setMobileRail] = useState(false);
  const [projectPicker, setProjectPicker] = useState(false);
  const [projectBusy, setProjectBusy] = useState(false);
  const [newWork, setNewWork] = useState<Attachment[]>();
  const [notifications, setNotifications] = useState(false);
  const [entityDialog, setEntityDialog] = useState<'list' | 'create' | 'rename'>();
  const [entityBusy, setEntityBusy] = useState(false);
  const [entityError, setEntityError] = useState('');
  const [scrolled, setScrolled] = useState(false);
  const compact = useCompact();

  const railTarget = target.view === 'settings' && !compact ? 'settings' : 'main';
  const railSwap = useSwap(railTarget, (from, to) => to === 'settings' ? 'forward' : 'back', 200);
  const entityMode = entityDialog ?? 'list';
  const entitySwap = useSwap(entityMode, (from, to) => from === 'list' && to !== 'list' ? 'forward' : from !== 'list' && to === 'list' ? 'back' : 'fade', 180);

  const stageContentRef = useRef<HTMLDivElement>(null);
  const settingsScrollRef = useRef<HTMLDivElement>(null);

  const pluginId = view === 'plugins' ? route.plugin ?? selectedPlugin : undefined;
  const detail = snapshot.plugins.find(item => item.manifest.id === pluginId);
  const pluginPage = compact && detail;
  const menu = compact && view === 'settings' && !route.section;
  const chat = view === 'chat' || view === 'work';
  const wing = detail && !compact ? 'plugin-detail' : chat ? drawer : undefined;
  const {current: previousWing} = useSwap(wing, undefined, 360);
  const shownDrawer = wing ?? previousWing;
  const hasDrawer = !!wing;
  const mobileDrawing = compact && hasDrawer;
  const mobileNavigating = compact && mobileRail;
  const lastPlugin = useRef(detail);
  if (detail) lastPlugin.current = detail;
  const sidebarOpen = compact ? mobileRail : rail;
  const toggleRail = () => compact ? setMobileRail(value => !value) : setRail(value => !value);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  const sidebarClose = useRef<HTMLButtonElement>(null);
  const drawerSlot = useRef<HTMLElement>(null);
  const drawerToggle = useRef<HTMLButtonElement>(null);
  const drawerClose = useRef<HTMLButtonElement>(null);
  const desktop = host.platform === 'desktop';

  useReplayMotion(stageContentRef, swap.seq, chat);
  useReplayMotion(settingsScrollRef, swap.seq, view === 'settings' && !menu);

  useEffect(() => { setScrolled(false); }, [view, workId, route.section, route.plugin]);
  useEffect(() => {
    if (!compact) setMobileRail(false);
    else if (mobileRail) sidebarClose.current?.focus({preventScroll: true});
  }, [compact, mobileRail]);
  useEffect(() => {
    if (hasDrawer) drawerClose.current?.focus({preventScroll: true});
  }, [compact, hasDrawer]);

  const liveWork = snapshot?.runs.find(run => run.id === workId);
  useEffect(() => {
    if (liveWork || !workId) {
      setFallbackWork(undefined);
      setWorkLookup(false);
      return;
    }
    let current = true;
    setWorkLookup(true);
    setFallbackWork(undefined);
    void channel.call<RunView[]>('work.list', {archived: true}).then(runs => {
      if (current) setFallbackWork(runs.find(run => run.id === workId));
    }).catch(err => {
      if (current) notify(err instanceof Error ? err.message : String(err), 'error');
    }).finally(() => {
      if (current) setWorkLookup(false);
    });
    return () => { current = false; };
  }, [channel, liveWork, notify, snapshot?.epoch, workId]);

  function go(next: Route[]) {
    setMobileRail(false);
    setDrawer(undefined);
    setPlugin(undefined);
    setStack(next);
    dismissNotice();
  }
  function navigate(next: View, group?: string) {
    if (next === 'settings') {
      visitSettings(true);
      if (group) setSection(group);
      if (!compact) setRail(true);
      go([...stack.filter(page => page.view !== 'settings'), {view: 'settings'}, ...(group && compact ? [{view: 'settings' as const, section: group}] : [])]);
    } else go([{view: next}]);
  }
  function openWork(id: string) {
    if (desktop) go([{view: 'works'}, {view: 'work', work: id}]);
  }
  function choosePlugin(id?: string) {
    if (compact || route.plugin) go([{view: 'plugins'}, ...(id ? [{view: 'plugins' as const, plugin: id}] : [])]);
    else setPlugin(id);
  }
  function back() {
    if (mobileRail) { closeMobileRail(); return true; }
    if (wing === 'plugin-detail') { choosePlugin(); return true; }
    if (drawer) { closeDrawer(); return true; }
    if (stack.length > 1) { go(stack.slice(0, -1)); return true; }
    if (detail) { choosePlugin(); return true; }
    return false;
  }
  const removingWork = (id: string) => {
    if (selectedWork.current !== id) return;
    setRemovingWorkId(id);
    return () => setRemovingWorkId(current => current === id ? undefined : current);
  };
  const removedWork = (id: string) => {
    if (selectedWork.current === id) navigate('chat');
  };
  const openDrawer = (next: Drawer) => {
    setMobileRail(false);
    setDrawer(next);
  };
  const restoreFocus = (from: HTMLElement | null, to: HTMLButtonElement | null) => {
    if (from && to) requestAnimationFrame(() => {
      if (document.activeElement === from || document.activeElement === document.body) to.focus({preventScroll: true});
    });
  };
  const closeDrawer = () => {
    const focused = drawerSlot.current?.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    setDrawer(undefined);
    restoreFocus(focused, drawerToggle.current);
  };
  const closeMobileRail = () => {
    const focused = sidebarClose.current?.closest('aside')?.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    setMobileRail(false);
    restoreFocus(focused, sidebarToggle.current);
  };
  const openArtifact = (value: Artifact) => {
    setArtifact(value);
    openDrawer('artifact');
  };

  useLayoutEffect(() => {
    const api = window as Window & {lingNexusBack?: () => boolean};
    api.lingNexusBack = () => {
      const dialog = Array.from(document.querySelectorAll<HTMLDialogElement>('dialog[open]')).at(-1);
      if (dialog) {
        dialog.dispatchEvent(new Event('cancel', {cancelable: true}));
        return true;
      }
      if (document.querySelector('.conversation-shortcuts')) {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
        return true;
      }
      if (back()) return true;
      if (view !== 'chat') {
        navigate('chat');
        return true;
      }
      return false;
    };
    function escape(event: KeyboardEvent) {
      if (!event.defaultPrevented && event.key === 'Escape' && !document.querySelector('dialog[open]') && back()) event.preventDefault();
    }
    window.addEventListener('keydown', escape);
    return () => { delete api.lingNexusBack; window.removeEventListener('keydown', escape); };
  });
  async function applyProject(action: string, input: unknown) {
    setProjectBusy(true);
    try {
      await channel.call(action, input);
      await reload();
      setProjectPicker(false);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setProjectBusy(false);
    }
  }

  const state = fallbackWork?.id === workId && fallbackWork && !liveWork
    ? {...snapshot, runs: [...snapshot.runs, fallbackWork]} : snapshot;
  const main = state.runs.find(run => run.scope === 'main');
  const projectDisabled = projectBusy || Boolean(main && !isIdle(main));
  const work = state.runs.find(run => run.id === workId);
  const current = workId ? work : main;
  const workspace = state.settings.workspace;
  const project = state.projects.find(item => item.workspace === workspace);
  const works = state.runs.filter(run => run.scope !== 'main' && !run.archived && (run.scope === 'work' || run.parentId === 'main'));
  const sorted = works.sort((left, right) => Number(isActive(right)) - Number(isActive(left)) || (right.created ?? 0) - (left.created ?? 0));
  const entity = state.entity;
  const entityName = entity?.name ?? '主交流';
  const hasPendingRuns = state.runs.some(run => isActive(run) || Boolean(run.pending));
  async function manageEntity(action: string, input: unknown) {
    setEntityBusy(true);
    setEntityError('');
    try {
      const result = await channel.call<EntityProfile>(action, input);
      await reload();
      setEntityDialog(undefined);
      if (hasPendingRuns && entity && (action === 'entity.switch' || action === 'entity.create')) {
        notify('已暂停 ' + entity.name + '，切换至 ' + result.name, 'success', result.id);
      }
    } finally { setEntityBusy(false); }
  }
  const selectEntity = (action: string, input: unknown) => void manageEntity(action, input).catch(err =>
    setEntityError(err instanceof Error ? err.message : String(err)));
  const panelProps = {channel, state, notify, reload, workId};
  const settingsProps = {host, state, notify, reload};

  const chooseSection = (title: string) => {
    setSection(title);
    if (compact) go([...stack.filter(page => !page.section), {view: 'settings', section: title}]);
    else {
      document.querySelector('.settings-scroll')?.scrollTo({top: 0, behavior: 'smooth'});
      setScrolled(false);
    }
  };
  const menuProps = {props: settingsProps, selected: section, select: chooseSection, back, collapse: toggleRail};
  const title = view === 'settings' ? menu ? '设置' : section : view === 'works' ? '工作中心' :
    view === 'plugins' ? pluginPage ? detail.manifest.name : '插件' : workId ? work?.title ?? '工作详情' : '主交流';
  const pending = state.runs.filter(item => item.pending && (!chat || item.id !== current?.id));
  const hasBack = !!workId || !!pluginPage || (compact && view === 'settings');
  const backLabel = workId ? '工作中心' : pluginPage ? '插件' : !menu && view === 'settings' ? '设置' : '返回';
  const mainItems = [
    {id: 'chat', name: '主交流', Icon: MessageSquare},
    ...(desktop ? [{id: 'works' as const, name: '工作中心', Icon: BriefcaseBusiness}] : []),
    {id: 'plugins', name: '插件', Icon: Puzzle},
  ] as const;
  const activeNavKey = target.view === 'work' ? 'works' : target.view;
  const context = () => drawer === 'context' ? closeDrawer() : openDrawer('context');
  const progress = () => drawer === 'work' ? closeDrawer() : openDrawer('work');
  const pendingTarget = pending[0];
  const railStagger = railSwap.seq > 0 && !railSwap.leaving
    ? ' stagger-wave ' + (railSwap.dir === 'forward' ? 'stagger-forward' : 'stagger-back') : '';

  return <div className="workbench shell" data-compact={compact || undefined} data-rail={sidebarOpen ? 'open' : 'closed'}
    data-sidebar={sidebarOpen ? 'open' : 'closed'} data-drawer={hasDrawer ? 'open' : 'closed'}>
    <aside className="sidebar-slot rail-shell" aria-label="工作台导航" inert={!sidebarOpen || mobileDrawing}>
      <div className="rail">
        <div key={railSwap.current} className={'rail-mode-host ' + railSwap.motion + railStagger}>
          {railSwap.current === 'settings' ? <SettingsMenu {...menuProps} /> : <>
            <div className="rail-head">
              <button type="button" className="brand-entity-btn entity-trigger" disabled={!entity} onClick={() => { setMobileRail(false); setEntityDialog('list'); }}
                aria-label={'切换个体，当前为 ' + entityName}>
                <span className="brand-emblem"><Mark size={18} /></span>
                <span className="brand-stack"><strong className="brand-word">Nexus</strong>
                  {entity && <span className="entity-chip-mini truncate">{entityName}</span>}</span><ChevronDown size={14} />
              </button>
              <button type="button" className="icon-button" ref={sidebarClose} aria-label="收起侧栏" onClick={toggleRail}><PanelLeft size={17} /></button>
            </div>
            <nav className="nav-rail-track sidebar-main" aria-label="主导航"><Slider vertical activeKey={activeNavKey} />
              <div className="nav-section">{mainItems.map(({id, name, Icon}) =>
                <button type="button" key={id} className="rail-item" aria-current={activeNavKey === id ? 'page' : undefined}
                  onClick={() => navigate(id)}><Icon size={17} /><span>{name}</span>
                  {id === 'works' && !!sorted.length && <span className={'rail-count tabular' + (sorted.some(w => w.pending) ? ' warn' : '')}>{sorted.length}</span>}
                </button>)}</div>
              {desktop && <section className="nav-section"><div className="nav-section-head"><span>进行中的工作</span>
                <button type="button" className="icon-button rail-head-add" aria-label="新建工作" onClick={() => { setMobileRail(false); setNewWork([]); }}><Plus size={15} /></button></div>
                {sorted.slice(0, 3).map(run => <button type="button" key={run.id} className="rail-item rail-work-item" title={run.title}
                  aria-pressed={workId === run.id} onClick={() => openWork(run.id)}><StatusDot status={run.status} /><span className="truncate">{run.title}</span></button>)}
                {!works.length && <p className="sidebar-empty">暂无进行中的后台工作</p>}
              </section>}
            </nav>
            <footer className="rail-footer">
              {desktop && <button type="button" className="workspace-chip project-trigger" onClick={() => { setMobileRail(false); setProjectPicker(true); }}>
                <FolderOpen size={16} /><span className="ws-meta"><strong className="truncate">{project?.name || shortPath(workspace)}</strong>
                <small className="truncate">{workspace}</small></span><ChevronDown size={14} /></button>}
              <div className="rail-util-row">
                <button type="button" className="rail-util-btn" onClick={() => navigate('settings')}>
                  <Settings size={16} /><span>设置</span>
                </button>
              </div>
            </footer>
          </>}
        </div>
      </div>
    </aside>
    <button type="button" className={'mobile-scrim' + (mobileNavigating ? ' visible' : '')} aria-label="关闭导航"
      aria-hidden={!mobileNavigating || undefined} tabIndex={mobileNavigating ? 0 : -1} inert={!mobileNavigating || undefined} onClick={closeMobileRail} />
    <div className="canvas-frame"><div className="canvas-sheet" data-companion={wing ?? 'closed'}>
      <div className={'workspace-stage primary-pane' + (chat ? '' : ' is-card-plane')} inert={mobileNavigating || mobileDrawing}
        onScrollCapture={event => {
          const el = event.target as HTMLElement;
          if (el?.classList?.contains('view-scroll') || el?.classList?.contains('conversation-scroll')) {
            setScrolled(el.scrollTop > 6);
          }
        }}>
        <header className={'canvas-header stage-toolbar' + (scrolled ? ' is-scrolled' : '')} data-work={!!workId || undefined}>
          <div className="header-left">
            {hasBack ? <button type="button" className="header-back-btn" aria-label="返回" onClick={back}><ChevronLeft size={19} /><span>{backLabel}</span></button>
              : (!sidebarOpen || compact) && <button type="button" ref={sidebarToggle} aria-label="打开侧栏" className="icon-button" onClick={toggleRail}><Menu size={19} /></button>}
            <div className="header-title-row toolbar-heading"><span key={title} className="header-title stage-title truncate title-entering">{title}</span>
              {chat && current && current.status !== 'idle' && <span className="toolbar-status"><StatusDot status={current.status} />{statuses[current.status]}</span>}
            </div>
          </div>
          <div className="header-right">
            {pendingTarget && <button type="button" className="header-attention-btn" onClick={() => {
              if (pendingTarget.scope === 'main') navigate('chat'); else openWork(pendingTarget.id);
            }}><TriangleAlert size={14} /><span>{pending.length} 项待处理</span><span className="attn-cta">→</span></button>}
            {chat && current && isActive(current) && !current.pending && <button type="button" className="icon-button" aria-label="暂停" title="暂停"
              onClick={() => void invoke(channel, notify, reload, 'run.control', {runId: current.id, action: 'pause'})}><Pause size={16} /></button>}
            {pluginPage && <PluginToggle props={settingsProps} plugin={detail} />}
            {work && <button type="button" className={'icon-button' + (drawer === 'work' ? ' active' : '')} aria-label="切换工作进度清单" onClick={progress}><ListChecks size={18} /></button>}
            {chat && <button type="button" className={'ctx-ring-btn' + (drawer === 'context' ? ' active' : '')} ref={drawerToggle} aria-expanded={hasDrawer}
              aria-label={hasDrawer ? '关闭右侧抽屉' : '打开上下文'} title="查看上下文占用" onClick={hasDrawer ? closeDrawer : context}>
              <ContextRing channel={channel} run={current} compact={compact} /></button>}
            {!!state.notifications.length && <button type="button" className="icon-button notification-trigger" aria-label="通知" onClick={() => setNotifications(true)}><Bell size={18} /><i className="notif-dot" /></button>}
          </div>
        </header>
        {error && <div className="connection-warning" role="alert">{error}<button type="button" className="button small" onClick={() => void reload()}>重连</button></div>}

        <div ref={stageContentRef} className={'stage-content ' + swap.motion} hidden={!chat || Boolean(workId && !work)}>
          <Conversation {...panelProps} smooth onArtifact={openArtifact} onOpenWork={desktop ? openWork : undefined}
            onSettings={() => navigate('settings', '服务商与模型')} onNewWork={desktop ? setNewWork : undefined}
            banner={work && <div className="work-banner-card">
              <div className="work-banner-head"><strong>{work.title}</strong>
                <button type="button" className="button small" onClick={progress}>{drawer === 'work' ? '收起进度清单' : '查看进度清单'}</button></div>
              <p className="work-banner-goal">{work.work?.goal || work.work?.summary}</p></div>} />
        </div>
        {chat && workId && !work && <div className="connection-view"><p className="muted">{workLookup ? '正在读取工作…' : '找不到这项工作。'}</p><button type="button" className="button" onClick={() => navigate('chat')}>{entity ? '回到 ' + entityName : '回到主交流'}</button></div>}

        {view === 'works' && <div className={'view-scroll ' + swap.motion}><WorkCenter props={panelProps} open={openWork} create={() => setNewWork([])} /></div>}
        {view === 'plugins' && <div className={'view-scroll ' + swap.motion}>
          {pluginPage ? <PluginWing props={settingsProps} plugin={detail} mobile close={() => choosePlugin()} /> :
            <PluginGrid props={settingsProps} selected={pluginId} choose={choosePlugin} mobile={compact} />}</div>}
        {menu && <div className={'view-scroll ' + swap.motion}><SettingsMenu {...menuProps} mobile /></div>}
        {settingsVisited && <div ref={settingsScrollRef} className={'view-scroll settings-scroll ' + swap.motion} hidden={view !== 'settings' || menu}>
          <SettingsBody props={settingsProps} open={view === 'settings' && !menu} selected={section} theme={theme} setTheme={setTheme} />
        </div>}
      </div>
      <button type="button" className={'mobile-scrim' + (mobileDrawing ? ' visible' : '')} aria-label="关闭右侧抽屉"
        aria-hidden={!mobileDrawing || undefined} tabIndex={mobileDrawing ? 0 : -1} inert={!mobileDrawing || undefined} onClick={closeDrawer} />
      <aside className="companion-shell drawer-slot" ref={drawerSlot} inert={!hasDrawer}>
        <div className="companion workspace-drawer" role={mobileDrawing ? 'dialog' : undefined} aria-modal={mobileDrawing || undefined}>
          <div className="companion-head">
            <strong className="companion-title">{{context: '上下文占用', work: '工作进度与清单', artifact: '产物预览', 'plugin-detail': '插件详情'}[shownDrawer ?? 'context']}</strong>
            <button type="button" className="icon-button" aria-label="关闭面板" ref={drawerClose} onClick={back}><X size={18} /></button>
          </div>
          <div key={shownDrawer} className={'companion-body' + (compact ? '' : ' swap-enter-fade')}>
            {shownDrawer === 'context' && <ContextPanel {...panelProps} />}
            {shownDrawer === 'work' && work && <WorkPanel {...panelProps} onOpenWork={openWork} onNewWork={() => setNewWork([])}
              onRemovingWork={removingWork} onRemovedWork={removedWork} onSettings={() => navigate('settings')} />}
            {shownDrawer === 'artifact' && artifact && <ArtifactView host={host} artifact={artifact} notify={notify} />}
            {shownDrawer === 'plugin-detail' && lastPlugin.current && <PluginWing props={settingsProps} plugin={lastPlugin.current}
              key={lastPlugin.current.manifest.id} close={() => choosePlugin()} mobile={false} />}
          </div>
        </div>
      </aside>
    </div></div>
    {projectPicker && <Dialog title="切换项目" close={() => setProjectPicker(false)}>
      <div className="project-choice-list">
        {state.projects.map(item => <button type="button" className="project-choice" key={item.id} disabled={item.workspace === workspace || projectDisabled} onClick={() => void applyProject('project.select', {id: item.id})}>
          <FolderOpen size={17} /><span><strong>{item.name}</strong><small>{item.workspace}</small></span>{item.workspace === workspace ? <Check size={17} /> : <ChevronRight size={17} />}</button>)}
      </div>
      <div className="actions">
        <button type="button" className="button" disabled={projectDisabled}
          onClick={() => void (async () => {
            setProjectBusy(true);
            try {
              const result = await channel.call<{path: string | null}>('desktop.folder.pick', {initial: workspace});
              if (result.path) await applyProject('settings.save', {workspace: result.path});
            } catch (err) { notify(err instanceof Error ? err.message : String(err), 'error'); }
            finally { setProjectBusy(false); }
          })()}><FolderOpen size={16} />选择项目文件夹</button>
        <button type="button" className="button plain" onClick={() => { setProjectPicker(false); navigate('settings', '项目'); }}><Settings size={16} />管理常用项目</button>
      </div>
    </Dialog>}
    {newWork && <NewWorkDialog state={state} channel={channel} reload={reload} notify={notify} attachments={newWork} close={() => setNewWork(undefined)} open={openWork} />}
    {notifications && <Dialog title="通知" close={() => setNotifications(false)}>
      <div className="notification-list">{state.notifications.map(item => <article key={item.id}><p>{item.text}</p>
        <div className="settings-row settings-between"><time className="muted">{new Date(item.at).toLocaleString('zh-CN')}</time>
          <button type="button" className="button small" onClick={async () => {
            const result = await invoke(channel, notify, reload, 'notifications.dismiss', {id: item.id});
            if (result.ok && state.notifications.length === 1) setNotifications(false);
          }}>忽略</button></div></article>)}</div>
      <div className="actions"><button type="button" className="button" onClick={() => void channel.call('notifications.clear').then(() => reload()).then(() => setNotifications(false)).catch(err => notify(String(err), 'error'))}>清空通知</button></div>
    </Dialog>}
    {entityDialog && entity && <Dialog
      title={entityDialog === 'list' ? '切换个体' : entityDialog === 'create' ? '创建新个体' : '编辑个体'}
      close={() => { if (!entityBusy) setEntityDialog(entityDialog === 'list' ? undefined : 'list'); }}>
      <EntityDialogBody
        mode={entitySwap.current}
        motion={entitySwap.motion}
        entity={entity}
        entities={state.entities}
        entityName={entityName}
        hasPendingRuns={hasPendingRuns}
        entityBusy={entityBusy}
        entityError={entityError}
        onMode={setEntityDialog}
        onSelect={selectEntity}
        onManage={manageEntity}
      />
    </Dialog>}
  </div>;
}

function EntityDialogBody({mode, motion, entity, entities, entityName, hasPendingRuns, entityBusy, entityError, onMode, onSelect, onManage}: {
  mode: 'list' | 'create' | 'rename'; motion: string; entity: EntityProfile; entities?: EntityProfile[];
  entityName: string; hasPendingRuns: boolean; entityBusy: boolean; entityError: string;
  onMode: (next: 'list' | 'create' | 'rename' | undefined) => void;
  onSelect: (action: string, input: unknown) => void;
  onManage: (action: string, input: unknown) => Promise<void>;
}) {
  const dismiss = useDialogDismiss(() => onMode(undefined));
  return <div key={mode} className={'entity-dialog-stage ' + motion}>
    {mode === 'list' && <>
      {hasPendingRuns && <p className="muted">切换时会暂停 {entityName} 正在运行的任务。</p>}
      <div className="project-choice-list">
        {entities?.map(item => <button type="button" className="project-choice entity-choice" key={item.id} disabled={entityBusy}
          aria-current={item.id === entity.id ? 'true' : undefined}
          onClick={() => item.id === entity.id ? dismiss?.() : onSelect('entity.switch', {id: item.id})}>
          <span className="entity-color-dot" aria-hidden="true" style={{'--entity-color': item.color ?? 'var(--iris-500)'} as CSSProperties} />
          <strong className="truncate">{item.name}</strong>
          {item.id === entity.id && <Check size={16} aria-label="当前个体" />}
        </button>)}
      </div>
      {entityError && <p className="error-text" role="alert">{entityError}</p>}
      <div className="actions">
        <button type="button" className="button primary" disabled={entityBusy} onClick={() => onMode('create')}><Plus size={16} />创建新个体</button>
        <button type="button" className="button" disabled={entityBusy} onClick={() => onMode('rename')}>编辑名称与标识色</button>
        <button type="button" className="button danger" disabled={entityBusy} onClick={async () => {
          if (await confirmAction('将永久删除「' + entity.name + '」的全部对话、记忆、工作和提醒，不影响其他个体与共享模型配置。')) {
            onSelect('entity.remove', {id: entity.id, confirmed: true});
          }
        }}>删除当前个体</button>
      </div>
    </>}
    {mode === 'create' && <EntityForm action="开始相处" submit={input => onManage('entity.create', input)} />}
    {mode === 'rename' && <EntityForm initial={entity} action="保存" submit={input => onManage('entity.rename', {...input, id: entity.id})} />}
  </div>;
}
