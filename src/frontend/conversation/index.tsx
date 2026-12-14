import {confirmAction} from '../confirm.js';
import { Collapse } from '../Collapse.js';
import { EntityBadge } from '../entities.js';
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, Check, ChevronDown, Copy, Forward, MoreHorizontal, PanelRightOpen, Pencil, RotateCcw, Trash2, X } from 'lucide-react';
import type { Attachment, Channel, HistoryPage, HistoryView, RunView, Snapshot } from '../../core/types.js';
import { ATTACHMENT_COUNT } from '../../core/input.js';
import { copyText } from './markdown.js';
import { AttachmentChip, AttachmentPreview, Handoff } from './Attachments.js';
import { Composer, type Draft } from './Composer.js';
import { Markdown, type Artifact } from './MarkdownView.js';
import { PendingCard, ToolTimeline } from './Timeline.js';
import { invoke, isIdle, statusLabels, toolLabel, usePresence, type Notify, type Upload } from './shared.js';
import './conversation.css';

export { QuickModel } from './QuickModel.js';
export { imagePreview } from './shared.js';

export interface ConversationProps {
  smooth?: boolean;
  banner?: React.ReactNode;
  channel: Channel;
  state: Snapshot;
  notify: Notify;
  reload: () => Promise<void>;
  workId?: string;
  onArtifact: (artifact: Artifact) => void;
  onOpenWork?: (id: string) => void;
  onSettings?: () => void;
  onNewWork?: (attachments: Attachment[]) => void;
}

type Cache = {epoch: string; runId: string; version: number; rows: Map<number, HistoryView>};
type LatestAttempt = {epoch: string; runId: string; version: number; total: number};

type ThinkingControls = {expanded?: boolean; onExpand?: (open: boolean) => void};

function approvedToolLabel(tool: NonNullable<RunView['approvedTool']>) {
  return tool.phase === 'approved' ? `已批准，等待执行 ${toolLabel(tool.name)}` : `已批准，正在执行 ${toolLabel(tool.name)}`;
}

function Thinking({text, live = false, expanded, onExpand}: {text: string; live?: boolean} & ThinkingControls) {
  const [local, setLocal] = useState<boolean>();
  const open = expanded ?? local ?? live;
  const body = usePresence(open, 320);
  return <div className="conversation-thinking">
    <button type="button" aria-expanded={open} onClick={() => (onExpand ?? setLocal)(!open)}><span className={live ? 'conversation-thinking-dot' : ''} />{live ? '正在思考' : '已思考'}<ChevronDown size={14} className="chev" /></button>
    {body.mounted && <div className={'accordion-body' + (body.shown ? ' open' : '')}><div className="accordion-inner"><div>{text}</div></div></div>}
  </div>;
}

