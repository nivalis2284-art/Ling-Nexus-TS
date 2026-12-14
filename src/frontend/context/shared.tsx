import * as React from 'react';
import { ChevronDown } from 'lucide-react';
import type { Attachment, Channel, HistoryView, RunView, Snapshot } from '../../core/types.js';
import { AttachmentChip, AttachmentPreview } from '../conversation/Attachments.js';
import { renderMarkdown } from '../conversation/markdown.js';
import type { Upload } from '../conversation/shared.js';
import '../conversation/conversation.css';
import { statusLabels } from '../conversation/shared.js';
export { isActive, isIdle, statusLabels } from '../conversation/shared.js';

export interface PanelProps {
  channel: Channel;
  state: Snapshot;
  notify: (message: string, kind?: 'error' | 'success') => void;
  reload: () => Promise<void>;
  workId?: string;
}

export interface WorkPanelProps extends PanelProps {
  onOpenWork?: (id: string) => void;
  onNewWork?: () => void;
  onRemovingWork?: (id: string) => (() => void) | undefined;
  onRemovedWork?: (id: string) => void;
  onSettings?: () => void;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function perform(
  props: PanelProps, action: string, input: unknown, success: string,
): Promise<boolean> {
  try {
    await props.channel.call(action, input);
  } catch (error) {
    props.notify(errorMessage(error), 'error');
    return false;
  }
  try {
    await props.reload();
  } catch (error) {
    props.notify(`操作已完成，刷新失败：${errorMessage(error)}`, 'error');
    return true;
  }
  if (success) props.notify(success, 'success');
  return true;
}

export function Disclosure({ title, children, defaultOpen = false, unmountOnClose = false }: {
  title: React.ReactNode;
  children: React.ReactNode;
  defaultOpen?: boolean;
  unmountOnClose?: boolean;
}): React.ReactElement {
  const [open, setOpen] = React.useState(defaultOpen);
  const [shown, setShown] = React.useState(defaultOpen);
  const [visited, setVisited] = React.useState(defaultOpen);
  const id = React.useId();

  React.useLayoutEffect(() => {
    const animate = typeof document !== 'undefined' && Boolean(document.querySelector('.shell'))
      && !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (open) {
      if (!animate) { setShown(true); return; }
      let frame2 = 0;
      const frame1 = requestAnimationFrame(() => { frame2 = requestAnimationFrame(() => setShown(true)); });
      return () => { cancelAnimationFrame(frame1); cancelAnimationFrame(frame2); };
    }
    setShown(false);
    return undefined;
  }, [open]);

  const [rendered, setRendered] = React.useState(defaultOpen);
  React.useLayoutEffect(() => {
    if (open) { setRendered(true); return; }
    if (!rendered) return;
    const animate = typeof document !== 'undefined' && Boolean(document.querySelector('.shell'))
      && !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (!animate) { setRendered(false); return; }
    const timer = window.setTimeout(() => setRendered(false), 390);
    return () => clearTimeout(timer);
  }, [open, rendered]);

  return <section className="context-disclosure">
    <button className="context-disclosure-toggle" type="button" aria-expanded={open} aria-controls={id}
      onClick={() => { setOpen(value => !value); setVisited(true); }}>
      <span>{title}</span><ChevronDown size={16} aria-hidden="true" className={'chev' + (open ? ' is-open' : '')} />
    </button>
    <div id={id} className={'accordion-body' + (shown ? ' open' : '')} hidden={!rendered}>
      <div className="accordion-inner">
        <div className="context-disclosure-content">{visited && (!unmountOnClose || rendered) && children}</div>
      </div>
    </div>
  </section>;
}

export function RichText({ text }: { text: string }): React.ReactElement {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    ref.current?.replaceChildren(renderMarkdown(text));
  }, [text]);
  return <div className="context-rich-text" ref={ref} />;
}

export function MessagePreview({ message, props, runId }: { message: HistoryView; props: PanelProps; runId: string }): React.ReactElement {
  const labels = {user: '你', assistant: props.state.entity?.name || 'Nexus', tool: '工具', event: '工作事件'};
  const event = message.source?.workEvent;
  const [preview, setPreview] = React.useState<Upload>();
  const [loading, setLoading] = React.useState<string>();
  const openAttachment = async (attachment: Attachment) => {
    setLoading(attachment.id);
    try {
      const file = await props.channel.call<Upload>('attachment.get', {runId, id: attachment.id});
      setPreview({...file, name: attachment.name});
    } catch (error) { props.notify(errorMessage(error), 'error'); }
    finally { setLoading(undefined); }
  };
  return <article className="context-message">
    <strong className="context-caption">{event ? '工作事件' : labels[message.role]}</strong>
    {event ? <><strong>{event.title} · {statusLabels[event.status]}</strong>{event.detail && <RichText text={event.detail} />}</>
      : message.text && <RichText text={message.text} />}
    {message.attachments?.map(file => <AttachmentChip key={file.id} name={file.name} onOpen={() => {
      if (!loading) void openAttachment(file);
    }} />)}
    {message.thinking && <Disclosure title="思考过程"><div className="context-text">{message.thinking}</div></Disclosure>}
    {message.incomplete && <p className="context-caption">回复未完成。</p>}
    {Boolean(message.calls?.length || message.results?.length) && <Disclosure title="工具调用与结果">
      {message.calls?.map(call => <div className="context-stack" key={call.id}>
        <strong>{call.name}</strong><pre className="context-code">{JSON.stringify(call.args, null, 2)}</pre>
      </div>)}
      {message.results?.map(result => <div className="context-stack" key={result.id}>
        <strong>{result.outcome === 'unknown' ? '结果未知' : result.error ? '失败' : '结果'} · {result.id}</strong><div className="context-text">{result.content}</div>
      </div>)}
    </Disclosure>}
    {preview && <AttachmentPreview file={preview} platform={props.state.platform} channel={props.channel} notify={props.notify} onClose={() => setPreview(undefined)} />}
  </article>;
}

export function useResolvedRun(props: PanelProps, id: string): {run?: RunView; loading: boolean} {
  const live = props.state.runs.find(run => run.id === id);
  const [archived, setArchived] = React.useState<{epoch: string; id: string; run?: RunView; loading: boolean}>();
  React.useEffect(() => {
    if (live || id === 'main' || props.state.platform !== 'desktop') return;
    let current = true;
    setArchived({epoch: props.state.epoch, id, loading: true});
    props.channel.call<RunView[]>('work.list', {archived: true}).then(runs => {
      if (current) setArchived({epoch: props.state.epoch, id, run: runs.find(run => run.id === id), loading: false});
    }).catch(error => {
      if (current) {
        setArchived({epoch: props.state.epoch, id, loading: false});
        props.notify(`读取归档工作失败：${errorMessage(error)}`, 'error');
      }
    });
    return () => { current = false; };
  }, [props.channel, props.state.epoch, props.state.platform, id, Boolean(live)]);
  if (live) return {run: live, loading: false};
  if (archived?.epoch === props.state.epoch && archived.id === id) return archived;
  return {loading: id !== 'main' && props.state.platform === 'desktop'};
}
