import {dismissDialog} from '../Dialog.js';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Download, FileText, Forward, Paperclip, X } from 'lucide-react';
import type { Attachment, Channel, Snapshot } from '../../core/types.js';
import { imagePreview, invoke, submissionId, type Submission, type Notify, type Upload } from './shared.js';

function AttachmentDialog({label, onClose, children}: {label: string; onClose: () => void; children: (dismiss: () => void) => ReactNode}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    node?.showModal();
    return () => {
      if (node?.open) node.close();
      if (previous?.isConnected && previous.getClientRects().length) previous.focus({preventScroll: true});
    };
  }, []);
  const dismiss = () => dismissDialog(dialog.current, onClose);
  return <dialog ref={dialog} className="conversation-modal" role="dialog" aria-modal="true" aria-label={label}
    onKeyDown={event => {if (event.key === 'Escape') {event.preventDefault(); event.stopPropagation(); dismiss();}}}
    onCancel={event => {event.preventDefault(); dismiss();}}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dismiss();
    }}>{children(dismiss)}</dialog>;
}

export function AttachmentPreview({file, platform, channel, notify, onClose}: {file: Upload; platform: Snapshot['platform']; channel: Channel; notify: Notify; onClose: () => void}) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const textFile = file.mediaType.startsWith('text/') || /\.(txt|md|jsonl?|csv|tsv|log|xml|ya?ml)$/i.test(file.name);
  let preview = '';
  if (textFile && !imagePreview(file.mediaType)) {
    try { preview = new TextDecoder().decode(Uint8Array.from(atob(file.data.slice(0, 96 * 1024)), char => char.charCodeAt(0))); } catch { preview = '无法预览此文件。'; }
  }
  useEffect(() => {
    if (platform === 'android') return;
    try {
      const data = Uint8Array.from(atob(file.data), char => char.charCodeAt(0));
      const next = URL.createObjectURL(new Blob([data], {type: 'application/octet-stream'}));
      setUrl(next);
      return () => URL.revokeObjectURL(next);
    } catch {
      notify('无法准备附件下载。', 'error');
    }
  }, [file, platform, notify]);

  async function exportFile() {
    setBusy(true);
    try {
      const result = await channel.call<{cancelled: boolean}>('attachment.export', file);
      if (!result.cancelled) notify('原件已保存。', 'success');
    } catch (error) { notify(error instanceof Error ? error.message : String(error), 'error'); }
    setBusy(false);
  }

  return <AttachmentDialog label={`附件预览 · ${file.name}`} onClose={onClose}>{dismiss => <>
      <div className="conversation-panel-heading"><h2>{file.name}</h2><button type="button" className="icon-button" onClick={dismiss} aria-label="关闭预览"><X size={18} /></button></div>
      <div className="conversation-preview-body">{imagePreview(file.mediaType)
        ? <img src={`data:${file.mediaType};base64,${file.data}`} alt={file.name} />
        : textFile ? <><pre>{preview}</pre>{file.data.length > 96 * 1024 && <p className="muted">这里显示文件开头，可下载完整原件。</p>}</>
          : <p className="muted">下载原件后可使用相应的应用打开。</p>}</div>
      <div className="actions">{platform === 'android'
        ? <button type="button" className="button" disabled={busy} onClick={() => void exportFile()}><Download size={16} />保存原件</button>
        : <a className="button" href={url || undefined} download={file.name}><Download size={16} />下载原件</a>}</div>
  </>}</AttachmentDialog>;
}

export function AttachmentChip({name, onOpen, onRemove, onTransfer, transferPressed}: {name: string; onOpen: () => void; onRemove?: () => void; onTransfer?: () => void; transferPressed?: boolean}) {
  return <span className="conversation-attachment"><button type="button" onClick={onOpen} title={`预览 ${name}`} aria-label={`预览 ${name}`}><Paperclip size={14} /><span>{name}</span></button>
    {onTransfer && <button type="button" onClick={onTransfer} aria-label={`转交 ${name}`} aria-pressed={transferPressed} title="转交附件"><Forward size={14} /></button>}
    {onRemove && <button type="button" onClick={onRemove} aria-label={`移除 ${name}`}><X size={14} /></button>}</span>;
}

export function Handoff({attachments, state, channel, notify, reload, onClose, onComplete, onNewWork}: {attachments: Attachment[]; state: Snapshot; channel: Channel; notify: Notify; reload: () => Promise<void>; onClose: () => void; onComplete: (id: string) => void; onNewWork?: (attachments: Attachment[]) => void}) {
  const works = state.runs.filter(run => run.scope === 'work' && !run.archived);
  const [target, setTarget] = useState(onNewWork ? '' : works[0]?.id ?? '');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const submission = useRef<Submission>(undefined);
  async function send(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!target && onNewWork) {onNewWork(attachments); return;}
    if (!target) return;
    setBusy(true);
    const attachmentIds = attachments.map(file => file.id);
    const input = {runId: target, text, attachmentIds};
    const result = await invoke(channel, notify, reload, 'input', {...input, requestId: submissionId(submission, input)});
    if (result.ok) {
      submission.current = undefined;
      notify('附件已转交至工作。', 'success');
      onComplete(target);
    }
    setBusy(false);
  }

  return <AttachmentDialog label="转交附件" onClose={onClose}>{dismiss =>
    <form className="conversation-modal-form" onSubmit={event => void send(event)}>
      <div className="conversation-panel-heading"><h2>转交附件</h2><button type="button" className="icon-button" aria-label="关闭" onClick={dismiss}><X size={18} /></button></div>
      <p className="conversation-handoff-files"><FileText size={16} />{attachments.map(file => file.name).join('、')}</p>
      <label className="field"><span>目标工作</span><select value={target} onChange={event => setTarget(event.target.value)}>
        {onNewWork && <option value="">新建工作</option>}
        {!onNewWork && !works.length && <option value="">暂无可转交的工作</option>}
        {works.map(run => <option key={run.id} value={run.id}>{run.title}</option>)}
      </select></label>
      {target && <label className="field"><span>补充要求（可选）</span><textarea rows={3} value={text} onChange={event => setText(event.target.value)} /></label>}
      <div className="actions"><button className="button primary" disabled={busy || (!target && !onNewWork)}>{target ? '转交' : '继续创建工作'}</button><button type="button" className="button" onClick={dismiss}>取消</button></div>
    </form>
  }</AttachmentDialog>;
}
