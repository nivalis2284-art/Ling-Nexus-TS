import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  Asterisk, Bell, Check, ChevronDown, ChevronRight, CircleHelp, Files, FolderOpen, History,
  Laptop, Layers3, MessageSquare, Moon, PanelLeft, PanelRight, Plus, Puzzle, Settings, Sun, X,
} from 'lucide-react';
import type { Attachment, Channel, EntityProfile, RunView, Snapshot } from '../core/types.js';
import type { FrontendHost } from '../frontend-host/types.js';
import { ContextPanel, WorkPanel } from './context/index.js';
import { Conversation } from './conversation/index.js';
import { ModelSelector } from './conversation/QuickModel.js';
import { Markdown, type Artifact } from './conversation/MarkdownView.js';
import { PluginsPanel, SettingsPanel } from './settings/index.js';
import { EntityBadge, EntityForm, EntityTrigger, OnboardingView } from './entities.js';
import { useLiveState } from './live-state.js';
import { isActive, isIdle, statusLabels as statuses, submissionId, type Submission } from './conversation/shared.js';

type View = 'chat' | 'settings' | 'plugins';
type Drawer = 'context' | 'work' | 'artifact';
type Theme = 'system' | 'light' | 'dark';
type Notify = (message: string, kind?: 'error' | 'success', targetId?: string) => void;
const themeLabels = {system: '跟随系统', light: '浅色', dark: '深色'};
const nextTheme: Record<Theme, Theme> = {system: 'light', light: 'dark', dark: 'system'};
const shortPath = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path;
const modeQuery = '(max-width: 820px)';

