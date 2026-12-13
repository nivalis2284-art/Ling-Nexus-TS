import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  Attachment, ContextView, EntityProfile, PluginView, RunView, Snapshot,
} from '../../../src/core/types.js';
import type { FrontendHost } from '../../../src/frontend-host/types.js';
import { useLiveState } from '../../../src/frontend/live-state.js';
import { isActive, isIdle } from '../../../src/frontend/conversation/shared.js';

export type OverlayKind =
  | null
  | 'settings'
  | 'plugins'
  | 'context'
  | 'work'
  | 'artifact'
  | 'entities'
  | 'entity-create'
  | 'entity-rename'
  | 'projects'
  | 'new-work'
  | 'notifications';

export type NotifyFn = (message: string, kind?: 'error' | 'success', targetId?: string) => void;

export interface PluginRecordRow {
  id: string;
  kind: string;
  at: number;
  excerpt: string;
  label?: string;
  title?: string;
  pinned?: boolean;
}

export interface LiveMemoryState {
  installed: boolean;
  enabled: boolean;
  plugin?: PluginView;
  records: PluginRecordRow[];
  loading: boolean;
  refresh: () => Promise<void>;
  quickAdd: (note: string, category?: string, pinned?: boolean) => Promise<boolean>;
}

export interface LiveFollowupState {
  installed: boolean;
  enabled: boolean;
  plugin?: PluginView;
  records: PluginRecordRow[];
  nextDue?: { timeLabel: string; topic: string; detail: string; status: string };
  loading: boolean;
  refresh: () => Promise<void>;
  cycleWakePolicy: () => Promise<void>;
}

export function formatDaysSince(createdAt?: number): number {
  if (!createdAt || !Number.isFinite(createdAt)) return 1;
  return Math.max(1, Math.floor((Date.now() - createdAt) / 86_400_000) + 1);
}

export function shortPath(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

export function useCompactViewport(query = '(max-width: 860px)'): boolean {
  const [compact, setCompact] = useState(() =>
    typeof matchMedia === 'function' ? matchMedia(query).matches : false,
  );
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const mq = matchMedia(query);
    const update = () => setCompact(mq.matches);
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, [query]);
  return compact;
}

export function useThemePreference(storageKey: string, fallback: 'light' | 'dark' = 'light') {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved === 'light' || saved === 'dark') return saved;
    } catch { /* Storage optional. */ }
    return fallback;
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem(storageKey, theme); } catch { /* Storage optional. */ }
  }, [storageKey, theme]);
  const toggleTheme = useCallback(() => {
    setTheme(prev => (prev === 'dark' ? 'light' : 'dark'));
  }, []);
  return { theme, setTheme, toggleTheme };
}

export function useContextTelemetry(host: FrontendHost, state: Snapshot | undefined, run: RunView | undefined) {
  const [context, setContext] = useState<ContextView | null>(null);
  const [loading, setLoading] = useState(false);
  const reqId = useRef(0);
  const effectiveModelId = run?.modelId || state?.settings.mainModelId;
  const active = Boolean(run && isActive(run));

  const refresh = useCallback(async () => {
    if (!state || !run) return;
    const current = ++reqId.current;
    setLoading(true);
    try {
      const action = run.archived || active ? 'context' : 'context.preview';
      const view = await host.channel.call<ContextView | null>(action, { runId: run.id });
      if (current === reqId.current) setContext(view);
    } catch {
      /* Context telemetry is advisory; full error shown inside ContextPanel. */
    } finally {
      if (current === reqId.current) setLoading(false);
    }
  }, [host.channel, state?.epoch, state?.entity?.id, run?.id, run?.archived, run?.historyVersion, run?.historyCount, run?.compressedThrough, active, effectiveModelId, run?.workspace]);

  useEffect(() => {
    void refresh();
    return () => { reqId.current++; };
  }, [refresh]);

  const metrics = useMemo(() => {
    const input = context?.estimatedInputTokens ?? 0;
    const win = context?.contextWindow ?? 0;
    const seg = context?.estimatedSegments;
    const pct = win > 0 ? Math.min(100, Math.round((input / win) * 1000) / 10) : 0;
    const basis = win > 0 ? win : Math.max(1, seg?.total ?? 1);
    const sysPct = seg ? Math.min(100, Math.round((seg.system / basis) * 100)) : 0;
    const toolPct = seg ? Math.min(100, Math.round((seg.tools / basis) * 100)) : 0;
    const histPct = seg ? Math.min(100, Math.round((seg.history / basis) * 100)) : 0;
    return { input, win, pct, sysPct, toolPct, histPct };
  }, [context]);

  return { context, metrics, loading, refresh };
}

