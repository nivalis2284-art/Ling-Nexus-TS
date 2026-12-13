import * as React from 'react';
import { Plus, RotateCcw, Save, Trash2 } from 'lucide-react';
import type { InstructionView, OwnerInstruction } from '../../core/instructions.js';
import type { Scope } from '../../core/types.js';
import { Disclosure, errorMessage, type PanelProps } from './shared.js';

const roleLabels: Record<Scope, string> = {main: '主交流', work: '工作', child: '子代理'};
const scopes: Scope[] = ['main', 'work', 'child'];

export function Instructions({ props, onChanged }: {props: PanelProps; onChanged: () => void}): React.ReactElement {
  const [view, setView] = React.useState<InstructionView>();
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');

  const load = React.useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const value = await props.channel.call<InstructionView>('instructions.list');
      setView(value);
      return value;
    } catch (cause) {
      setError(`读取指令失败：${errorMessage(cause)}`);
      return undefined;
    } finally {
      setLoading(false);
    }
  }, [props.channel]);

  React.useEffect(() => { void load(); }, [load, props.state.epoch]);

  const change = async (action: string, input: unknown, message: string): Promise<{success: boolean; view?: InstructionView}> => {
    try {
      await props.channel.call(action, input);
    } catch (cause) {
      props.notify(errorMessage(cause), 'error');
      return {success: false};
    }
    const result = await load();
    onChanged();
    try { await props.reload(); } catch (cause) { props.notify(`操作已完成，刷新失败：${errorMessage(cause)}`, 'error'); }
    if (result) props.notify(message, 'success');
    return {success: true, view: result};
  };

  return <Disclosure title="所有者指令与角色提示词">
    <div className="context-section-heading"><span className="muted">启用的所有者指令按顺序加入上下文。</span>
      <button type="button" className="button small" disabled={loading} onClick={() => void load()}>刷新</button></div>
    {error && <p role="alert" className="context-error">{error}</p>}
    {!view && <p className="muted">{loading ? '正在读取指令…' : '请重试读取指令。'}</p>}
    {view && <div className="context-stack">
      <h4>所有者指令</h4>
      {!view.owner.length && <p className="muted">暂无所有者指令。</p>}
      {view.owner.map((item, index) => <OwnerForm key={item.id} item={item} index={index} change={change} />)}
      <OwnerForm change={change} />
      <h4>角色提示词</h4>
      {scopes.map(scope => <RoleForm key={scope} scope={scope} role={view.roles[scope]} change={change} />)}
    </div>}
  </Disclosure>;
}

type Change = (action: string, input: unknown, message: string) => Promise<{success: boolean; view?: InstructionView}>;

function OwnerForm({item, index = 0, change}: {item?: OwnerInstruction; index?: number; change: Change}): React.ReactElement {
  const [text, setText] = React.useState(item?.text ?? '');
  const [enabled, setEnabled] = React.useState(item?.enabled ?? true);
  const [busy, setBusy] = React.useState(false);
  const saved = React.useRef({text: item?.text ?? '', enabled: item?.enabled ?? true});
  React.useEffect(() => {
    if (!item) return;
    if (text === saved.current.text && enabled === saved.current.enabled) {
      setText(item.text);
      setEnabled(item.enabled);
    }
    saved.current = {text: item.text, enabled: item.enabled};
  }, [item?.text, item?.enabled]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    const result = await change('instructions.save', {...(item ? {id: item.id} : {}), text, enabled}, item ? '指令已保存。' : '指令已添加。');
    if (result.success && !item) { setText(''); setEnabled(true); }
    setBusy(false);
  };
  const remove = async () => {
    if (!item) return;
    setBusy(true);
    await change('instructions.remove', {id: item.id}, '指令已删除。');
    setBusy(false);
  };
  return <form className="context-item context-stack" onSubmit={event => void submit(event)}>
    <strong>{item ? `指令 ${index + 1}` : '添加指令'}</strong>
    <label className="field"><span>指令内容</span><textarea rows={3} required value={text} disabled={busy} onChange={event => setText(event.target.value)} /></label>
    <label className="context-check"><input type="checkbox" checked={enabled} disabled={busy} onChange={event => setEnabled(event.target.checked)} />启用</label>
    <div className="context-actions"><button type="submit" className="button small" disabled={busy || !text.trim()}>
      {item ? <Save size={15} /> : <Plus size={15} />}{item ? '保存' : '添加'}</button>
      {item && <button type="button" className="button small danger" disabled={busy} onClick={() => void remove()} aria-label={`删除指令 ${index + 1}`}><Trash2 size={15} />删除</button>}</div>
  </form>;
}

function RoleForm({scope, role, change}: {scope: Scope; role: InstructionView['roles'][Scope]; change: Change}): React.ReactElement {
  const [text, setText] = React.useState(role.text);
  const [busy, setBusy] = React.useState(false);
  const saved = React.useRef(role.text);
  React.useEffect(() => {
    if (text === saved.current) setText(role.text);
    saved.current = role.text;
  }, [role.text]);
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    const result = await change('instructions.role.save', {scope, text}, `${roleLabels[scope]}角色提示词已保存。`);
    if (result.view) { saved.current = result.view.roles[scope].text; setText(result.view.roles[scope].text); }
    setBusy(false);
  };
  const reset = async () => {
    setBusy(true);
    const result = await change('instructions.role.reset', {scope}, `${roleLabels[scope]}角色提示词已恢复默认。`);
    if (result.view) { saved.current = result.view.roles[scope].text; setText(result.view.roles[scope].text); }
    setBusy(false);
  };
  return <form className="context-item context-stack" onSubmit={event => void save(event)}>
    <div className="context-section-heading"><strong>{roleLabels[scope]}</strong><span className="context-badge">{role.isDefault ? '默认' : '已自定义'}</span></div>
    <label className="field"><span>{roleLabels[scope]}角色提示词</span><textarea rows={7} required value={text} disabled={busy} onChange={event => setText(event.target.value)} /></label>
    <div className="context-actions"><button type="submit" className="button small" disabled={busy || !text.trim()}><Save size={15} />保存</button>
      <button type="button" className="button small" disabled={busy} onClick={() => void reset()}><RotateCcw size={15} />恢复默认</button></div>
  </form>;
}