function getTheme(): Theme {
  try {
    const stored = localStorage.getItem('nexus:theme');
    if (stored === 'light' || stored === 'dark') return stored;
  } catch { /* The current document can still set a theme. */ }
  return 'system';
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

function StatusDot({status}: {status: RunView['status']}) {
  return <span className="work-status-dot" data-status={status} title={statuses[status]} aria-label={statuses[status]} role="img" />;
}

function Dialog({title, close, children}: {title: string; close: () => void; children: ReactNode}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className="workbench-dialog" aria-label={title} onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <section className="workbench-dialog-inner">
      <div className="workbench-dialog-head"><h2>{title}</h2><button type="button" className="icon-button" aria-label="关闭" title="关闭" onClick={close}><X size={18} /></button></div>
      {children}
    </section>
  </dialog>;
}

function NewWorkDialog({state, channel, close, open, notify, reload, attachments}: {
  state: Snapshot; channel: Channel; close: () => void; open: (id: string) => void;
  notify: Notify; reload: () => Promise<void>; attachments: Attachment[];
}) {
  const [directory, setDirectory] = useState(state.settings.workspace);
  const [transferred, setTransferred] = useState(attachments);
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState('');

  const submission = useRef<Submission>(undefined);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setError('');
    setBusy(true);
    try {
      const input = {
        title: data.get('title'), text: data.get('text'), constraints: data.get('constraints'),
        modelId: data.get('modelId') || undefined, mode: data.get('mode'), workspace: directory.trim() || undefined,
        attachmentIds: transferred.map(file => file.id),
      };
      const {id} = await channel.call<{id: string}>('run.create', {...input, requestId: submissionId(submission, input)});
      submission.current = undefined;
      await reload();
      close();
      open(id);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function choose() {
    setChoosing(true);
    try {
      const result = await channel.call<{path: string | null}>('desktop.folder.pick', {initial: directory});
      if (result.path) setDirectory(result.path);
    } catch (error) {
      notify(String(error), 'error');
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setChoosing(false);
    }
  }

  return <Dialog title="新建工作" close={close}>
    <form className="new-work-form" onSubmit={event => void create(event)}>
      <div className="fields">
        <label className="field full"><span>名称</span><input name="title" required maxLength={240} autoFocus /></label>
        <label className="field"><span>模型</span><select name="modelId"><option value="">使用默认模型</option>{state.models.map(model => <option key={model.id} value={model.id}>{model.label || model.model}</option>)}</select></label>
        <label className="field"><span>工作模式</span><select name="mode" defaultValue="execute">
          <option value="execute">执行</option><option value="inspect">只读调查</option></select></label>
        <label className="field full"><span>任务</span><textarea name="text" rows={4} required placeholder="描述希望完成的工作" /></label>
        <label className="field full"><span>约束（可选）</span><textarea name="constraints" rows={2} /></label>
        <div className="field full"><label className="field"><span>工作区</span><input value={directory} onChange={event => setDirectory(event.target.value)} /></label>
          <button className="button small" type="button" onClick={() => void choose()} disabled={choosing || busy}><FolderOpen size={16} />{choosing ? '等待选择…' : '选择文件夹'}</button></div>
      </div>
      {transferred.length > 0 && <div className="actions" aria-label="转交的附件">{transferred.map(file => <button className="button small" type="button" key={file.id}
        aria-label={`移除 ${file.name}`} onClick={() => setTransferred(files => files.filter(item => item.id !== file.id))}><Files size={15} />{file.name}<X size={14} /></button>)}</div>}
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="actions"><button className="button primary" type="submit" disabled={busy}>{busy ? '正在创建…' : '开始工作'}</button><button className="button" type="button" onClick={close}>取消</button></div>
    </form>
  </Dialog>;
}

type Appearance = {name: string; emblem: ReactNode; controls: ReactNode};

export function Workbench({host, appearance}: {host: FrontendHost; appearance?: Appearance}) {
  const {channel} = host;
  const {snapshot, error, reload} = useLiveState(channel);
  const [theme, setTheme] = useState<Theme>(getTheme);
  const scope = snapshot && !snapshot.needsOnboarding ? `${snapshot.entity?.id ?? "default"}:${snapshot.epoch}` : undefined;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const [notice, setNotice] = useState<{message: string; kind: 'error' | 'success'; targetId?: string}>();
  // Only a switch or restore result may follow its target into a new runtime.
  const notify = useCallback<Notify>((message, kind = 'success', targetId) => {
    if (currentScope.current === scope || (targetId && currentScope.current?.startsWith(targetId + ':'))) {
      setNotice({message, kind, targetId});
    }
  }, [scope]);
  useLayoutEffect(() => {
    setNotice(previous => previous?.targetId && previous.targetId === snapshot?.entity?.id
      ? {...previous, targetId: undefined} : undefined);
  }, [scope]);
  const entityName = snapshot?.entity?.name;

  useEffect(() => {
    document.title = entityName ? entityName + ' — Nexus' : 'Nexus';
  }, [entityName]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('nexus:theme', theme); } catch { /* Theme is usable without storage. */ }
  }, [theme]);
  useEffect(() => {
    if (!notice || notice.kind === 'error') return;
    const timer = setTimeout(() => setNotice(undefined), 3_800);
    return () => clearTimeout(timer);
  }, [notice]);
  if (!snapshot) {
    return <div className="connection-view"><Asterisk size={28} /><h1>Nexus</h1>
      <p role={error ? 'alert' : 'status'} className={error ? 'error-text' : 'muted'}>{error || '正在连接本地服务…'}</p>
      {error && <button type="button" className="button" onClick={() => void reload()}>重新连接</button>}</div>;
  }
  if (snapshot.needsOnboarding) {
    return <OnboardingView create={async input => { await channel.call('entity.create', input); await reload(); }} />;
  }
  return <>
    <EntityWorkbench key={scope} {...{host, appearance, snapshot, error, reload, theme, setTheme, notify}}
      dismissNotice={() => setNotice(undefined)} />
    {notice && <div className="workspace-toast" role={notice.kind === 'error' ? 'alert' : 'status'} data-kind={notice.kind}>
      {notice.kind === 'error' ? <CircleHelp size={18} /> : <Check size={18} />}<span>{notice.message}</span><button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setNotice(undefined)}><X size={15} /></button>
    </div>}
  </>;
}

