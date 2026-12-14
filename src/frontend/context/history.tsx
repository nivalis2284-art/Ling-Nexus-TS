import {confirmAction} from '../confirm.js';
import { Collapse } from '../Collapse.js';
import * as React from 'react';
import { RotateCcw, Trash2 } from 'lucide-react';
import type { HistoryTurn } from '../../core/history.js';
import type { ModelRequestDetail, ModelRequestSummary } from '../../core/model-history.js';
import type { HistoryPage, HistoryView, RunView } from '../../core/types.js';
import { Disclosure, errorMessage, isIdle, MessagePreview, perform, type PanelProps } from './shared.js';

interface TurnPage {turns: HistoryTurn[]; next?: number; version: number}
interface RequestPage {requests: ModelRequestSummary[]; next?: string}

export function TurnHistory({props, run}: {props: PanelProps; run: RunView}): React.ReactElement {
  const [turns, setTurns] = React.useState<HistoryTurn[]>([]);
  const [next, setNext] = React.useState<number>();
  const [loaded, setLoaded] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [selected, setSelected] = React.useState<Set<number>>(new Set());
  const [opened, setOpened] = React.useState<number>();
  const [reading, setReading] = React.useState<number>();
  const [messages, setMessages] = React.useState<Record<number, HistoryView[]>>({});
  const [viewVersion, setViewVersion] = React.useState<number>();
  const [viewCount, setViewCount] = React.useState<number>();
  const latest = React.useRef({id: run.id, version: run.historyVersion, count: run.historyCount});
  latest.current = {id: run.id, version: run.historyVersion, count: run.historyCount};
  const request = React.useRef(0);
  const detailRequest = React.useRef(0);
  const displayed = React.useRef<{version: number; turns: HistoryTurn[]; next?: number} | undefined>(undefined);
  const editable = run.scope === 'main' && !run.archived && isIdle(run);
  const currentView = viewVersion === run.historyVersion && viewCount === run.historyCount;

  const load = async (before?: number, refresh = false) => {
    const requestId = ++request.current;
    const snapshot = {id: run.id, version: run.historyVersion, count: run.historyCount};
    const current = () => requestId === request.current && latest.current.id === snapshot.id
      && latest.current.version === snapshot.version && latest.current.count === snapshot.count;
    const previous = displayed.current?.version === snapshot.version ? displayed.current : undefined;
    const previousStarts = new Set(refresh ? previous?.turns.map(turn => turn.start) : []);
    setLoading(true);
    setError('');
    try {
      let cursor = before;
      let page: TurnPage;
      const received: HistoryTurn[] = [];
      let overlap = false;
      do {
        page = await props.channel.call<TurnPage>('history.turns', {runId: snapshot.id, ...(cursor === undefined ? {} : {before: cursor})});
        if (!current()) return;
        if (page.version !== snapshot.version || page.turns.some(turn => turn.end > snapshot.count)) {
          throw new Error('历史已更新，请刷新后重新读取。');
        }
        received.push(...page.turns);
        overlap = page.turns.some(turn => previousStarts.has(turn.start));
        if (page.next !== undefined && cursor !== undefined && page.next >= cursor) throw new Error('轮次分页无效。');
        cursor = page.next;
      } while (refresh && previousStarts.size > 0 && !overlap && cursor !== undefined);
      const receivedStarts = new Set(received.map(turn => turn.start));
      const retained = before !== undefined || (refresh && overlap)
        ? previous?.turns.filter(turn => !receivedStarts.has(turn.start)) ?? [] : [];
      const updated = [...retained, ...received];
      updated.sort((a, b) => b.start - a.start);
      const nextPage = refresh && overlap ? previous?.next : page.next;
      displayed.current = {version: snapshot.version, turns: updated, next: nextPage};
      setTurns(updated);
      setNext(nextPage);
      setViewVersion(snapshot.version);
      setViewCount(snapshot.count);
      setLoaded(true);
      if (refresh && previous) {
        const oldEnds = new Map(previous.turns.map(turn => [turn.start, turn.end]));
        const unchanged = new Set(updated.filter(turn => oldEnds.get(turn.start) === turn.end).map(turn => turn.start));
        setMessages(old => Object.fromEntries(Object.entries(old).filter(([start]) => unchanged.has(Number(start)))));
        setOpened(old => old !== undefined && unchanged.has(old) ? old : undefined);
        const starts = new Set(updated.map(turn => turn.start));
        setSelected(old => new Set([...old].filter(start => starts.has(start))));
      }
    } catch (cause) {
      if (current()) setError(`读取轮次失败：${errorMessage(cause)}`);
    } finally { if (current()) setLoading(false); }
  };
  React.useEffect(() => {
    detailRequest.current++;
    setOpened(old => reading !== undefined && old === reading ? undefined : old);
    setReading(undefined);
    if (displayed.current && displayed.current.version !== run.historyVersion) {
      displayed.current = undefined;
      setTurns([]); setNext(undefined); setLoaded(false); setSelected(new Set()); setOpened(undefined); setMessages({});
    }
    void load(undefined, true);
    return () => { request.current++; detailRequest.current++; };
  }, [props.channel, props.state.epoch, run.id, run.historyVersion, run.historyCount]);

  const openTurn = async (turn: HistoryTurn) => {
    if (opened === turn.start) { setOpened(undefined); return; }
    const requestId = ++detailRequest.current;
    const snapshot = {id: run.id, version: run.historyVersion, count: run.historyCount};
    const current = () => requestId === detailRequest.current && latest.current.id === snapshot.id
      && latest.current.version === snapshot.version && latest.current.count === snapshot.count;
    setOpened(turn.start);
    if (messages[turn.start]) return;
    setReading(turn.start);
    setError('');
    try {
      let before = turn.end;
      const items: HistoryView[] = [];
      while (before > turn.start) {
        const page = await props.channel.call<HistoryPage>('history.list', {runId: snapshot.id, before, limit: Math.min(60, before - turn.start)});
        if (!current()) return;
        if (page.version !== snapshot.version || page.total !== snapshot.count || page.start < turn.start
          || page.start >= before || page.messages.length !== before - page.start) {
          throw new Error('历史已更新，请刷新后重新读取。');
        }
        items.unshift(...page.messages);
        before = page.start;
      }
      setMessages(previous => ({...previous, [turn.start]: items}));
    } catch (cause) {
      if (current()) { setError(`读取轮次内容失败：${errorMessage(cause)}`); setOpened(undefined); }
    } finally { if (current()) setReading(undefined); }
  };
  const remove = async () => {
    const starts = [...selected].sort((a, b) => a - b);
    if (!starts.length || !currentView) return;
    setBusy(true);
    if (await perform(props, 'history.deleteTurns', {starts, version: run.historyVersion}, `已删除 ${starts.length} 轮历史，可撤销上次历史修改。`)) {
      setSelected(new Set());
    }
    setBusy(false);
  };
  const undo = async () => {
    setBusy(true);
    await perform(props, 'history.undo', {}, '已撤销上次历史修改。');
    setBusy(false);
  };

  return <div className="context-stack">
    {run.scope === 'main' && <div className="context-actions">
      <button type="button" className="button small" disabled={!run.canUndo || !editable || busy} onClick={() => void undo()}><RotateCcw size={15} />撤销上次修改</button>
    </div>}
    {run.scope === 'main' && !editable && <p className="muted">暂停{props.state.entity ? '「' + props.state.entity.name + '」' : '主交流'}后可修改历史。</p>}
    {turns.some(turn => turn.start < run.compressedThrough) && <p className="muted">删除已压缩轮次会清空当前摘要，下次交流将根据保留的历史重建上下文。</p>}
    {editable && turns.length > 0 && <div className="context-actions">
      <button type="button" className="button small" disabled={busy || !currentView} onClick={() => setSelected(new Set(turns.map(turn => turn.start)))}>选择已显示轮次</button>
      <button type="button" className="button small" disabled={busy || !selected.size} onClick={() => setSelected(new Set())}>取消选择</button>
      <button type="button" className="button small danger" disabled={busy || !selected.size || !currentView} onClick={() => void remove()}><Trash2 size={15} />删除所选（{selected.size}）</button>
    </div>}
    {error && <p role="alert" className="context-error">{error}</p>}
    {loading && !loaded && <p className="muted">正在读取轮次…</p>}
    {!loading && (!loaded || (error && !currentView)) && <button type="button" className="button small" onClick={() => void load(undefined, true)}>重试</button>}
    {loaded && !turns.length && <p className="muted">暂无历史轮次。</p>}
    {turns.map(turn => <article key={turn.start} className="context-item context-stack">
      <div className="context-turn-heading">
        {run.scope === 'main' && !run.archived && <input type="checkbox" checked={selected.has(turn.start)} disabled={!editable || busy || !currentView}
          aria-label={`选择轮次：${turn.preview}`} onChange={event => { const checked = event.target.checked; setSelected(previous => {
            const value = new Set(previous);
            if (checked) value.add(turn.start); else value.delete(turn.start);
            return value;
          }); }} />}
        <strong>{turn.preview}</strong>
      </div>
      <div className="context-meta">{turn.at !== undefined && <time dateTime={new Date(turn.at).toISOString()}>{new Date(turn.at).toLocaleString('zh-CN')}</time>}
        {turn.start < run.compressedThrough && <span className="context-badge">已压缩</span>}</div>
      <div className="collapse-group">
        <button type="button" className="button small" disabled={reading !== undefined || !currentView} onClick={() => void openTurn(turn)}>
          {reading === turn.start ? '正在读取…' : opened === turn.start ? '收起内容' : '查看内容'}</button>
        <Collapse open={opened === turn.start && Boolean(messages[turn.start])}>
          <div className="context-stack collapse-pad">
            {messages[turn.start]?.map((message, index) => <MessagePreview key={index} message={message} props={props} runId={run.id} />)}
          </div>
        </Collapse>
      </div>
    </article>)}
    {next !== undefined && <button type="button" className="button small" disabled={loading || !currentView} onClick={() => void load(next)}>{loading ? '正在读取…' : '加载更早轮次'}</button>}
  </div>;
}

