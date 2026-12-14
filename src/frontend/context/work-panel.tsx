import {confirmAction} from '../confirm.js';
import {Collapse} from '../Collapse.js';
import * as React from 'react';
import { Archive, ArrowLeft, Pause, Play, Plus, Square, Trash2 } from 'lucide-react';
import type { RequestView, RunView, WorkStep } from '../../core/types.js';
import { FileDiffs } from '../conversation/Timeline.js';
import { workModeLabel } from '../conversation/shared.js';
import { ModelSelector } from '../conversation/QuickModel.js';
import { TurnHistory } from './history.js';
import { Disclosure, errorMessage, isActive, perform, RichText, statusLabels, type WorkPanelProps, useResolvedRun } from './shared.js';

const stepLabels: Record<WorkStep['status'], string> = {pending: '未开始', in_progress: '进行中', completed: '已完成', blocked: '受阻'};
const verificationLabels: Record<WorkStep['verification'], string> = {unverified: '未验证', verified: '已验证', failed: '验证失败', unknown: '验证未知'};

function WorkProgressView({run}: {run: RunView}): React.ReactElement {
  const work = run.work;
  const fields = [['目标', work?.goal], ['约束', work?.constraints], ['进展', work?.summary]] as const;
  const later = [['阻塞', work?.blocked], ['下一步', work?.nextStep], ['最近一轮回复', run.result], ['运行提示', run.error]] as const;
  if (!work && !run.result && !run.error) return <p className="muted">工作尚未报告进展。</p>;
  return <div className="context-stack">
    {fields.map(([label, value]) => value && <section className="context-work-section" key={label}><h4>{label}</h4><RichText text={value} /></section>)}
    {Boolean(work?.steps.length) && <section className="context-work-section"><h4>步骤与验证</h4><ol className="context-steps">
      {work!.steps.map((step, index) => <li key={index}><div className="context-stack"><div className="context-step-title"><span>{step.content}</span>
        <span className="context-badge">{stepLabels[step.status]}</span><span className="context-badge">{verificationLabels[step.verification]}</span></div>
        {step.evidence.map((evidence, evidenceIndex) => <p className="context-caption context-text" key={evidenceIndex}>证据：{evidence}</p>)}</div></li>)}
    </ol></section>}
    {Boolean(work?.decisions?.length) && <section className="context-work-section"><h4>决定</h4><ul>{work!.decisions!.map((decision, index) => <li key={index}>{decision}</li>)}</ul></section>}
    {Boolean(work?.evidence?.length) && <section className="context-work-section"><h4>证据</h4>{work!.evidence!.map((item, index) => <article className="context-item context-stack" key={index}>
      <div className="context-section-heading"><strong>{item.source}</strong><span className="context-badge">{verificationLabels[item.status]}</span></div>
      <RichText text={item.summary} />{item.limitations && <p className="context-caption context-text">限制：{item.limitations}</p>}
    </article>)}</section>}
    {later.map(([label, value]) => value && <section className="context-work-section" key={label}><h4>{label}</h4><RichText text={value} /></section>)}
  </div>;
}

