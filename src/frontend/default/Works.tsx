import {useEffect, useState} from 'react';
import {Activity, CircleCheck, CircleHelp, Plus, Pause} from 'lucide-react';
import type {RunView} from '../../core/types.js';
import {isActive, statusLabels, workModeLabel} from '../conversation/shared.js';
import {perform, type PanelProps} from '../context/shared.js';
import {Tabs, useSwap} from './Motion.js';

export function WorkCenter({props, open, create}: {props: PanelProps; open: (id: string) => void; create: () => void}) {
  const [filter, set] = useState(0);
  const [archive, update] = useState<RunView[]>();
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const {current, motion} = useSwap(filter, (from, to) => to >= from ? 'forward' : 'back');
  useEffect(() => {
    if (filter !== 3) return;
    let live = true;
    fail('');
    props.channel.call<RunView[]>('work.list', {archived: true}).then(list => {
      if (live) update(list);
    }, err => { if (live) fail(String(err)); });
    return () => { live = false; };
  }, [filter, props.channel]);
  const works = props.state.runs.filter(run => run.scope !== 'main' && !run.archived);
  const active = works.filter(run => isActive(run) || run.status === 'paused');
  const completed = works.filter(run => run.status === 'done');
  const list = [works, active, completed, archive ?? []][current];
  const counts = [active.length, works.filter(run => run.pending).length, completed.length];
  return <main className="work-center stagger-wave">
    <div className="wc-hero">
      <div>
        <h1>工作中心</h1>
        <p>查看后台任务、审批和交付结果。</p>
      </div>
      <div className="wc-hero-actions">
        <button type="button" className="button" disabled={busy || !works.some(isActive)} onClick={async () => {
          setBusy(true); await perform(props, 'work.pauseAll', {}, '后台工作已暂停。'); setBusy(false);
        }}><Pause size={15} />暂停全部</button>
        <button type="button" className="button primary" onClick={create}><Plus size={15} />新建后台工作</button>
      </div>
    </div>
    <div className="wc-kpis">{[Activity, CircleHelp, CircleCheck].map((Icon, i) => <div key={i} className="wc-kpi">
      <div className="wc-kpi-meta"><span>{['进行中 / 已暂停', '等待你处理', '已完成交付'][i]}</span><strong className="tabular">{counts[i]}</strong></div>
      <span className={'wc-kpi-ico ' + ['', 'warn', 'ok'][i]}><Icon size={18} /></span>
    </div>)}</div>
    <div className="wc-toolbar"><Tabs label="筛选后台工作" options={['全部', '进行与待审', '已完成', '已归档']} active={filter} choose={set} /></div>
    <div key={current} className={motion}>
      {!list.length && <div className="wc-empty">{current === 3 && (error || !archive) ? error || '正在读取…' : '当前筛选条件下没有后台工作'}</div>}
      {!!list.length && <div className="wc-grid stagger-grid">{list.map(run => {
        const steps = run.work?.steps ?? [], done = steps.filter(step => step.status === 'completed').length;
        return <button type="button" key={run.id} className="wc-card" onClick={() => open(run.id)}>
          <span className="wc-card-head"><strong className="wc-card-title">{run.title}</strong><span className="pill">{statusLabels[run.status]}</span></span>
          <span className="wc-card-goal">{run.work?.summary || run.work?.goal || run.result || run.error}</span>
          {!!steps.length && <span className="wc-progress-row"><span className="mini-bar"><span style={{width: done * 100 / steps.length + '%'}} /></span>{done}/{steps.length} 步骤</span>}
          <span className="wc-card-foot">{run.scope === 'child' ? '子代理' : workModeLabel(run.mode)} · {run.workspace}</span>
        </button>;
      })}</div>}
    </div>
  </main>;
}
