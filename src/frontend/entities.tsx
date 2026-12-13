import { useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { Asterisk, ChevronDown } from 'lucide-react';
import type { EntityProfile } from '../core/types.js';

const colors = [
  ['松绿', '#5e8275'], ['雾蓝', '#657d9e'], ['丁香', '#817095'],
  ['陶粉', '#a36e79'], ['琥珀', '#96794e'], ['石灰', '#747e88'],
] as const;

type Naming = {name: string; color: string; persona?: string};

export function EntityBadge({name, color}: {name: string; color?: string}) {
  const initial = [...name.trim()][0];
  return <span className="entity-badge" aria-hidden="true" style={{'--entity-color': color ?? colors[0][1]} as CSSProperties}>
    {initial || <Asterisk size="1em" />}
  </span>;
}

export function EntityTrigger({entity, onClick}: {entity: EntityProfile; onClick: () => void}) {
  return <button type="button" className="entity-trigger project-trigger" aria-label={'切换个体，当前为 ' + entity.name} aria-haspopup="dialog" onClick={onClick}>
    <EntityBadge {...entity} /><strong className="truncate">{entity.name}</strong><ChevronDown size={15} />
  </button>;
}

export function EntityForm({initial, action, submit, preview}: {
  initial?: EntityProfile; action: string; submit: (input: Naming) => Promise<void>; preview?: ReactNode;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [color, setColor] = useState<string>(initial?.color ?? colors[0][1]);
  const [persona, setPersona] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const length = [...name.trim()].length;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || !length || length > 40) return;
    setBusy(true);
    setError('');
    try { await submit({name: name.trim(), color, ...(initial ? {} : {persona: persona.trim()})}); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  return <form className="entity-form" onSubmit={event => void save(event)}>
    <div className="entity-preview"><EntityBadge name={name} color={color} />{preview}</div>
    <label className="field"><span>个体名称</span>
      <input disabled={busy} value={name} required autoFocus placeholder="例如：灵" onChange={event => setName(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && event.keyCode !== 229 && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }} />
    </label>
    <fieldset className="entity-colors" disabled={busy}><legend>标识色</legend>
      {colors.map(([label, value]) => <label key={value} title={label}>
        <input type="radio" name="entity-color" value={value} checked={color === value} onChange={() => setColor(value)} />
        <span style={{backgroundColor: value}} /><span className="sr-only">{label}</span>
      </label>)}
    </fieldset>
    {!initial && <details className="entity-persona">
      <summary>补充性格或初见约定（可选）</summary>
      <textarea className="text-input" disabled={busy} rows={3} aria-label="初见约定" value={persona} onChange={event => setPersona(event.target.value)} />
    </details>}
    {(error || length > 40) && <p className="error-text" role="alert">{length > 40 ? '名称最多 40 个字符。' : error}</p>}
    <div className="actions entity-actions"><button type="submit" className="button primary" disabled={busy || !length || length > 40}>{busy ? '正在保存…' : action}</button></div>
  </form>;
}

export function OnboardingView({create}: {create: (input: Naming) => Promise<void>}) {
  return <main className="entity-onboarding">
    <EntityForm action="开始相处" submit={create} preview={<header><h1>欢迎来到 Nexus</h1><p className="muted">给你的第一位伙伴起个名字。</p></header>} />
  </main>;
}