function FileChanges({props, run}: {props: WorkPanelProps; run: RunView}) {
  const [rows, setRows] = React.useState<{id: string; paths: string[]; at: number; undone?: boolean; undoable?: boolean}[]>();
  const [preview, setPreview] = React.useState<{id: string; diff: NonNullable<RequestView['writePreview']>}>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const list = async () => setRows(await props.channel.call<NonNullable<typeof rows>>('fileChanges.list', {runId: run.id}));
  const performChange = async (id?: string, undo = false) => {
    setBusy(true);
    setError('');
    try {
      if (undo) {
        const versions = preview?.id === id ? preview?.diff.versions : undefined;
        if (!versions || !Object.keys(versions).length) throw new Error('撤销预览缺少文件版本，请重新读取。');
        await props.channel.call('fileChanges.undo', {runId: run.id, id, versions});
        setPreview(undefined);
        props.notify('文件变更已撤销。', 'success');
        await list();
      } else {
        setPreview(undefined);
        if (id) {
          const diff = await props.channel.call<NonNullable<RequestView['writePreview']>>('fileChanges.preview', {runId: run.id, id});
          setPreview({id, diff});
        } else await list();
      }
    } catch (cause) {setError(errorMessage(cause));}
    finally {setBusy(false);}
  };
  return <section className="context-work-section">
    <h4>文件变更</h4>
    <button className="button small" type="button" disabled={busy} onClick={() => void performChange()}>{rows ? '刷新文件变更' : '查看文件变更'}</button>
    {error && <p role="alert" className="context-error">{error}</p>}
    {rows?.length === 0 && <p className="muted">没有内建文件变更记录。</p>}
    {rows?.map(row => <article key={row.id} className="context-item context-stack">
      <p className="context-text">{row.paths.join('、')}</p>
      <time className="context-caption" dateTime={new Date(row.at).toISOString()}>{new Date(row.at).toLocaleString()}</time>
      {row.undone ? <span className="muted">已撤销</span> : row.undoable === false
        ? <span className="muted">文件变更超过快照上限，无法撤销。</span>
        : <div className="context-actions"><button type="button" className="button small" disabled={busy} onClick={() => void performChange(row.id)}>预览撤销</button></div>}
      <Collapse open={preview?.id === row.id} innerClassName="context-stack collapse-pad">
        {preview?.id === row.id && <>
          <FileDiffs files={preview.diff.files ?? []} />
          <div className="context-actions">
            <button type="button" className="button small danger" disabled={busy} onClick={() => void performChange(row.id, true)}>撤销这次文件变更</button>
            <button type="button" className="button small" disabled={busy} onClick={() => setPreview(undefined)}>返回</button>
          </div>
        </>}
      </Collapse>
    </article>)}
  </section>;
}

