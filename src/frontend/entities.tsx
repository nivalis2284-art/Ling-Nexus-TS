import { useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { Asterisk, ChevronDown } from 'lucide-react';
import type { EntityProfile } from '../core/types.js';
import { Collapse } from './Collapse.js';

const colors = [
  ['鸢尾紫', '#7B66EE'], ['雾蓝', '#396EC4'], ['松绿', '#147A57'],
  ['丁香', '#8E69D6'], ['陶粉', '#C45372'], ['琥珀', '#C27816'],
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
  const [personaOpen, setPersonaOpen] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const trimmed = name.trim();
  const length = [...trimmed].length;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || !length || length > 40) return;
    setBusy(true);
    setError('');
    try { await submit({name: trimmed, color, ...(initial ? {} : {persona: persona.trim()})}); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  return <form className="entity-form" onSubmit={event => void save(event)}>
    <div className="entity-preview">
      <EntityBadge name={name} color={color} />
      {preview}
      <div className="entity-live-pill" style={{'--entity-color': color} as CSSProperties} aria-hidden="true">
        <span className="entity-color-dot" />
        <span className="entity-live-name truncate">{trimmed || '未命名伙伴'}</span>
      </div>
    </div>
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
      <div className="entity-color-row">
        {colors.map(([label, value]) => <label key={value} title={label}>
          <input type="radio" name="entity-color" value={value} checked={color === value} onChange={() => setColor(value)} />
          <span className="entity-swatch" style={{backgroundColor: value}} /><span className="sr-only">{label}</span>
        </label>)}
      </div>
    </fieldset>
    {!initial && <div className="entity-persona collapse-group">
      <button type="button" className="entity-persona-toggle" aria-expanded={personaOpen} onClick={() => setPersonaOpen(v => !v)}>
        <span>补充性格或初见约定（可选）</span>
        <ChevronDown size={15} className="chev" />
      </button>
      <Collapse open={personaOpen}>
        <div className="entity-persona-body">
          <textarea className="text-input" disabled={busy} rows={3} aria-label="初见约定" placeholder="例如：称呼方式、回答风格，或你们之间的约定…" value={persona} onChange={event => setPersona(event.target.value)} />
        </div>
      </Collapse>
    </div>}
    {(error || length > 40) && <p className="error-text" role="alert">{length > 40 ? '名称最多 40 个字符。' : error}</p>}
    <div className="actions entity-actions"><button type="submit" className="button primary" disabled={busy || !length || length > 40}>{busy ? '正在保存…' : action}</button></div>
  </form>;
}

export function OnboardingView({create}: {create: (input: Naming) => Promise<void>}) {
  return <main className="entity-onboarding">
    <EntityForm action="开始相处" submit={create} preview={<header><h1>欢迎来到 Nexus</h1><p className="muted">给你的第一位伙伴起个名字。</p></header>} />
  </main>;
}