const requestStatus: Record<ModelRequestSummary['status'], string> = {pending: '请求中', completed: '已完成', failed: '失败', cancelled: '已取消'};

export function RequestHistory({props, run}: {props: PanelProps; run: RunView}): React.ReactElement {
  const [requests, setRequests] = React.useState<ModelRequestSummary[]>([]);
  const [next, setNext] = React.useState<string>();
  const [loaded, setLoaded] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [selected, setSelected] = React.useState<string>();
  const [detail, setDetail] = React.useState<ModelRequestDetail | null>();

  const load = async (before?: string) => {
    setBusy(true); setError('');
    try {
      const page = await props.channel.call<RequestPage>('model.requests.list', {runId: run.id, ...(before ? {before} : {})});
      setRequests(previous => before ? [...previous, ...page.requests] : page.requests);
      setNext(page.next); setLoaded(true);
      if (!before) { setSelected(undefined); setDetail(undefined); }
    } catch (cause) { setError(`读取请求记录失败：${errorMessage(cause)}`); }
    finally { setBusy(false); }
  };
  React.useEffect(() => { void load(); }, []);
  const inspect = async (id: string) => {
    if (selected === id) { setSelected(undefined); setDetail(undefined); return; }
    setBusy(true); setError(''); setSelected(id); setDetail(undefined);
    try { setDetail(await props.channel.call<ModelRequestDetail | null>('model.requests.get', {runId: run.id, id})); }
    catch (cause) { setError(`读取请求详情失败：${errorMessage(cause)}`); setSelected(undefined); }
    finally { setBusy(false); }
  };
  const clear = async () => {
    if (!await confirmAction('清除该运行的全部模型请求记录？')) return;
    setBusy(true); setError('');
    try {
      await props.channel.call('model.requests.clear', {runId: run.id});
      setRequests([]); setNext(undefined); setSelected(undefined); setDetail(undefined); setLoaded(true);
      props.notify('请求记录已清除。', 'success');
    } catch (cause) { setError(`清除请求记录失败：${errorMessage(cause)}`); }
    finally { setBusy(false); }
  };
  return <div className="context-stack">
    <div className="context-actions"><button type="button" className="button small" disabled={busy} onClick={() => void load()}>刷新记录</button>
      {requests.length > 0 && <button type="button" className="button small danger" disabled={busy} onClick={() => void clear()}>清除记录</button>}</div>
    {error && <p role="alert" className="context-error">{error}</p>}
    {!loaded && busy && <p className="muted">正在读取请求记录…</p>}
    {loaded && !requests.length && <p className="muted">没有模型请求记录。</p>}
    {requests.map(request => <article className="context-item context-stack" key={request.id}>
      <div className="context-section-heading"><strong>{request.model}</strong><span className="context-badge">{requestStatus[request.status]}</span></div>
      <p className="context-caption">{new Date(request.createdAt).toLocaleString('zh-CN')} · {request.purpose === 'plugin' ? `插件 ${request.pluginId}` : request.purpose === 'compaction' ? '压缩' : '生成'} · 第 {request.attempt} 次尝试 · {request.protocol}</p>
      {request.error && <p className="context-error">{request.error}</p>}
      <div className="collapse-group">
        <button type="button" className="button small" disabled={busy} onClick={() => void inspect(request.id)}>{selected === request.id ? '收起请求' : '查看请求'}</button>
        <Collapse open={selected === request.id}>
          <div className="collapse-pad">
            {detail === undefined ? <p className="muted">正在读取请求…</p> : detail === null ? <p className="muted">请求记录已不存在。</p>
              : <p className="context-text context-caption">请求地址 {detail.url}</p>}
          </div>
        </Collapse>
      </div>
    </article>)}
    {next && <button type="button" className="button small" disabled={busy} onClick={() => void load(next)}>加载更早记录</button>}
  </div>;
}