export function useLiveMemory(host: FrontendHost, state: Snapshot | undefined, notify: NotifyFn): LiveMemoryState {
  const plugin = state?.plugins.find(p => p.manifest.id === 'memory')
    ?? state?.plugins.find(p => p.manifest.pages?.some(pg => pg.records?.label === '记忆'));
  const enabled = Boolean(plugin && plugin.enabled && plugin.available);
  const page = plugin?.manifest.pages?.find(pg => pg.records);
  const [records, setRecords] = useState<PluginRecordRow[]>([]);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!plugin || !enabled || !page) { setRecords([]); return; }
    setLoading(true);
    try {
      const res = await host.channel.call<{ records: PluginRecordRow[] }>('plugin.records', {
        id: plugin.manifest.id, pageId: page.id, action: 'list', args: { query: '', offset: 0 },
      });
      setRecords(res?.records ?? []);
    } catch {
      /* Ignore transient plugin load failure in summary card. */
    } finally {
      setLoading(false);
    }
  }, [host.channel, plugin?.manifest.id, enabled, page?.id, state?.epoch, state?.entity?.id]);

  useEffect(() => { void refresh(); }, [refresh]);

  const quickAdd = useCallback(async (note: string, category = '所有者偏好', pinned = true) => {
    if (!plugin || !enabled || !page?.records?.createTool || !note.trim()) return false;
    try {
      await host.channel.call('plugin.records', {
        id: plugin.manifest.id, pageId: page.id, action: 'create',
        args: { note: note.trim(), category, pinned },
      });
      await refresh();
      notify('已写入长期记忆库。', 'success');
      return true;
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error');
      return false;
    }
  }, [host.channel, plugin, enabled, page, refresh, notify]);

  return { installed: Boolean(plugin), enabled, plugin, records, loading, refresh, quickAdd };
}

function parseFollowupNext(records: PluginRecordRow[]): LiveFollowupState['nextDue'] {
  if (!records.length) return undefined;
  const upcoming = records.find(r => (r.label ?? '').includes('待跟进') || (r.excerpt ?? '').includes('待跟进')) ?? records[0];
  const dt = new Date(upcoming.at);
  const valid = Number.isFinite(dt.valueOf()) && upcoming.at > 0;
  const timeLabel = valid
    ? `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`
    : '--:--';
  return {
    timeLabel,
    topic: upcoming.title || upcoming.excerpt.split('\n')[0] || '定时跟进安排',
    detail: upcoming.excerpt || '',
    status: upcoming.label || upcoming.kind || '待跟进',
  };
}