function Message({message, run, index, results, channel, state, notify, reload, onArtifact, onPreview, selected, onTransfer, onOpenWork, historyBusy, mutateHistory, thinking}: {
  message: HistoryView; run: RunView; index: number; results: NonNullable<HistoryView['results']>;
  channel: Channel; state: Snapshot; notify: Notify; reload: () => Promise<void>; onArtifact: (artifact: Artifact) => void;
  onPreview: (file: Upload) => void; selected: Map<string, Attachment>; onTransfer: (attachment: Attachment) => void;
  onOpenWork?: (id: string) => void;
  thinking?: ThinkingControls;
  historyBusy: boolean; mutateHistory: (action: 'history.delete' | 'history.regenerate', id: string, index: number, run: RunView) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(message.text ?? '');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const pointerInside = useRef(false);
  const actionsId = useId();
  const source = message.source;
  const event = source?.workEvent || message.role === 'event' || (message.role === 'user' && source && source.kind !== 'owner');
  const label = source?.workEvent || message.role === 'event' ? '工作事件' : message.role === 'user' && source?.kind === 'work' ? '工作事件'
    : message.role === 'user' && source?.kind === 'wake' ? '主动唤醒' : message.role === 'user' && source?.kind === 'system' ? '系统'
      : message.role === 'user' ? '你' : message.role === 'assistant' ? state.entity?.name ?? 'Nexus' : '工具';
  const historyIdle = run.scope === 'main' && isIdle(run) && index >= 0;
  const editableHistory = historyIdle && index >= (run.compressedThrough ?? 0);
  const id = message.id ?? String(index);

  async function edit(event: FormEvent) {
    event.preventDefault();
    if (busy || (!text.trim() && !message.attachments?.length)) return;
    setBusy(true);
    const result = await invoke(channel, notify, reload, 'history.edit', {id, text, version: run.historyVersion});
    if (result.ok) setEditing(false);
    setBusy(false);
  }

  async function preview(attachment: Attachment) {
    try {
      const file = await channel.call<Upload>('attachment.get', {runId: run.id, id: attachment.id});
      onPreview({...file, name: attachment.name});
    } catch (error) {notify(error instanceof Error ? error.message : String(error), 'error');}
  }

  async function copy(button: HTMLButtonElement) {
    try {await copyText(message.text ?? '', button); setCopied(true); window.setTimeout(() => setCopied(false), 1500);}
    catch {notify('复制失败，请手动选择文本复制。', 'error');}
  }

  const workEvent = source?.workEvent;
  const ownCalls = message.calls ?? [];
  const usage = message.usage && ([['输入', message.usage.input], ['输出', message.usage.output], ['缓存读取', message.usage.cacheRead], ['缓存写入', message.usage.cacheWrite]] as const)
    .filter(([, count]) => count !== undefined).map(([name, count]) => `${name} ${count!.toLocaleString('zh-CN')}`).join(' · ');
  const copyable = Boolean(message.text && !event && (message.role === 'user' || message.role === 'assistant'));
  return <article className={`conversation-message ${event ? 'event' : message.role}`} onPointerEnter={event => {
    if (event.pointerType === 'mouse') {pointerInside.current = true; setRevealed(true);}
  }} onPointerLeave={event => {
    if (event.pointerType === 'mouse') {
      pointerInside.current = false;
      if (!event.currentTarget.contains(document.activeElement)) setRevealed(false);
    }
  }} onBlur={event => {
    if (!pointerInside.current && !event.currentTarget.contains(event.relatedTarget)) setRevealed(false);
  }}>
    <div className="conversation-message-label">{label}</div>
    {message.thinking && <Thinking text={message.thinking} {...thinking} />}
    {workEvent ? <div className="conversation-work-event"><strong>{workEvent.title}</strong><span className="conversation-meta">{statusLabels[workEvent.status]}</span>{workEvent.detail && <Markdown text={workEvent.detail} onArtifact={onArtifact} />}{onOpenWork && <div><button type="button" className="conversation-secondary" onClick={() => onOpenWork(workEvent.runId)}>查看工作详情</button></div>}</div>
      : message.text && !editing ? <div className="conversation-message-text"><Markdown text={message.text} onArtifact={onArtifact} /></div> : null}
    <Collapse open={editing}>
      <form className="conversation-edit collapse-pad" onSubmit={event => void edit(event)}><label className="field"><span>消息正文</span><textarea autoFocus rows={4} value={text} onChange={event => setText(event.target.value)} /></label>
        <p className="conversation-meta">重发会从这条消息继续，已发生的外部操作不会撤销，已保存的操作记录会保留。</p><div className="actions"><button className="button primary" disabled={busy}>编辑并重发</button><button className="button" type="button" onClick={() => setEditing(false)}>取消</button></div></form>
    </Collapse>
    {(ownCalls.length > 0 || results.length > 0) && <ToolTimeline calls={ownCalls} results={results} channel={channel} runId={run.id} />}
    {message.incomplete && <p className="conversation-meta">回复未完成。</p>}
    {usage && <p className="conversation-meta">{usage} token</p>}
    {Boolean(message.attachments?.length) && <div className="conversation-attachments">{message.attachments!.map(attachment => <AttachmentChip key={attachment.id} name={attachment.name} onOpen={() => void preview(attachment)}
      onTransfer={run.scope === 'main' && state.platform === 'desktop' ? () => onTransfer(attachment) : undefined} transferPressed={selected.has(attachment.id)} />)}</div>}
    {(copyable || editableHistory || (historyIdle && message.role === 'assistant')) && <div className="conversation-message-controls">
      <button type="button" className="icon-button conversation-message-reveal" aria-label={revealed ? '隐藏消息操作' : '显示消息操作'}
        aria-expanded={revealed} aria-controls={actionsId} onClick={() => setRevealed(value => !value)}><MoreHorizontal size={18} /></button>
      <div id={actionsId} className="conversation-message-actions" hidden={!revealed}>
      {copyable && <button type="button" className="icon-button" aria-label={copied ? '已复制' : '复制消息'} title={copied ? '已复制' : '复制消息'} onClick={event => void copy(event.currentTarget)}>{copied ? <Check size={15} /> : <Copy size={15} />}</button>}
      {copyable && message.role === 'assistant' && <button type="button" className="icon-button" aria-label="在产物面板打开回复" title="在产物面板打开回复"
        onClick={() => onArtifact({kind: 'markdown', title: '回复预览', content: message.text!})}><PanelRightOpen size={15} /></button>}
      {historyIdle && message.role === 'assistant' && <button type="button" className="icon-button" title="重新生成" aria-label="重新生成" disabled={historyBusy} onClick={() => mutateHistory('history.regenerate', id, index, run)}><RotateCcw size={15} /></button>}
      {editableHistory && message.role === 'user' && source?.kind === 'owner' && <button type="button" className="icon-button" title="编辑并重发" aria-label="编辑并重发" onClick={() => {setText(message.text ?? ''); setEditing(true);}}><Pencil size={15} /></button>}
      {editableHistory && <button type="button" className="icon-button" title="删除消息" aria-label="删除消息" disabled={historyBusy} onClick={() => mutateHistory('history.delete', id, index, run)}><Trash2 size={15} /></button>}
      </div>
    </div>}
  </article>;
}

function Stream({text, onArtifact}: {text: string; onArtifact: ConversationProps['onArtifact']}) {
  const [shown, setShown] = useState('');
  const latest = useRef(text);
  latest.current = text;
  useLayoutEffect(() => {
    if (shown === text) return;
    const frame = requestAnimationFrame(() => {
      const value = latest.current;
      const start = value.startsWith(shown) ? shown.length : 0;
      let end = start + Math.ceil((value.length - start) / 14);
      if (value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff) end++;
      setShown(value.slice(0, end));
    });
    return () => cancelAnimationFrame(frame);
  }, [shown,shown === text]);
  return <Markdown text={shown} onArtifact={onArtifact}/>;
}

export function Conversation({smooth, banner, channel, state, notify, reload, workId, onArtifact, onOpenWork, onSettings, onNewWork}: ConversationProps) {
  const run = state.runs.find(item => workId ? item.id === workId : item.scope === 'main');
  const [caches, setCaches] = useState(() => new Map<string, Cache>());
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [latestAttempt, setLatestAttempt] = useState<LatestAttempt>();
  const [preview, setPreview] = useState<Upload>();
  const [selected, setSelected] = useState<Map<string, Attachment>>(new Map());
  const [handoff, setHandoff] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [removingQueued, setRemovingQueued] = useState<string>();
  const [thinkingChoices, setThinkingChoices] = useState(() => new Map<string, boolean>());
  function thinkingAt(index: number): ThinkingControls {
    const key = JSON.stringify([state.epoch, run?.id, run?.historyVersion, index]);
    return {expanded: thinkingChoices.get(key), onExpand: open => setThinkingChoices(choices => {
      const next = new Map(choices);
      if (!next.has(key) && next.size === 200) next.delete(next.keys().next().value!);
      next.set(key, open);
      return next;
    })};
  }
  const historyBusyRef = useRef(false);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const drafts = useRef(new Map<string, Draft>());
  const starter = useRef<(text:string)=>void>(null);
  const model = state.models.find(item => item.id === (run?.modelId || state.settings.mainModelId));
  const prompts = state.platform === 'desktop' ? [
    ['梳理项目架构','帮我梳理当前项目的架构边界，并找出最值得优先重构的三个模块。'],
    ['检查最近改动','帮我检查最近改动的样式与动效，看是否存在闪烁或布局抖动。'],
    ['安排后台工作','请发起一项后台工作，对当前工作区跑一遍回归测试并整理失败原因。'],
    ['整理思路','请把我接下来提供的想法整理成一份可执行的计划。'],
  ] : [['整理思路','请把我接下来提供的想法整理成一份可执行的计划。'],['提炼要点','请总结下一段材料的要点，并列出有待确认的问题。']];
  const scroll = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const scrollPositions = useRef(new Map<string, {top: number; pinned: boolean}>());
  const previousRun = useRef('');
  const anchor = useRef<{height: number; top: number; ready: boolean; el?: HTMLElement; offsetTop?: number} | undefined>(undefined);
  const runRef = useRef(run);
  runRef.current = run;
  const epochRef = useRef(state.epoch);
  epochRef.current = state.epoch;
  const runId = run?.id ?? workId ?? 'main';
  const scrollKey = `${state.epoch}:${runId}`;
  const cache = caches.get(runId);

  const combined = run && cache?.epoch === state.epoch && cache.runId === run.id && cache.version === run.historyVersion
    ? new Map(cache.rows) : new Map<number, HistoryView>();
  run?.history.forEach((message, offset) => combined.set((run.historyStart ?? 0) + offset, message));
  const rows = [...combined].sort(([a], [b]) => a - b);
  const interruptedInHistory = run?.interruptedOutput && rows.some(([, message]) => message.role === 'assistant' && message.incomplete
    && (message.text ?? '') === (run.interruptedOutput?.text ?? '') && (message.thinking ?? '') === (run.interruptedOutput?.thinking ?? ''));
  type Results = NonNullable<HistoryView['results']>;
  let batch: {pending: Set<string>; results: Results} | undefined;
  const timeline = rows.map(([index, message], position) => {
    const gap = position > 0 && index !== rows[position - 1][0] + 1;
    const results: Results = [];
    if (gap || message.role !== 'tool') batch = undefined;
    if (message.role === 'assistant') {
      batch = {pending: new Set(message.calls?.map(call => call.id)), results};
    }
    for (const result of message.results ?? []) {
      if (batch?.pending.delete(result.id)) batch.results.push(result);
      else results.push(result);
    }
    return {index, message, results, gap};
  });

  async function loadHistory(before?: number) {
    if (!run || loading) return;
    setLoading(true);
    setLoadError(false);
    if (before === undefined) setLatestAttempt({epoch: state.epoch, runId: run.id, version: run.historyVersion, total: run.historyCount});
    if (before !== undefined && scroll.current) {
      const el = scroll.current.querySelector<HTMLElement>('.conversation-message') ?? undefined;
      anchor.current = {height: scroll.current.scrollHeight, top: scroll.current.scrollTop, ready: false, el, offsetTop: el?.offsetTop};
    }
    try {
      const page = await channel.call<HistoryPage>('history.list', {runId: run.id, ...(before === undefined ? {} : {before}), limit: 30});
      if (epochRef.current !== state.epoch || runRef.current?.id !== run.id || runRef.current.historyVersion !== page.version) {anchor.current = undefined; return;}
      if (before !== undefined && anchor.current) anchor.current.ready = true;
      if (before === undefined) setLatestAttempt({epoch: state.epoch, runId: run.id, version: page.version, total: page.total});
      setCaches(previous => {
        const cached = previous.get(run.id);
        const rows = cached?.epoch === state.epoch && cached.version === page.version ? new Map(cached.rows) : new Map<number, HistoryView>();
        page.messages.forEach((message, offset) => rows.set(page.start + offset, message));
        return new Map(previous).set(run.id, {epoch: state.epoch, runId: run.id, version: page.version, rows});
      });
    } catch (error) {
      if (epochRef.current !== state.epoch || runRef.current?.id !== run.id) return;
      anchor.current = undefined;
      setLoadError(true);
      notify(error instanceof Error ? error.message : String(error), 'error');
    }
    finally {setLoading(false);}
  }

  const needsLatest = Boolean(run && run.scope !== 'main' && !run.history.length && (rows.at(-1)?.[0] ?? -1) < run.historyCount - 1);
  const latestWasAttempted = Boolean(run && latestAttempt?.epoch === state.epoch && latestAttempt.runId === run.id
    && latestAttempt.version === run.historyVersion && latestAttempt.total === run.historyCount);
  useEffect(() => {if (needsLatest && !loading && !latestWasAttempted) void loadHistory();}, [needsLatest, loading, latestWasAttempted, run?.id, run?.historyVersion, run?.historyCount, state.epoch]);
  useEffect(() => {setLoadError(false); setSelected(new Map()); setPreview(undefined); setHandoff(false);}, [run?.id, state.epoch]);
  const followTop = useRef<number | undefined>(undefined);
  const following = smooth && !!(run?.stream || run?.thinkingStream);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node || !following) return;
    let frame = 0;
    function follow() {
      frame = 0;
      if (!node || !node.clientHeight || !pinned.current || anchor.current) return;
      const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
      const distance = maxTop - node.scrollTop;
      if (distance <= 1.5) {
        node.scrollTop = maxTop;
        followTop.current = node.scrollTop;
        return;
      }
      node.scrollTop = Math.min(maxTop, node.scrollTop + Math.max(1.5, distance * 0.24));
      followTop.current = node.scrollTop;
      frame = requestAnimationFrame(follow);
    }
    if (pinned.current) frame = requestAnimationFrame(follow);
    const observer = new ResizeObserver(() => { if (!frame && pinned.current) frame = requestAnimationFrame(follow); });
    observer.observe(node.firstElementChild!);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); followTop.current = undefined; };
  }, [following, scrollKey]);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node?.clientHeight) return;
    if (previousRun.current !== scrollKey) {
      previousRun.current = scrollKey;
      const previous = scrollPositions.current.get(scrollKey);
      pinned.current = previous?.pinned ?? true;
      if (previous && !pinned.current) node.scrollTop = previous.top;
      anchor.current = undefined;
    }
    if (anchor.current?.ready) {
      const {el, offsetTop, top, height} = anchor.current;
      const delta = el?.isConnected && offsetTop !== undefined ? el.offsetTop - offsetTop : node.scrollHeight - height;
      node.scrollTop = top + delta;
      anchor.current = undefined;
    }
    else if (!anchor.current && pinned.current && !following) node.scrollTop = node.scrollHeight;
    setShowScrollToBottom(!pinned.current && node.scrollHeight > node.clientHeight);
  });

  async function mutateHistory(action: 'history.delete' | 'history.regenerate', id: string | undefined, index: number, current: RunView) {
    if (historyBusyRef.current) return;
    const warning = action === 'history.regenerate' && index < current.historyCount - 1
      ? '重新生成会删除这条回复之后的消息和工具对话记录，已发生的外部操作不会撤销。继续吗？' : undefined;
    historyBusyRef.current = true;
    try {
      if (warning) {
        const approved = confirmAction(warning);
        if (!(typeof approved === 'boolean' ? approved : await approved)) return;
      }
      setHistoryBusy(true);
      const input = action === 'history.delete' ? {id, version: current.historyVersion} : {messageId: id, version: current.historyVersion};
      await invoke(channel, notify, reload, action, input);
    } finally {
      historyBusyRef.current = false;
      setHistoryBusy(false);
    }
  }

  function scrollToBottom(animated = false) {
    const node = scroll.current;
    pinned.current = true;
    anchor.current = undefined;
    if (node) {
      if (animated && smooth && typeof document !== 'undefined' && document.querySelector('.shell')
        && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        node.scrollTo({top: node.scrollHeight, behavior: 'smooth'});
      } else {
        node.scrollTop = node.scrollHeight;
      }
      scrollPositions.current.set(scrollKey, {top: node.scrollHeight, pinned: true});
    }
    setShowScrollToBottom(false);
  }

  function sent() {
    if (epochRef.current !== state.epoch) return;
    if (runRef.current?.id === runId) scrollToBottom();
    else scrollPositions.current.set(scrollKey, {top: 0, pinned: true});
  }

  function toggleTransfer(attachment: Attachment) {
    setSelected(previous => {
      const next = new Map(previous);
      if (next.has(attachment.id)) next.delete(attachment.id);
      else if (next.size < ATTACHMENT_COUNT) next.set(attachment.id, attachment);
      else notify(`每次最多转交 ${ATTACHMENT_COUNT} 个附件。`, 'error');
      return next;
    });
  }

  async function removeQueued(id: string) {
    if (!run || removingQueued) return;
    setRemovingQueued(id);
    await invoke(channel, notify, reload, 'run.queue.remove', {runId: run.id, id});
    setRemovingQueued(undefined);
  }

  const pendingRuns = workId ? (run?.pending && !run.approvedTool ? [run] : []) : state.runs.filter(item => item.pending && !item.approvedTool);
  const approvedRuns = workId ? (run?.approvedTool ? [run] : []) : state.runs.filter(item => item.approvedTool);
  const scrollPill = usePresence(showScrollToBottom, 280);
  const [dismissedUndoKey, setDismissedUndoKey] = useState<string>();
  const [undoPaused, setUndoPaused] = useState(false);
  const undoKey = run?.scope === 'main' && run.canUndo ? `${scrollKey}:${run.historyVersion}` : undefined;
  const showUndo = Boolean(undoKey && dismissedUndoKey !== undoKey);
  const undoIdle = Boolean(run && isIdle(run));
  useEffect(() => {
    if (!showUndo) { setUndoPaused(false); return; }
    if (!undoIdle || undoPaused) return;
    const timer = window.setTimeout(() => setDismissedUndoKey(undoKey), 10_000);
    return () => clearTimeout(timer);
  }, [showUndo, undoIdle, undoPaused, undoKey]);
  const undoBar = usePresence(showUndo, 240);
  return <section className="conversation-view">
    <div className="conversation-scroll-area"><div className="conversation-scroll" ref={scroll}
      onWheel={event => {
        if (following && event.deltaY < 0) {
          pinned.current = false;
          setShowScrollToBottom(true);
        }
      }}
      onScroll={event => {
      const node = event.currentTarget;
      if (following && pinned.current) {
        const expected = followTop.current;
        if (expected !== undefined && node.scrollTop >= expected - 4) return;
        if (expected === undefined && node.scrollHeight - node.scrollTop - node.clientHeight < 48) return;
      }
      pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < (following ? 6 : 32);
      setShowScrollToBottom(!pinned.current && node.scrollHeight > node.clientHeight + 8);
      if (node.clientHeight) scrollPositions.current.set(scrollKey, {top: node.scrollTop, pinned: pinned.current});
      if (anchor.current && !anchor.current.ready) {anchor.current.top = node.scrollTop; anchor.current.height = node.scrollHeight; if (anchor.current.el?.isConnected) anchor.current.offsetTop = anchor.current.el.offsetTop;}
    }}>
      <div className="conversation-content">
        {banner}
        {run && rows.length > 0 && rows[0][0] > 0 && <div><button className="button" type="button" disabled={loading} onClick={() => void loadHistory(rows[0][0])}>{loading ? '正在读取…' : '加载更早消息'}</button> <span className="conversation-meta">已显示 {rows.length} / {run.historyCount} 条消息</span></div>}
        {needsLatest && <button type="button" className="button" disabled={loading} onClick={() => void loadHistory()}>{loading ? '正在读取历史…' : loadError ? '重新读取最新历史' : '读取最新历史'}</button>}
        {run && !run.historyCount && !run.inbox.length && !run.stream && !run.thinkingStream && <div className={smooth ? "conversation-empty empty-hero" : "conversation-empty"}>
          {smooth ? <span className="empty-orb"><img width={42} height={42} alt="" src="./k1.svg"/></span> : state.entity && <EntityBadge {...state.entity} />}
          <h1>{smooth ? "你好，我是" + (state.entity?.name ?? "Nexus") : state.entity?.name ?? (state.settings.mainModelId || run.modelId ? '今天想一起做什么？' : '开始使用 Nexus')}</h1>
          <p className="muted">{state.settings.mainModelId || run.modelId
            ? state.entity ? '你好。今天想一起做什么？' : '聊聊你的想法，或把一项具体工作交给 Nexus。'
            : '在设置中连接模型提供商，即可开始交流。'}</p>
          {smooth && !workId && model && <>
            <div className="env-strip"><span className="env-pill">{model.label || model.model}</span>
              <span className="env-pill">{state.settings.mode === 'ask' ? '操作前询问' : '允许自动执行'}</span></div>
            <div className="starter-grid stagger-grid">{prompts.map(([name,text]) =>
              <button type="button" className="starter-card" key={name} onClick={() => starter.current?.(text)}>
                <strong>{name}</strong><span>{text}</span></button>)}</div>
          </>}
          {!state.settings.mainModelId && !run.modelId && onSettings && <div><button type="button" className="button primary" onClick={onSettings}>添加提供商</button></div>}</div>}
        {run && timeline.map(({index, message, results, gap}) => {
          const includedInTimeline = message.role === 'tool' && !message.text && !message.attachments?.length && !message.usage &&
            Boolean(message.results?.length && !results.length);
          if (includedInTimeline && !gap) return null;
          return <div key={`${run.id}:${run.historyVersion}:${message.id ?? index}`}>
            {gap && <button type="button" className="button" disabled={loading} onClick={() => void loadHistory(index)}>加载中间消息</button>}
            {!includedInTimeline && <Message message={message} run={run} index={index} thinking={thinkingAt(index)} results={results} channel={channel} state={state} notify={notify} reload={reload} onArtifact={onArtifact} onPreview={setPreview} selected={selected} onTransfer={toggleTransfer} onOpenWork={onOpenWork} historyBusy={historyBusy} mutateHistory={(...args) => void mutateHistory(...args)} />}
          </div>;
        })}
        {run && (run.stream || run.thinkingStream || (run.status === 'running' && !run.approvedTool)) && <article className="conversation-message assistant conversation-live-turn"><div className="conversation-message-label">{state.entity?.name ?? 'Nexus'} <span className="conversation-meta">{run.retryAt ? '重试时间 ' + new Date(run.retryAt).toLocaleTimeString() : run.activeTool ? '正在执行 ' + toolLabel(run.activeTool) : run.stream ? '正在回复' : run.thinkingStream ? '正在思考' : '正在生成'}</span></div>
          {run.thinkingStream && <Thinking key={`live:${run.id}`} text={run.thinkingStream} live={!run.stream} {...thinkingAt(run.historyCount)} />}{run.stream && (smooth ? <Stream key={scrollKey} text={run.stream} onArtifact={onArtifact}/> : <Markdown text={run.stream} onArtifact={onArtifact} />)}</article>}
        {run?.inbox.map((message, index) => <div key={message.id ?? `inbox:${index}`}><Message message={message} run={run} index={-1} results={[]} channel={channel} state={state} notify={notify} reload={reload} onArtifact={onArtifact} onPreview={setPreview} selected={selected} onTransfer={toggleTransfer} historyBusy={historyBusy} mutateHistory={(...args) => void mutateHistory(...args)} />
          <div className="conversation-queued"><span className="conversation-meta">已排队{message.delivery === 'steer' ? ' · 将调整当前任务' : message.delivery === 'after_turn' ? ' · 本轮结束后发送' : ''}{run.canResume !== undefined && message.source?.kind === 'owner' ? ' · 停止后保留' : ''}</span>
            {message.role === 'user' && message.source?.kind === 'owner' && message.id && <button type="button" className="button small" disabled={Boolean(removingQueued)} onClick={() => void removeQueued(message.id!)}>取消排队</button>}</div></div>)}
        {run?.interruptedOutput && !run.stream && !run.thinkingStream && !interruptedInHistory && <article className="conversation-message assistant">
          <div className="conversation-message-label">中断前的输出</div>
          {run.interruptedOutput.thinking && <Thinking text={run.interruptedOutput.thinking} />}
          {run.interruptedOutput.text && <Markdown text={run.interruptedOutput.text} onArtifact={onArtifact} />}
        </article>}
        {run?.error && <div className="conversation-error">{run.error}
          {run.scope === 'main' && run.status === 'failed' && !run.uncertainOutcome && rows.at(-1)?.[1].role === 'user' &&
            <button type="button" className="button small" disabled={historyBusy}
              onClick={() => void mutateHistory('history.regenerate', undefined, run.historyCount - 1, run)}>重试上次请求</button>}
        </div>}
        {pendingRuns.map(item => <PendingCard key={`${item.id}:${item.pending!.id}`} channel={channel} run={item} notify={notify} reload={reload} />)}
        {approvedRuns.map(item => <section key={item.id} className="conversation-approved" role="status"><strong>{approvedToolLabel(item.approvedTool!)}</strong><span className="conversation-meta">{item.title} · 工作区 {item.workspace}</span></section>)}
      </div>
    </div>{scrollPill.mounted && <button type="button" className={'conversation-scroll-bottom' + (scrollPill.shown ? ' is-shown' : '')} aria-label="回到最新消息" title="回到最新消息" onClick={() => scrollToBottom(true)}><ArrowDown size={smooth ? 14 : 18} />{smooth && <span>回到底部</span>}</button>}</div>
    {undoBar.mounted && run && <div className={'conversation-undo-wrap' + (undoBar.shown ? ' is-shown' : '')}>
      <div className="conversation-undo-bar" role="status"
        onPointerEnter={() => setUndoPaused(true)}
        onPointerLeave={() => setUndoPaused(false)}
        onFocus={() => setUndoPaused(true)}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setUndoPaused(false); }}>
        <span className="conversation-undo-copy"><RotateCcw size={14} /><span>上次历史修改可撤销</span></span>
        <span className="conversation-undo-actions">
          <button type="button" className="button small iris-soft" disabled={!isIdle(run)} onClick={() => void invoke(channel, notify, reload, 'history.undo', {})}>撤销上次历史修改</button>
          <button type="button" className="icon-button conversation-undo-close" aria-label="关闭撤销提示" title="关闭" onClick={() => undoKey && setDismissedUndoKey(undoKey)}><X size={14} /></button>
        </span>
      </div>
    </div>}
    {selected.size > 0 && !workId && <div className="conversation-transfer"><span>已选择 {selected.size} 个附件</span><button type="button" className="button" onClick={() => setHandoff(true)}><Forward size={15} />转交至工作</button><button type="button" className="icon-button" aria-label="清除选择" onClick={() => setSelected(new Map())}><X size={15} /></button></div>}
    {(!workId || run) && !run?.archived && <div className="conversation-composer-wrap"><Composer starter={starter} key={scrollKey} channel={channel} state={state} run={run} notify={notify} reload={reload} initial={drafts.current.get(scrollKey) ?? {text: '', uploads: []}} saveDraft={draft => drafts.current.set(scrollKey, draft)} onPreview={setPreview} onSettings={onSettings} onSent={sent} /></div>}
    {preview && <AttachmentPreview file={preview} platform={state.platform} channel={channel} notify={notify} onClose={() => setPreview(undefined)} />}
    {handoff && <Handoff attachments={[...selected.values()]} state={state} channel={channel} notify={notify} reload={reload} onClose={() => setHandoff(false)} onComplete={id => {setHandoff(false); setSelected(new Map()); onOpenWork?.(id);}} onNewWork={onNewWork ? attachments => {onNewWork(attachments); setHandoff(false);} : undefined} />}
  </section>;
}