function EntityWorkbench({host, appearance, snapshot, error, reload, theme, setTheme, notify, dismissNotice}: {
  host: FrontendHost; appearance?: Appearance; snapshot: Snapshot; error: string; reload: () => Promise<void>;
  theme: Theme; setTheme: (theme: Theme) => void; notify: Notify; dismissNotice: () => void;
}) {
  const {channel} = host;
  const [view, setView] = useState<View>('chat');
  const [visited, setVisited] = useState({settings: false, plugins: false});
  const [selectedWorkId, setWorkId] = useState<string>();
  const [removingWorkId, setRemovingWorkId] = useState<string>();
  const selectedWork = useRef(selectedWorkId);
  selectedWork.current = selectedWorkId;
  const workId = selectedWorkId === removingWorkId ? undefined : selectedWorkId;
  const [fallbackWork, setFallbackWork] = useState<RunView>();
  const [workLookup, setWorkLookup] = useState(false);
  const [drawer, setDrawer] = useState<Drawer>();
  const [tab, setTab] = useState<Drawer>('context');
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
  const compact = useCompact();
  useLayoutEffect(() => { if (compact) setDrawer(undefined); }, [compact]);
  const sidebarOpen = compact ? mobileRail : rail;
  const toggleRail = () => compact ? setMobileRail(value => !value) : setRail(value => !value);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  const sidebarClose = useRef<HTMLButtonElement>(null);
  const drawerSlot = useRef<HTMLElement>(null);
  const drawerToggle = useRef<HTMLButtonElement>(null);
  const drawerClose = useRef<HTMLButtonElement>(null);
  const shownDrawer = view === 'chat' && !mobileRail ? drawer : undefined;
  const hasDrawer = Boolean(shownDrawer);
  const drawerImmediatelyHidden = view !== 'chat' || mobileRail;
  const desktop = host.platform === 'desktop';
  useEffect(() => {
    if (!compact) setMobileRail(false);
    else if (mobileRail) sidebarClose.current?.focus();
  }, [compact, mobileRail]);
  useEffect(() => {
    if (hasDrawer) drawerClose.current?.focus();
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
    }).catch(error => {
      if (current) notify(error instanceof Error ? error.message : String(error), 'error');
    }).finally(() => {
      if (current) setWorkLookup(false);
    });
    return () => { current = false; };
  }, [channel, liveWork, notify, snapshot?.epoch, workId]);

  const navigate = (next: View) => {
    setMobileRail(false);
    setView(next);
    setDrawer(undefined);
    if (view !== next) dismissNotice();
    if (next !== 'chat' && !visited[next]) setVisited(previous => ({...previous, [next]: true}));
    if (next === 'chat') setWorkId(undefined);
  };
  const openWork = (id: string) => {
    setMobileRail(false);
    setView('chat');
    setWorkId(id);
    if (compact) setDrawer(undefined);
    setTab(compact ? 'context' : 'work');
    if (!compact) setDrawer('work');
  };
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
    setTab(next);
    setDrawer(next);
  };
  const restoreFocus = (from: HTMLElement | null, to: HTMLButtonElement | null) => {
    if (from && to) requestAnimationFrame(() => {
      if (document.activeElement === from || document.activeElement === document.body) to.focus();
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
  useEffect(() => {
    function onEscape(event: KeyboardEvent) {
      if (event.defaultPrevented || event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      if (hasDrawer) {
        const focused = drawerSlot.current?.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
        setDrawer(undefined);
        restoreFocus(focused, drawerToggle.current);
      } else if (mobileRail) {
        setMobileRail(false);
        sidebarToggle.current?.focus();
      }
    }
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [hasDrawer, mobileRail]);

  async function applyProject(action: string, input: unknown) {
    setProjectBusy(true);
    try {
      await channel.call(action, input);
      await reload();
      setProjectPicker(false);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      setProjectBusy(false);
    }
  }

  const themeButton = <button type="button" className="icon-button theme-button" aria-label={`切换主题（当前${themeLabels[theme]}）`}
    title={`主题 · ${themeLabels[theme]}`} onClick={() => setTheme(nextTheme[theme])}>
    {theme === 'system' ? <Laptop size={17} /> : theme === 'light' ? <Sun size={17} /> : <Moon size={17} />}
  </button>;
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
  const selectEntity = (action: string, input: unknown) => void manageEntity(action, input).catch(error =>
    setEntityError(error instanceof Error ? error.message : String(error)));
  const title = view === 'settings' ? '设置' : view === 'plugins' ? '插件' : workId ? work?.title || '后台工作' : entityName;
  const panelProps = {channel, state, notify, reload, workId};
  const settingsProps = {host, state, notify, reload};
  const availableTabs = [
    {id: 'context' as const, label: '上下文', Icon: Layers3},
    ...(desktop ? [{id: 'work' as const, label: '工作', Icon: History}] : []),
    ...(artifact ? [{id: 'artifact' as const, label: '产物', Icon: Files}] : []),
  ];
  const mobileDrawing = compact && hasDrawer;
  const mobileNavigating = compact && mobileRail;

  return <div className="workbench" data-compact={compact || undefined} data-sidebar={sidebarOpen ? 'open' : 'closed'} data-drawer={hasDrawer ? 'open' : 'closed'}
    data-drawer-suppressed={drawerImmediatelyHidden || undefined}>
    <aside className="sidebar-slot" aria-label="工作台导航" inert={!sidebarOpen || mobileDrawing}>
      <div className="sidebar">
        <div className="sidebar-brand"><button type="button" className="brand-button" onClick={() => navigate('chat')}><span className="brand-icon">{appearance?.emblem ?? <Asterisk size={19} strokeWidth={2.5} />}</span>{appearance?.name ?? 'Nexus'}</button>
          <button type="button" className="icon-button sidebar-close" ref={sidebarClose} onClick={compact ? closeMobileRail : toggleRail} aria-label="收起侧栏" title="收起侧栏"><PanelLeft size={17} /></button></div>
        {entity && <EntityTrigger entity={entity} onClick={() => { setMobileRail(false); setEntityError(''); setEntityDialog('list'); }} />}
        {desktop && <button type="button" className="project-trigger" onClick={() => setProjectPicker(true)} aria-haspopup="dialog" title={workspace}><FolderOpen size={16} /><span><strong>{project?.name || shortPath(workspace) || '工作区'}</strong><small>当前项目</small></span><ChevronDown size={15} /></button>}
        <nav className="sidebar-main">
          <button className="nav-row" type="button" aria-current={view === 'chat' && !workId ? 'page' : undefined} onClick={() => navigate('chat')}><MessageSquare size={17} /><span className="truncate">{entityName}</span></button>
        </nav>
        {desktop && <section className="sidebar-work" aria-label="后台工作">
          <div className="sidebar-section-head"><span>后台工作</span><button type="button" className="icon-button" title="新建工作" aria-label="新建工作" onClick={() => setNewWork([])}><Plus size={17} /></button></div>
          <div className="sidebar-work-list">
            {sorted.slice(0, 12).map(run => <button className="nav-row work-row" type="button" key={run.id} aria-current={view === 'chat' && workId === run.id ? 'page' : undefined} onClick={() => openWork(run.id)} title={`${run.title} · ${statuses[run.status]}`}><StatusDot status={run.status} /><span>{run.title}</span></button>)}
            {!works.length && <p className="sidebar-empty">还没有后台工作</p>}
            <button className="nav-row quiet-row" type="button" onClick={() => { setView('chat'); setWorkId(undefined); openDrawer('work'); }}><History size={15} />查看全部工作<ChevronRight size={14} /></button>
          </div>
        </section>}
        <nav className="sidebar-footer">
          {appearance?.controls}
          <button className="nav-row" type="button" aria-current={view === 'plugins' ? 'page' : undefined} onClick={() => navigate('plugins')}><Puzzle size={17} />插件</button>
          <div className="sidebar-footer-row"><button className="nav-row grow" type="button" aria-current={view === 'settings' ? 'page' : undefined} onClick={() => navigate('settings')}><Settings size={17} />设置</button>{themeButton}</div>
        </nav>
      </div>
    </aside>
    {mobileNavigating && <button type="button" className="drawer-backdrop" aria-label="关闭导航" onClick={closeMobileRail} tabIndex={-1} />}
    <div className="workspace-stage" inert={mobileDrawing || mobileNavigating}>
      <header className="stage-toolbar" data-work={view === 'chat' && Boolean(workId) || undefined}
        data-entity={view === 'chat' && Boolean(entity) || undefined}>
        <div className="toolbar-start min-w-0">
          {(!sidebarOpen || compact) && <button className="icon-button" type="button" ref={sidebarToggle} aria-label="打开侧栏" title="打开侧栏" aria-expanded={sidebarOpen} onClick={() => { setDrawer(undefined); toggleRail(); }}><PanelLeft size={19} /></button>}
          <div className={view === 'chat' ? 'toolbar-heading chat-heading' : 'toolbar-heading'}>
            <span className="stage-title truncate" title={title}>{title}</span>
            {view === 'chat' && current && <span className="toolbar-status"><StatusDot status={current.status} />{statuses[current.status]}</span>}
          </div>
        </div>
        {view === 'chat' && compact && <div className="toolbar-model"><ModelSelector {...panelProps} run={current} onSettings={() => navigate('settings')} /></div>}
        <div className="toolbar-end">
          {state.notifications.length > 0 && <button className="icon-button notification-trigger" type="button" aria-label="通知" title="通知" onClick={() => setNotifications(true)}><Bell size={17} /><i /></button>}
          {view === 'chat' && <button className="icon-button" type="button" ref={drawerToggle} aria-expanded={hasDrawer} aria-controls="workspace-drawer"
            title={hasDrawer ? '关闭右侧抽屉' : '打开上下文'} aria-label={hasDrawer ? '关闭右侧抽屉' : '打开上下文'}
            onClick={() => hasDrawer ? closeDrawer() : openDrawer(tab)}><PanelRight size={19} /></button>}
        </div>
      </header>
      {error && <div className="connection-warning" role="alert">{error}<button type="button" className="button small" onClick={() => void reload()}>重连</button></div>}
      <div className="stage-content" hidden={view !== 'chat' || Boolean(workId && !work)}>
        <Conversation {...panelProps} onArtifact={openArtifact} onOpenWork={openWork} onSettings={() => navigate('settings')} onNewWork={setNewWork} />
      </div>
      {view === 'chat' && workId && !work && <div className="connection-view"><p className="muted">{workLookup ? '正在读取工作…' : '找不到这项工作。'}</p><button type="button" className="button" onClick={() => navigate('chat')}>{entity ? "回到 " + entityName : "回到主交流"}</button></div>}
      {visited.settings && <div className="stage-scroll" hidden={view !== 'settings'}><SettingsPanel {...settingsProps} open={view === 'settings'} /></div>}
      {visited.plugins && <div className="stage-scroll" hidden={view !== 'plugins'}><PluginsPanel key={state.epoch} {...settingsProps} /></div>}
    </div>
    {mobileDrawing && <button type="button" className="drawer-backdrop" aria-label="关闭右侧抽屉" onClick={closeDrawer} tabIndex={-1} />}
    <aside className="drawer-slot" ref={drawerSlot} aria-label="上下文与工作" inert={!hasDrawer} hidden={drawerImmediatelyHidden}>
      <div className="workspace-drawer" id="workspace-drawer" role={compact ? 'dialog' : undefined} aria-label="上下文与工作" aria-modal={compact ? true : undefined}>
        <div className="drawer-head">
          <div className="drawer-tabs" aria-label="抽屉内容">{availableTabs.map(({id, label, Icon}) => <button className="drawer-tab" type="button" key={id} aria-pressed={shownDrawer === id}
            onClick={() => openDrawer(id)}><Icon size={16} />{label}</button>)}</div>
          <button type="button" className="icon-button" ref={drawerClose} aria-label="关闭面板" title="关闭面板" onClick={closeDrawer}><X size={18} /></button>
        </div>
        <div className="drawer-content">
          {shownDrawer === 'context' && <ContextPanel {...panelProps} />}
          {shownDrawer === 'work' && <WorkPanel {...panelProps} onOpenWork={openWork} onNewWork={() => setNewWork([])}
            onRemovingWork={removingWork} onRemovedWork={removedWork}
            onSettings={() => navigate('settings')} />}
          {shownDrawer === 'artifact' && artifact && <section className="artifact-panel"><h2>{artifact.title}</h2>{artifact.kind === 'code'
            ? <div className="artifact-source">{artifact.language && <span className="pill">{artifact.language}</span>}<pre><code>{artifact.content}</code></pre></div>
            : <Markdown text={artifact.content} />}</section>}
        </div>
      </div>
    </aside>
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
            } catch (error) { notify(error instanceof Error ? error.message : String(error), 'error'); }
            finally { setProjectBusy(false); }
          })()}><FolderOpen size={16} />选择项目文件夹</button>
        <button type="button" className="button plain" onClick={() => { setProjectPicker(false); navigate('settings'); }}><Settings size={16} />管理常用项目</button>
      </div>
    </Dialog>}
    {newWork && <NewWorkDialog state={state} channel={channel} reload={reload} notify={notify} attachments={newWork} close={() => setNewWork(undefined)} open={openWork} />}
    {notifications && <Dialog title="通知" close={() => setNotifications(false)}>
      <div className="notification-list">{state.notifications.map(item => <article key={item.id}><p>{item.text}</p><time className="muted" dateTime={new Date(item.at).toISOString()}>{new Date(item.at).toLocaleString('zh-CN')}</time></article>)}</div>
      <div className="actions"><button type="button" className="button" onClick={() => void channel.call('notifications.clear').then(() => reload()).then(() => setNotifications(false)).catch(error => notify(String(error), 'error'))}>清空通知</button></div>
    </Dialog>}
    {entityDialog === 'list' && entity && <Dialog title="切换个体" close={() => { if (!entityBusy) setEntityDialog(undefined); }}>
      {hasPendingRuns && <p className="muted">切换时会暂停 {entityName} 正在运行的任务。</p>}
      <div className="project-choice-list">
        {state.entities?.map(item => <button type="button" className="project-choice entity-choice" key={item.id} disabled={entityBusy}
          aria-current={item.id === entity.id ? 'true' : undefined}
          onClick={() => item.id === entity.id ? setEntityDialog(undefined) : selectEntity('entity.switch', {id: item.id})}>
          <EntityBadge {...item} /><strong className="truncate">{item.name}</strong>
          {item.id === entity.id && <Check size={16} aria-label="当前个体" />}
        </button>)}
      </div>
      {entityError && <p className="error-text" role="alert">{entityError}</p>}
      <div className="actions">
        <button type="button" className="button primary" disabled={entityBusy} onClick={() => setEntityDialog('create')}><Plus size={16} />创建新个体</button>
        <button type="button" className="button" disabled={entityBusy} onClick={() => setEntityDialog('rename')}>编辑名称与标识色</button>
        <button type="button" className="button danger" disabled={entityBusy} onClick={() => {
          if (window.confirm('将永久删除「' + entity.name + '」的全部对话、记忆、工作和提醒，不影响其他个体与共享模型配置。')) {
            selectEntity('entity.remove', {id: entity.id, confirmed: true});
          }
        }}>删除当前个体</button>
      </div>
    </Dialog>}
    {(entityDialog === 'create' || entityDialog === 'rename') && <Dialog key={entityDialog}
      title={entityDialog === 'create' ? '创建新个体' : '编辑个体'} close={() => { if (!entityBusy) setEntityDialog('list'); }}>
      {entityDialog === 'create'
        ? <EntityForm action="开始相处" submit={input => manageEntity('entity.create', input)} />
        : <EntityForm initial={entity} action="保存" submit={input => manageEntity('entity.rename', {...input, id: entity?.id})} />}
    </Dialog>}
  </div>;
}