export function useLiveFollowup(
  host: FrontendHost, state: Snapshot | undefined, notify: NotifyFn, reload: () => Promise<void>,
): LiveFollowupState {
  const plugin = state?.plugins.find(p => p.manifest.id === 'followup')
    ?? state?.plugins.find(p => p.manifest.pages?.some(pg => pg.records?.label === '跟进'));
  const enabled = Boolean(plugin && plugin.enabled && plugin.available);
  const page = plugin?.manifest.pages?.find(pg => pg.records);
  const [records, setRecords] = useState<PluginRecordRow[]>([]);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!plugin || !enabled || !page) { setRecords([]); return; }
    setLoading(true);
    try {
      const res = await host.channel.call<{ records: PluginRecordRow[] }>('plugin.records', {
        id: plugin.manifest.id, pageId: page.id, action: 'list', args: { query: '', offset: 0 },
      });
      setRecords(res?.records ?? []);
    } catch {
      /* Advisory summary only. */
    } finally {
      setLoading(false);
    }
  }, [host.channel, plugin?.manifest.id, enabled, page?.id, state?.epoch, state?.entity?.id]);

  useEffect(() => { void refresh(); }, [refresh]);

  const cycleWakePolicy = useCallback(async () => {
    if (!plugin) return;
    const order = ['off', 'notify', 'run'] as const;
    const next = order[(order.indexOf(plugin.wakePolicy) + 1) % order.length];
    try {
      await host.channel.call('plugin.configure', {
        id: plugin.manifest.id, config: plugin.config, wakePolicy: next,
      });
      await reload();
      const labels = { off: '关闭主动唤醒', notify: '仅通知', run: '允许执行' };
      notify(`定时跟进唤醒策略已切为：${labels[next]}`, 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'error');
    }
  }, [host.channel, plugin, reload, notify]);

  const nextDue = useMemo(() => parseFollowupNext(records), [records]);
  return { installed: Boolean(plugin), enabled, plugin, records, nextDue, loading, refresh, cycleWakePolicy };
}

