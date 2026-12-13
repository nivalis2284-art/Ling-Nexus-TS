import {useImperativeHandle} from 'react';
import {confirmAction} from '../confirm.js';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent, type SyntheticEvent } from 'react';
import { ArrowUp, AtSign, Command, File, Plus, Slash, Square } from 'lucide-react';
import type { Channel, RunView, Snapshot } from '../../core/types.js';
import { ATTACHMENT_COUNT, ATTACHMENT_SIZE, ATTACHMENT_TOTAL, decodedSize } from '../../core/input.js';
import { PluginCard } from '../PluginCard.js';
import { AttachmentChip } from './Attachments.js';
import { ModelSelector } from './QuickModel.js';
import { invoke, isActive, submissionId, usePresence, type Submission, type Notify, type Upload } from './shared.js';

export type Draft = {text: string; uploads: Upload[]};
type Skill = {id: string; name: string; description: string; source: string};
type Shortcut = {kind: 'skill' | 'file'; start: number; end: number; query: string};
type Lookup<T> = {key: string; options: T[]; error?: string};
type FileSearch = {files: string[]; truncated: boolean; skipped: number};

function shortcutAt(text: string, caret: number, fileSearch: boolean): Shortcut | undefined {
  const prefix = text.slice(0, caret);
  const file = fileSearch ? /(?:^|[\s([{（【《，、：])@([^\s@]*)$/.exec(prefix) : null;
  if (file) return {kind: 'file', start: caret - file[1].length - 1, end: caret, query: file[1]};
  const token = /\S*$/.exec(prefix)?.[0] ?? '';
  if (/^[\w+.-]+:\/\//.test(token)) return undefined;
  const skill = /\/([^\s/@]*)$/.exec(token);
  if (skill && !token.endsWith('//')) return {kind: 'skill', start: caret - skill[1].length - 1, end: caret, query: skill[1]};
}

export function readUpload(file: File): Promise<Upload> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error(`无法读取附件 ${file.name}`));
    reader.onload = () => {
      if (typeof reader.result !== 'string') { reject(new Error(`无法读取附件 ${file.name}`)); return; }
      resolve({name: file.name, mediaType: file.type || 'application/octet-stream', data: reader.result.slice(reader.result.indexOf(',') + 1)});
    };
    reader.readAsDataURL(file);
  });
}