function WorkDetail({props, run, children, childrenLoading, childrenError, reloadChildren, open, changed}: {
  props: WorkPanelProps; run: RunView; children: RunView[]; childrenLoading: boolean; childrenError: string;
  reloadChildren: () => void; open: (id: string) => void; changed: (action: 'run.archive' | 'run.remove' | 'run.restore') => void;
}): React.ReactElement {
  const [busy, setBusy] = React.useState(false);
  const control = async (action: 'pause' | 'resume' | 'stop') => {
    if (action === 'resume' && run.uncertainOutcome && !await confirmAction('上次工具操作的结果未知。请先核实它是否已产生影响。确认已经核实并继续吗？')) return;
    setBusy(true);
    await perform(props, 'run.control', {runId: run.id, action, ...(action === 'resume' && run.uncertainOutcome ? {acknowledgeUnknown: true} : {})},
      action === 'pause' ? '工作已暂停。' : action === 'resume' ? '工作已继续。' : run.canResume === undefined ? '工作已停止。' : '工作已停止，你的排队消息会保留。');
    setBusy(false);
  };
  const manage = async (action: 'run.archive' | 'run.remove') => {
    const remove = action === 'run.remove';
    if (remove && !await confirmAction(`删除“${run.title}”及其工作记录？`)) return;
    const finishRemoval = remove ? props.onRemovingWork?.(run.id) : undefined;
    setBusy(true);
    if (await perform(props, action, {runId: run.id}, remove ? '工作已删除。' : '工作已归档。')) {
      changed(action);
      if (remove) props.onRemovedWork?.(run.id);
    }
    finishRemoval?.();
    setBusy(false);
  };
  const restore = async () => {
    setBusy(true);
    if (await perform(props, 'run.restore', {runId: run.id}, '工作已移回列表。')) changed('run.restore');
    setBusy(false);
  };
  const terminal = ['done', 'failed', 'cancelled'].includes(run.status);
  return <div className="context-stack">
    <div className="context-section-heading"><div className="context-stack context-tight"><h3>{run.title}</h3><p className="context-caption context-text">{run.workspace}</p></div>
      <span className={`context-status status-${run.status}`}>{statusLabels[run.status]}</span></div>
    <p className="context-caption">{run.scope === 'child' ? '子代理' : '工作'} · {workModeLabel(run.mode)}{run.archived ? ' · 已归档' : ''}</p>
    {run.parentId && <button type="button" className="button small" onClick={() => open(run.parentId!)} disabled={run.parentId === 'main'}>查看父工作</button>}
    <div className="context-actions">
      {!run.archived && run.canResume && <button type="button" className="button small" disabled={busy} onClick={() => void control('resume')}><Play size={15} />继续</button>}
      {!run.archived && isActive(run) && <button type="button" className="button small" disabled={busy} onClick={() => void control('pause')}><Pause size={15} />暂停</button>}
      {!run.archived && (isActive(run) || run.status === 'paused') && <button type="button" className="button small danger" disabled={busy} onClick={() => void control('stop')}><Square size={15} />停止工作</button>}
      {run.scope === 'work' && terminal && <>
        {run.archived
          ? <button type="button" className="button small" disabled={busy} onClick={() => void restore()}>取消归档</button>
          : <button type="button" className="button small" disabled={busy} onClick={() => void manage('run.archive')}><Archive size={15} />归档工作</button>}
        <button type="button" className="button small danger" disabled={busy} onClick={() => void manage('run.remove')}><Trash2 size={15} />删除工作</button>
      </>}
    </div>
    {!run.archived && <section className="context-work-section"><h4>模型与思考强度</h4>
      <ModelSelector channel={props.channel} state={props.state} notify={props.notify} reload={props.reload} run={run} onSettings={props.onSettings} />
      <p className="muted">切换将在下一次模型调用时生效。</p></section>}
    <WorkProgressView run={run} />
    <FileChanges key={run.id} props={props} run={run} />
    <Disclosure title="工作历史" unmountOnClose><TurnHistory key={run.id} props={props} run={run} /></Disclosure>
    {run.archived && childrenLoading && <p className="muted">正在读取归档子代理…</p>}
    {run.archived && childrenError && <div className="context-stack"><p role="alert" className="context-error">{childrenError}</p>
      <button type="button" className="button small" disabled={childrenLoading} onClick={reloadChildren}>重试读取子代理</button></div>}
    {children.length > 0 && <section className="context-work-section"><h4>子代理</h4>{children.map(child => <article className="context-item context-stack" key={child.id}>
      <div className="context-section-heading"><strong>{child.title}</strong><span className={`context-status status-${child.status}`}>{statusLabels[child.status]}</span></div>
      {child.work?.summary && <div className="context-text">{child.work.summary}</div>}
      {child.result && <RichText text={child.result} />}{child.error && <p className="context-error context-text">{child.error}</p>}
      <button type="button" className="button small" onClick={() => open(child.id)}>查看子代理</button>
    </article>)}</section>}
  </div>;
}