export function useNexusShell(host: FrontendHost) {
  const { channel } = host;
  const { snapshot, error, reload } = useLiveState(channel);
  const scope = snapshot && !snapshot.needsOnboarding
    ? `${snapshot.entity?.id ?? 'default'}:${snapshot.epoch}` : undefined;
  const currentScope = useRef(scope);
  currentScope.current = scope;

  const [notice, setNotice] = useState<{ message: string; kind: 'error' | 'success'; targetId?: string }>();
  const notify = useCallback<NotifyFn>((message, kind = 'success', targetId) => {
    if (currentScope.current === scope || (targetId && currentScope.current?.startsWith(targetId + ':'))) {
      setNotice({ message, kind, targetId });
    }
  }, [scope]);

  useLayoutEffect(() => {
    setNotice(prev => (prev?.targetId && prev.targetId === snapshot?.entity?.id ? { ...prev, targetId: undefined } : undefined));
  }, [scope]);

  useEffect(() => {
    if (!notice || notice.kind === 'error') return;
    const timer = setTimeout(() => setNotice(undefined), 3800);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    const name = snapshot?.entity?.name;
    document.title = name ? `${name} — ${host.pack.name}` : `${host.pack.name} — Nexus`;
  }, [snapshot?.entity?.name, host.pack.name]);

  const [selectedWorkId, setWorkId] = useState<string>();
  const [removingWorkId, setRemovingWorkId] = useState<string>();
  const [fallbackWork, setFallbackWork] = useState<RunView>();
  const [overlay, setOverlay] = useState<OverlayKind>(null);
  const [newWorkAttachments, setNewWorkAttachments] = useState<Attachment[]>([]);
  const [artifact, setArtifact] = useState<{ kind: 'markdown' | 'code'; title: string; content: string; language?: string }>();

  const workId = selectedWorkId === removingWorkId ? undefined : selectedWorkId;
  const liveWork = snapshot?.runs.find(r => r.id === workId);

  useEffect(() => {
    if (liveWork || !workId || host.platform !== 'desktop') {
      setFallbackWork(undefined);
      return;
    }
    let alive = true;
    void channel.call<RunView[]>('work.list', { archived: true }).then(runs => {
      if (alive) setFallbackWork(runs.find(r => r.id === workId));
    }).catch(() => {});
    return () => { alive = false; };
  }, [channel, liveWork, workId, snapshot?.epoch, host.platform]);

  const state = useMemo(() => {
    if (!snapshot) return undefined;
    if (fallbackWork && fallbackWork.id === workId && !liveWork) {
      return { ...snapshot, runs: [...snapshot.runs, fallbackWork] };
    }
    return snapshot;
  }, [snapshot, fallbackWork, workId, liveWork]);

  const mainRun = state?.runs.find(r => r.scope === 'main');
  const activeRun = workId ? state?.runs.find(r => r.id === workId) : mainRun;
  const works = useMemo(() => {
    if (!state) return [];
    return state.runs
      .filter(r => r.scope !== 'main' && !r.archived && (r.scope === 'work' || r.parentId === 'main'))
      .sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || (b.created ?? 0) - (a.created ?? 0));
  }, [state]);

  const childRunsOf = useCallback((parentId?: string) => {
    if (!state || !parentId) return [];
    return state.runs.filter(r => r.parentId === parentId && !r.archived);
  }, [state]);

  const pendingRuns = useMemo(() => state?.runs.filter(r => Boolean(r.pending)) ?? [], [state]);
  const hasPendingRuns = useMemo(() => Boolean(state?.runs.some(r => isActive(r) || Boolean(r.pending))), [state]);

  const contextTelemetry = useContextTelemetry(host, state, activeRun ?? mainRun);
  const liveMemory = useLiveMemory(host, state, notify);
  const liveFollowup = useLiveFollowup(host, state, notify, reload);

  const openArtifact = useCallback((value: { kind: 'markdown' | 'code'; title: string; content: string; language?: string }) => {
    setArtifact(value);
    setOverlay('artifact');
  }, []);

  const openNewWork = useCallback((attachments: Attachment[] = []) => {
    setNewWorkAttachments(attachments);
    setOverlay('new-work');
  }, []);

  const switchEntity = useCallback(async (id: string) => {
    if (!state?.entity || state.entity.id === id) return;
    try {
      const target = await channel.call<EntityProfile>('entity.switch', { id });
      await reload();
      setWorkId(undefined);
      setOverlay(null);
      if (hasPendingRuns) {
        notify(`已暂停 ${state.entity.name}，切换至 ${target.name}`, 'success', target.id);
      } else {
        notify(`已切换至个体「${target.name}」`, 'success', target.id);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error');
    }
  }, [channel, reload, state?.entity, hasPendingRuns, notify]);

  const controlRun = useCallback(async (runId: string, action: 'pause' | 'resume' | 'stop') => {
    try {
      await channel.call('run.control', { runId, action });
      await reload();
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error');
    }
  }, [channel, reload, notify]);

  const quickDecide = useCallback(async (run: RunView, allow: boolean, remember = false) => {
    if (!run.pending || run.pending.kind !== 'approval') return false;
    try {
      await channel.call('approval', { runId: run.id, id: run.pending.id, allow, ...(remember ? { remember: true } : {}) });
      await reload();
      notify(allow ? (remember ? '已批准并记住本会话权限。' : '已批准执行。') : '已拒绝该操作。', 'success');
      return true;
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error');
      return false;
    }
  }, [channel, reload, notify]);

  const removingWork = useCallback((id: string) => {
    if (selectedWorkId !== id) return undefined;
    setRemovingWorkId(id);
    return () => setRemovingWorkId(curr => (curr === id ? undefined : curr));
  }, [selectedWorkId]);

  const removedWork = useCallback((id: string) => {
    if (selectedWorkId === id) setWorkId(undefined);
  }, [selectedWorkId]);

  return {
    state,
    error,
    reload,
    notice,
    dismissNotice: () => setNotice(undefined),
    notify,
    mainRun,
    activeRun,
    workId,
    setWorkId,
    works,
    childRunsOf,
    pendingRuns,
    hasPendingRuns,
    overlay,
    setOverlay,
    artifact,
    openArtifact,
    newWorkAttachments,
    openNewWork,
    contextTelemetry,
    liveMemory,
    liveFollowup,
    switchEntity,
    controlRun,
    quickDecide,
    removingWork,
    removedWork,
    isMainIdle: Boolean(!mainRun || isIdle(mainRun)),
  };
}