export function Composer({starter,channel, state, run, notify, reload, initial, saveDraft, onPreview, onSettings, onSent}: {
  starter?: React.Ref<(text:string)=>void>;
  channel: Channel; state: Snapshot; run?: RunView; notify: Notify; reload: () => Promise<void>;
  initial: Draft; saveDraft: (draft: Draft) => void; onPreview: (file: Upload) => void;
  onSettings?: () => void;
  onSent?: () => void;
}) {
  const [draft, setDraftState] = useState(initial);
  const initialText = useRef(initial.text).current;
  const draftRef = useRef(draft);
  const [busy, setBusy] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [reading, setReading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [shortcut, setShortcut] = useState<Shortcut>();
  const [skills, setSkills] = useState<Lookup<Skill>>();
  const [files, setFiles] = useState<Lookup<string> & Partial<Omit<FileSearch, 'files'>>>();
  const [selected, setSelected] = useState<string>();
  const shortcutsId = useId();
  const optionsRef = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const chooser = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const submission = useRef<Submission>(undefined);
  const pendingFiles = useRef(false);
  const composing = useRef(false);
  const runId = run?.id ?? 'main';
  const desktop = state.platform === 'desktop';
  const lookupScope = `${state.epoch}:${run?.workspace ?? state.settings.workspace}`;
  const kind = shortcut?.kind;
  const fileQuery = shortcut?.kind === 'file' ? shortcut.query.slice(0, 200) : '';
  const fileKey = `${lookupScope}:${runId}:${fileQuery}`;
  const [card, setCard] = useState<{name: string; value: unknown}>();
  const commands = runId === 'main' ? (state.plugins ?? []).flatMap(({manifest, enabled, available}) =>
    enabled && available ? (manifest.commands ?? []).map(command => ({...command, id: manifest.id, plugin: manifest.name,
      readOnly: manifest.actions?.find(item => item.name === command.action)?.readOnly})) : []) : [];
  const command = commands.find(entry => entry.name === /^\/([^\s]+)/.exec(draft.text)?.[1]);
  const needsModel = !command && !run?.modelId && !state.settings.mainModelId;
  const isRunning = Boolean(run && isActive(run));
  const activeTurnId = isRunning ? run?.turnId : undefined;
  const readyToSend = Boolean(draft.text.trim() || draft.uploads.length);
  const stop = () => invoke(channel, notify, reload, 'run.control', {runId, action: 'stop'});

  async function resume() {
    if (!run?.canResume || resuming) return;
    if (run.uncertainOutcome && !await confirmAction('上次工具操作的结果未知。请先核实它是否已产生影响。确认已经核实并继续吗？')) return;
    setResuming(true);
    await invoke(channel, notify, reload, 'run.control', {runId, action: 'resume', ...(run.uncertainOutcome ? {acknowledgeUnknown: true} : {})});
    setResuming(false);
  }

  function updateDraft(next: Draft) {
    draftRef.current = next;
    saveDraft(next);
    setDraftState(next);
    if (textarea.current && textarea.current.value !== next.text) textarea.current.value = next.text;
  }

  useLayoutEffect(() => {
    const el = textarea.current;
    if (!el) return;
    if (!draft.text) {
      el.style.height = '48px';
      return;
    }
    el.style.height = '48px';
    el.style.height = `${Math.min(192, Math.max(48, el.scrollHeight))}px`;
  }, [draft.text]);

  useEffect(() => {
    if (kind !== 'skill') return;
    const controller = new AbortController();
    const {signal} = controller;
    setSkills(undefined);
    void channel.call<Skill[]>('skills.list', undefined, signal).then(options => {
      if (!signal.aborted) setSkills({key: lookupScope, options});
    }).catch(error => {
      if (!signal.aborted) setSkills({key: lookupScope, options: [], error: error instanceof Error ? error.message : String(error)});
    });
    return () => controller.abort();
  }, [channel, kind, lookupScope]);

  useEffect(() => {
    if (kind !== 'file') return;
    const controller = new AbortController();
    const {signal} = controller;
    setFiles(undefined);
    const timer = setTimeout(() => {
      void channel.call<FileSearch>('workspace.files', {runId, query: fileQuery}, signal).then(({files, truncated, skipped}) => {
        if (!signal.aborted) setFiles({key: fileKey, options: files, truncated, skipped});
      }).catch(error => {
        if (!signal.aborted) setFiles({key: fileKey, options: [], error: error instanceof Error ? error.message : String(error)});
      });
    }, fileQuery ? 110 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [channel, fileKey, fileQuery, kind, runId]);

  function closeShortcut() {
    setShortcut(undefined);
    setSelected(undefined);
  }

  useEffect(() => {
    if (!kind) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && event.target !== textarea.current && !optionsRef.current?.contains(event.target)) {
        setShortcut(undefined);
        setSelected(undefined);
      }
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [kind]);

  function updateShortcut(text: string, caret: number) {
    setSelected(undefined);
    if (shortcut && shortcut.start < caret && text[shortcut.start] === (shortcut.kind === 'file' ? '@' : '/')) {
      const query = text.slice(shortcut.start + 1, caret);
      if (!(shortcut.kind === 'file' ? /[\s@]/ : /[\s/@]/).test(query)) {
        setShortcut({...shortcut, end: caret, query});
        return;
      }
    }
    setShortcut(shortcutAt(text, caret, desktop));
  }

  function placeCaret(control: HTMLTextAreaElement | null, caret: number) {
    control?.focus({preventScroll: true});
    control?.setSelectionRange(caret, caret);
  }

  function movedCaret(event: SyntheticEvent<HTMLTextAreaElement>) {
    const control = event.currentTarget;
    if (!composing.current && shortcut && (control.selectionStart !== control.selectionEnd || control.selectionEnd !== shortcut.end)) closeShortcut();
  }

  useImperativeHandle(starter, () => (text: string) => {
    const current = draftRef.current;
    updateDraft({...current, text: current.text ? current.text + '\n' + text : text});
    textarea.current?.focus();
  });

  function openShortcut(kind: Shortcut['kind']) {
    const control = textarea.current;
    const start = control?.selectionStart ?? draftRef.current.text.length;
    const end = control?.selectionEnd ?? start;
    const marker = kind === 'skill' ? '/' : '@';
    const before = draftRef.current.text.slice(0, start);
    const separator = kind === 'file' && before && !/\s$/.test(before) ? ' ' : '';
    const next = `${before}${separator}${marker}${draftRef.current.text.slice(end)}`;
    const markerAt = start + separator.length;
    updateDraft({...draftRef.current, text: next});
    placeCaret(control, markerAt + 1);
    setShortcut({kind, start: markerAt, end: markerAt + 1, query: ''});
    setSelected(undefined);
  }

  function replaceShortcut(value: string) {
    if (!shortcut) return;
    const next = `${draftRef.current.text.slice(0, shortcut.start)}${value}${draftRef.current.text.slice(shortcut.end)}`;
    updateDraft({...draftRef.current, text: next});
    closeShortcut();
    const caret = shortcut.start + value.length;
    placeCaret(textarea.current, caret);
  }

  async function add(files: File[]) {
    if (!files.length) return;
    if (pendingFiles.current) {notify('附件正在读取，请稍候。', 'error'); return;}
    const current = draftRef.current.uploads;
    if (current.length + files.length > ATTACHMENT_COUNT) {notify(`每条消息最多添加 ${ATTACHMENT_COUNT} 个附件。`, 'error'); return;}
    if (files.some(file => file.size > ATTACHMENT_SIZE) || files.reduce((sum, file) => sum + file.size, current.reduce((sum, item) => sum + decodedSize(item.data), 0)) > ATTACHMENT_TOTAL) {
      notify(`单个附件最大 ${ATTACHMENT_SIZE / 1024 ** 2} MiB，每条消息共 ${ATTACHMENT_TOTAL / 1024 ** 2} MiB。`, 'error'); return;
    }
    pendingFiles.current = true;
    setReading(true);
    try {
      const added = await Promise.all(files.map(readUpload));
      updateDraft({...draftRef.current, uploads: [...draftRef.current.uploads, ...added]});
    } catch (error) {notify(error instanceof Error ? error.message : String(error), 'error');}
    pendingFiles.current = false;
    setReading(false);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const focused = document.activeElement;
    const snapshot = draftRef.current;
    if (sending.current || needsModel || pendingFiles.current || (!snapshot.text.trim() && !snapshot.uploads.length)) return;
    if (command && snapshot.uploads.length) {notify('插件指令仅接受文本，请先移除附件。', 'error'); return;}
    if (command && !command.readOnly && !await confirmAction(`运行 ${command.plugin} 的 /${command.name}？此动作可能修改数据。`)) return;
    sending.current = true;
    setBusy(true);
    closeShortcut();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const steer = Boolean(activeTurnId && submitter instanceof HTMLButtonElement && submitter.value === 'steer');
    const input = {runId, text: snapshot.text, ...(snapshot.uploads.length ? {attachments: snapshot.uploads} : {}),
      ...(activeTurnId ? steer ? {delivery: 'steer', expectedTurnId: activeTurnId} : {delivery: 'after_turn'} : {})};
    const result = command
      ? await invoke(channel, notify, reload, 'plugin.action', {id: command.id, action: command.action,
        args: {text: snapshot.text.slice(command.name.length + 1).trim()}})
      : await invoke(channel, notify, reload, 'input', {...input, requestId: submissionId(submission, input)}, onSent);
    if (result.ok) {
      if (command) setCard({name: command.plugin + ' · /' + command.name, value: result.value});
      submission.current = undefined;
      const currentText = textarea.current?.value ?? draftRef.current.text;
      updateDraft({text: !composing.current && currentText === snapshot.text ? '' : currentText, uploads: draftRef.current.uploads.filter(file => !snapshot.uploads.includes(file))});
    }
    sending.current = false;
    setBusy(false);
    if (document.activeElement === focused && focused instanceof HTMLButtonElement && focused.form === form) textarea.current?.focus({preventScroll: true});
  }

  const currentSkills = skills?.key === lookupScope ? skills : undefined;
  const currentFiles = files?.key === fileKey ? files : undefined;
  const options = kind === 'skill' ? (currentSkills?.options ?? []).filter(skill =>
    `${skill.name} ${skill.description} ${skill.id}`.toLowerCase().includes(shortcut?.query.toLowerCase() ?? ''))
    .map(skill => ({id: skill.id, name: skill.name, description: skill.description, reference: `请使用技能 ${skill.name}（${skill.id}） `}))
    : (currentFiles?.options ?? []).map(file => ({id: file, name: file.split('/').at(-1) || file,
      description: file.includes('/') ? file : '', reference: `@${/\s/.test(file) ? JSON.stringify(file) : file} `}));
  if (kind === 'skill' && shortcut?.start === 0) {
    options.unshift(...commands.filter(entry => entry.name.startsWith(shortcut.query.toLowerCase()))
      .map(entry => ({id: 'command:' + entry.name, name: '/' + entry.name, description: entry.plugin + ' · ' + entry.description,
        reference: '/' + entry.name + ' '})));
  }
  const activeOption = options.findIndex(option => option.id === selected);
  const lookup = kind === 'skill' ? currentSkills : currentFiles;
  const loadingLabel = kind === 'skill' ? '正在读取技能…' : '正在查找工作区文件…';
  const emptyLabel = kind === 'skill' ? '没有找到匹配的技能。' : '没有找到匹配的文件。';

  useEffect(() => {
    if (activeOption >= 0) document.getElementById(`${shortcutsId}-${activeOption}`)?.scrollIntoView({block: 'nearest'});
  }, [activeOption, shortcutsId]);

  function keydown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (shortcut) {
      if (event.key === 'Escape') {event.preventDefault(); event.stopPropagation(); closeShortcut(); return;}
      const atEnd = event.currentTarget.selectionStart === shortcut.end && event.currentTarget.selectionEnd === shortcut.end;
      if (atEnd && options.length > 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
          !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        const next = event.key === 'ArrowDown' ? (activeOption + 1) % options.length
          : activeOption > 0 ? activeOption - 1 : options.length - 1;
        setSelected(options[next].id);
        return;
      }
      if (atEnd && activeOption !== -1 && (event.key === 'Enter' || event.key === 'Tab') &&
          !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        replaceShortcut(options[activeOption].reference);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') closeShortcut();
    }
    if (event.key === 'Enter' && !event.shiftKey && ((state.settings.enterToSend ?? state.platform === 'desktop') || event.ctrlKey || event.metaKey)) {
      event.preventDefault(); event.currentTarget.form?.requestSubmit();
    }
  }

  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.files);
    if (files.length) { event.preventDefault(); void add(files); }
  }
  function drop(event: DragEvent<HTMLFormElement>) {
    setDragging(false);
    const files = Array.from(event.dataTransfer.files);
    if (files.length) {event.preventDefault(); void add(files);}
  }

  const shortcutPresence = usePresence(Boolean(shortcut), 200);
  const lastShortcut = useRef<{kind: Shortcut['kind']; options: typeof options; lookup: typeof lookup; currentFiles: typeof currentFiles; loadingLabel: string; emptyLabel: string; hasCommands: boolean} | undefined>(undefined);
  if (shortcut && kind) {
    lastShortcut.current = {kind, options, lookup, currentFiles, loadingLabel, emptyLabel, hasCommands: commands.length > 0};
  }
  const shownShortcut = shortcutPresence.mounted ? lastShortcut.current : undefined;
  const cardPresence = usePresence(Boolean(card), 220);
  const lastCard = useRef(card);
  if (card) lastCard.current = card;
  const shownCard = cardPresence.mounted ? lastCard.current : undefined;

  return <form className={`conversation-composer${dragging ? ' is-dragging' : ''}`} onSubmit={event => void submit(event)} onDragOver={event => {if (event.dataTransfer.types.includes('Files')) {event.preventDefault(); setDragging(true);}}} onDragLeave={event => {if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);}} onDrop={drop}>
    {shownCard && <div className={'plugin-result' + (cardPresence.shown ? ' is-shown' : ' is-leaving')} role="status">
      <div className="settings-row settings-between"><strong>{shownCard.name}</strong>
        <button className="button small" type="button" onClick={() => setCard(undefined)}>关闭卡片</button></div>
      <PluginCard value={shownCard.value} />
    </div>}
    {shownShortcut && <div ref={optionsRef} className={'conversation-shortcuts' + (shortcutPresence.shown ? ' is-shown' : ' is-leaving')} id={shortcutsId} role="listbox" aria-busy={!shownShortcut.lookup} aria-label={shownShortcut.kind === 'skill' ? '选择技能' : '工作区文件'}>
      <div className="conversation-shortcut-title">{shownShortcut.kind === 'skill' ? shownShortcut.hasCommands ? '插件指令与技能' : '技能' : '工作区文件'}</div>
      {shownShortcut.options.map((option, index) => <button type="button" id={`${shortcutsId}-${index}`} role="option" tabIndex={-1} aria-selected={activeOption === index} key={option.id} onMouseDown={event => event.preventDefault()} onClick={() => replaceShortcut(option.reference)}>
        {shownShortcut.kind === 'skill' ? <Command size={15} /> : <File size={15} />}<span>{option.name}{option.description && <small>{option.description}</small>}</span>
      </button>)}
      {!shownShortcut.options.length && <p className="muted" role="status">{shownShortcut.lookup ? shownShortcut.lookup.error || shownShortcut.emptyLabel : shownShortcut.loadingLabel}</p>}
      {shownShortcut.kind === 'file' && shownShortcut.currentFiles && (shownShortcut.currentFiles.truncated || Boolean(shownShortcut.currentFiles.skipped)) &&
        <p className="muted" role="status">{[
          shownShortcut.currentFiles.truncated && '仅显示部分结果，可缩小搜索范围。',
          shownShortcut.currentFiles.skipped && `搜索跳过了 ${shownShortcut.currentFiles.skipped} 项。`,
        ].filter(Boolean).join(' ')}</p>}
    </div>}
    <textarea ref={textarea} defaultValue={initialText} rows={1} placeholder={run?.scope === 'work' ? '补充这项工作的要求…' : `给 ${state.entity?.name ?? 'Nexus'} 发消息…`} aria-label={run?.scope === 'work' ? '工作消息' : '消息'}
      aria-controls={shortcut ? shortcutsId : undefined} aria-activedescendant={activeOption < 0 ? undefined : `${shortcutsId}-${activeOption}`}
      onChange={event => {
        const {value: text, selectionStart, selectionEnd} = event.target;
        updateDraft({...draftRef.current, text});
        if (!composing.current && selectionStart === selectionEnd) updateShortcut(text, selectionStart);
      }}
      onSelect={movedCaret} onClick={movedCaret} onKeyUp={movedCaret}
      onBlur={event => { if (!(event.relatedTarget instanceof Node) || !optionsRef.current?.contains(event.relatedTarget)) closeShortcut(); }}
      onCompositionStart={() => {composing.current = true; setSelected(undefined);}}
      onCompositionEnd={event => {
        composing.current = false;
        const {value: text, selectionStart} = event.currentTarget;
        updateDraft({...draftRef.current, text});
        updateShortcut(text, selectionStart);
      }}
      onKeyDown={keydown} onPaste={paste} />
    {draft.uploads.length > 0 && <div className="conversation-attachments">{draft.uploads.map((file, index) => <AttachmentChip key={`${file.name}-${index}`} name={file.name} onOpen={() => onPreview(file)} onRemove={() => updateDraft({...draftRef.current, uploads: draftRef.current.uploads.filter(item => item !== file)})} />)}</div>}
    <div className="conversation-composer-bar"><input ref={chooser} type="file" multiple hidden onChange={event => {void add(Array.from(event.target.files ?? [])); event.target.value = '';}} />
      <button className="icon-button" type="button" title="添加附件" aria-label="添加附件" onClick={() => chooser.current?.click()}><Plus size={19} /></button>
      <button className="icon-button" type="button" title="/ 选择技能" aria-label="选择技能" onClick={() => openShortcut('skill')}><Slash size={17} /></button>
      {desktop && <button className="icon-button" type="button" title="@ 引用工作区文件" aria-label="引用工作区文件" onClick={() => openShortcut('file')}><AtSign size={17} /></button>}
      <ModelSelector channel={channel} state={state} notify={notify} reload={reload} run={run} onSettings={onSettings} />
      <span className="conversation-grow" />
      {run?.canResume && <button className="button small" type="button" disabled={resuming} onClick={() => void resume()}>{run.scope === 'main' ? '继续交流' : '继续工作'}</button>}
      {activeTurnId && !command && <div className="conversation-delivery" aria-label="消息发送方式">
        <button className="button small primary" type="submit" value="after_turn" disabled={busy || reading || needsModel || run?.archived || !readyToSend}>本轮结束后发送</button>
        <button className="button small" type="submit" value="steer" disabled={busy || reading || needsModel || run?.archived || !readyToSend}>调整当前任务</button>
      </div>}
      {isRunning && <button className="conversation-send is-stop" type="button" aria-label="停止" title="停止" onClick={() => void stop()}><Square size={14} fill="currentColor" /></button>}
      {(!isRunning || !activeTurnId || command) && (!isRunning || readyToSend) && <button className="conversation-send" type="submit" aria-label={run?.scope === 'work' && run.status === 'done' ? '开启新一轮' : '发送'} title={needsModel ? '请先选择模型' : reading ? '正在读取附件' : '发送'} disabled={busy || reading || needsModel || run?.archived || !readyToSend}><ArrowUp size={19} /></button>}
    </div>
  </form>;
}