export function WorkPanel(props: WorkPanelProps): React.ReactElement {
  const [selected, setSelected] = React.useState<string | undefined>(props.workId);
  const [showArchived, setShowArchived] = React.useState(false);
  const [archived, setArchived] = React.useState<RunView[]>();
  const [archiveAttempted, setArchiveAttempted] = React.useState(false);
  const [archiveError, setArchiveError] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const archiveRequest = React.useRef(0);
  const archiveEpoch = React.useRef(props.state.epoch);
  archiveEpoch.current = props.state.epoch;
  React.useEffect(() => { setSelected(props.workId); }, [props.workId]);
  React.useEffect(() => { archiveRequest.current++; setArchived(undefined); setArchiveAttempted(false); setArchiveError(''); setLoading(false); }, [props.state.epoch]);
  const resolved = useResolvedRun(props, selected ?? 'main');
  const run = selected ? props.state.runs.find(item => item.id === selected) ?? archived?.find(item => item.id === selected) ?? resolved.run : undefined;
  const loadArchived = React.useCallback(async () => {
    const request = ++archiveRequest.current;
    const epoch = props.state.epoch;
    setLoading(true); setArchiveAttempted(true); setArchiveError('');
    try {
      const value = await props.channel.call<RunView[]>('work.list', {archived: true});
      if (archiveEpoch.current === epoch && archiveRequest.current === request) setArchived(value);
    } catch (cause) {
      if (archiveEpoch.current === epoch && archiveRequest.current === request) setArchiveError(`读取归档工作失败：${errorMessage(cause)}`);
    } finally {
      if (archiveEpoch.current === epoch && archiveRequest.current === request) setLoading(false);
    }
  }, [props.channel, props.state.epoch]);
  React.useEffect(() => {
    if (props.state.platform === 'desktop' && (showArchived || run?.archived) && !archiveAttempted && !loading) void loadArchived();
  }, [props.state.platform, showArchived, run?.archived, archiveAttempted, loading, loadArchived]);
  const open = (id: string) => { setSelected(id); props.onOpenWork?.(id); };
  const changed = (action: 'run.archive' | 'run.remove' | 'run.restore') => {
    archiveRequest.current++; setLoading(false); setArchived(undefined); setArchiveAttempted(false);
    if (action === 'run.archive') setShowArchived(true);
    else if (action === 'run.restore') setShowArchived(false);
    else setSelected(undefined);
  };
  const live = props.state.runs.filter(item => item.scope !== 'main' && !item.archived);
  const list = showArchived ? archived ?? [] : live;
  const children = run ? (run.archived ? archived ?? [] : live).filter(item => item.parentId === run.id) : [];
  const pauseAll = async () => {
    setBusy(true); await perform(props, 'work.pauseAll', {}, '后台工作已暂停。'); setBusy(false);
  };
  if (props.state.platform !== 'desktop') return <div className="context-panel"><p className="muted">后台工作可在桌面端使用。</p></div>;
  return <div className="context-panel">
    {selected ? <><button type="button" className="button small context-back" onClick={() => setSelected(undefined)}><ArrowLeft size={15} />工作列表</button>
      {run ? <WorkDetail key={run.id} props={props} run={run} children={children} childrenLoading={loading} childrenError={archiveError}
        reloadChildren={() => void loadArchived()} open={open} changed={changed} />
        : <p className="muted">{resolved.loading ? '正在读取工作…' : '找不到该工作。'}</p>}</>
      : <><div className="context-section-heading"><h3>后台工作</h3><button type="button" className="button small" disabled={busy || !live.some(isActive)} onClick={() => void pauseAll()}>暂停全部</button></div>
        {props.onNewWork && <button type="button" className="button small" onClick={props.onNewWork}><Plus size={15} />新建工作</button>}
        <div className="context-switch" aria-label="工作列表筛选"><button type="button" aria-pressed={!showArchived} onClick={() => setShowArchived(false)}>当前工作</button>
          <button type="button" aria-pressed={showArchived} onClick={() => setShowArchived(true)}>已归档</button></div>
        {showArchived && <button type="button" className="button small" disabled={loading} onClick={() => void loadArchived()}>刷新归档</button>}
        {loading && showArchived && <p className="muted">正在读取归档…</p>}
        {showArchived && archiveError && <p role="alert" className="context-error">{archiveError}</p>}
        {!list.length && !(showArchived && (loading || archiveError)) && <p className="muted">{showArchived ? '没有已归档的工作。' : '还没有后台工作。'}</p>}
        {list.map(item => <article className="context-item context-stack" key={item.id}>
          <div className="context-section-heading"><strong>{item.title}</strong><span className={`context-status status-${item.status}`}>{statusLabels[item.status]}</span></div>
          <p className="context-caption context-text">{item.scope === 'child' ? '子代理' : '工作'} · {item.workspace}</p>
          {item.work?.summary && <p className="context-text">{item.work.summary}</p>}
          <button type="button" className="button small" onClick={() => open(item.id)}>查看详情</button>
        </article>)}
      </>}
  </div>;
}
