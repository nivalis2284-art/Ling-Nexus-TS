import {dismissDialog} from '../Dialog.js';
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Check, ChevronDown, Cpu, X } from 'lucide-react';
import type { Channel, RunView, Snapshot } from '../../core/types.js';
import { invoke, type Notify } from './shared.js';

export interface QuickModelProps {
  channel: Channel;
  state: Snapshot;
  notify: Notify;
  reload: () => Promise<void>;
}

const efforts: Record<string, string> = {
  none: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高',
};

export function ModelSelector({channel, state, notify, reload, run, onSettings}: QuickModelProps & {run?: RunView; onSettings?: () => void}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({});
  const [below, setBelow] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDialogElement>(null);
  const dismiss = () => dismissDialog(panel.current, () => setOpen(false));
  const saving = useRef(false);
  const main = !run || run.scope === 'main';
  const selection = run?.modelId ?? (main ? state.settings.mainModelId : undefined);
  const model = state.models.find(item => item.id === (selection ?? state.settings.mainModelId));
  const effort = run?.modelEffort !== undefined ? run.modelEffort : main && !run?.modelId ? state.settings.mainEffort : undefined;
  const available = [...new Set([...(model?.capabilities?.effort ?? []), ...(model?.effort ? [model.effort] : [])])];

  useLayoutEffect(() => {
    if (!open) return;
    const dialog = panel.current;
    const restore = trigger.current;
    dialog?.showModal();
    return () => {
      if (dialog?.open) dialog.close();
      if (restore?.isConnected && restore.getClientRects().length) restore.focus({preventScroll: true});
    };
  }, [open]);

  function toggle() {
    if (!open && trigger.current) {
      const rect = trigger.current.getBoundingClientRect();
      const composer = document.querySelector<HTMLElement>('.conversation-composer');
      const composerTop = composer?.getBoundingClientRect().top || window.innerHeight - 16;
      const panelW = Math.min(330, window.innerWidth - 32);
      const preferredLeft = rect.right > window.innerWidth / 2 ? rect.right - panelW : rect.left;
      const left = Math.max(16, Math.min(preferredLeft, window.innerWidth - panelW - 16));
      if (rect.top > window.innerHeight / 2) {
        const above = Math.min(rect.top, composerTop);
        setBelow(false);
        setPosition({left, bottom: window.innerHeight - above + 8, top: 'auto', maxHeight: Math.max(80, above - 24)});
      } else {
        const top = rect.bottom + 8;
        setBelow(true);
        setPosition({left, top, bottom: 'auto', maxHeight: Math.max(80, composerTop - top - 8)});
      }
    }
    setOpen(!open);
  }

  async function save(modelId: string, nextEffort?: string | null, closeAfter = false) {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    const result = await invoke(channel, notify, reload, main ? 'conversation.model' : 'run.model', {runId: run?.id, modelId, effort: nextEffort});
    setBusy(false);
    saving.current = false;
    if (result.ok && closeAfter) dismiss();
  }

  return <div className="conversation-model">
    <button ref={trigger} type="button" className="conversation-model-trigger" aria-expanded={open} aria-label="选择模型和思考强度" onClick={toggle}>
      <Cpu size={15} /><span>{model?.label || model?.model || '选择模型'}</span>
      {available.length > 0 && <span className="conversation-model-effort">{effort === null ? '接口决定' : effort ? efforts[effort] ?? effort : '默认'}</span>}
      <ChevronDown size={14} className="chev" />
    </button>
    {open && <dialog ref={panel} className={'conversation-popover conversation-model-panel' + (below ? ' is-below' : '')} style={position} aria-label="模型和思考强度" aria-modal="true"
      onKeyDown={event => {if (event.key === 'Escape') {event.preventDefault(); event.stopPropagation(); dismiss();}}}
      onCancel={event => {event.preventDefault(); dismiss();}}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dismiss();
      }}><div className="conversation-model-panel-inner">
        <div className="conversation-panel-heading"><strong>模型</strong><button className="icon-button" type="button" aria-label="关闭" onClick={() => dismiss()}><X size={16} /></button></div>
        <div className="conversation-model-list">
          {!main && <button type="button" className="conversation-option" aria-pressed={!selection} disabled={busy || run?.archived} onClick={() => void save('', undefined, true)}>
            <span>默认模型</span>{!selection && <Check size={15} />}
          </button>}
          {state.models.map(item => <button type="button" className="conversation-option" key={item.id} aria-pressed={item.id === selection} disabled={busy || run?.archived} onClick={() => void save(item.id, undefined, true)}>
            <span>{item.label || item.model}<small>{state.providers.find(provider => provider.id === item.providerId)?.name}</small></span>
            {item.id === selection && <Check size={15} />}
          </button>)}
          {!state.models.length && <div><p className="muted">请先在设置中添加模型。</p>{onSettings && <button type="button" className="button" onClick={() => {dismiss(); onSettings();}}>前往设置</button>}</div>}
        </div>
        {available.length > 0 && <div className="conversation-efforts">
          <strong>思考强度</strong>
          <div>
            <button type="button" aria-pressed={effort === undefined} disabled={busy} onClick={() => void save(selection ?? '', undefined)}>{model?.effort ? `默认 · ${efforts[model.effort] ?? model.effort}` : '默认'}</button>
            {model?.effort && <button type="button" aria-pressed={effort === null} disabled={busy} onClick={() => void save(selection ?? '', null)}>接口决定</button>}
            {available.map(value => <button type="button" key={value} aria-pressed={effort === value} disabled={busy} onClick={() => void save(selection ?? '', value)}>{efforts[value] ?? value}</button>)}
          </div>
        </div>}
    </div></dialog>}
  </div>;
}

export function QuickModel(props: QuickModelProps) {
  return <ModelSelector {...props} run={props.state.runs.find(run => run.scope === 'main')} />;
}
