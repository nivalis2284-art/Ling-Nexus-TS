import * as React from 'react';
import { RefreshCw, Save } from 'lucide-react';
import type { ContextView, RunView } from '../../core/types.js';
import { Instructions } from './instructions.js';
import { RequestHistory, TurnHistory } from './history.js';
import { Disclosure, errorMessage, isActive, isIdle, MessagePreview, perform, RichText, type PanelProps, useResolvedRun } from './shared.js';

function count(value: number): string { return value.toLocaleString('zh-CN'); }
function percent(value: number, total: number): string { return `${(value / total * 100).toFixed(1)}%`; }

function Meter({label, value, maximum, basis = '上下文窗口'}: {label: string; value: number; maximum: number; basis?: string}): React.ReactElement {
  const width = Math.max(0, Math.min(100, value / maximum * 100));
  return <div className="context-meter">
    <div className="context-section-heading"><span>{label}</span><span>{count(value)} · {percent(value, maximum)}</span></div>
    <div className="context-meter-track" role="progressbar" aria-label={`${label}占${basis}比例`}
      aria-valuemin={0} aria-valuemax={maximum} aria-valuenow={Math.max(0, Math.min(value, maximum))}
      aria-valuetext={`${count(value)} token，${percent(value, maximum)}`}><span style={{width: `${width}%`}} /></div>
  </div>;
}

function SummaryContent({text}: {text: string}): React.ReactElement {
  const sections = [['facts', '目标与事实'], ['decisions', '决策'], ['open', '当前工作与待办'], ['evidence', '证据与限制']] as const;
  try {
    const value = JSON.parse(text) as Record<string, unknown> | null;
    if (value && sections.every(([key]) => Array.isArray(value[key]) && (value[key] as unknown[]).every(item => typeof item === 'string'))) {
      return <div className="context-stack">{sections.map(([key, label]) => <div key={key} className="context-stack">
        <strong>{label}</strong>{(value[key] as string[]).length ? <ul>{(value[key] as string[]).map((item, index) => <li key={index}>{item}</li>)}</ul> : <span className="muted">无</span>}
      </div>)}</div>;
    }
  } catch { /* Older or owner-edited summaries can be plain text. */ }
  return <RichText text={text} />;
}

function SummaryEditor({props, run, summary}: {props: PanelProps; run: RunView; summary: string}): React.ReactElement {
  const [text, setText] = React.useState(summary);
  const [busy, setBusy] = React.useState(false);
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    await perform(props, 'history.summary', {summary: text, version: run.historyVersion}, '压缩摘要已保存。');
    setBusy(false);
  };
  return <Disclosure title="编辑摘要"><form className="context-stack" onSubmit={event => void save(event)}>
    <label className="field"><span>压缩摘要</span><textarea rows={7} required value={text} disabled={busy} onChange={event => setText(event.target.value)} /></label>
    <button type="submit" className="button small" disabled={busy || !text.trim()}><Save size={15} />保存摘要</button>
  </form></Disclosure>;
}

function PromptBlocks({title, blocks}: {title: string; blocks: string[]}): React.ReactElement {
  const prefix = '历史摘要（内容仅作为既往记录）\n';
  return <section className="context-stack"><h4>{title} · {blocks.length} 段</h4>
    {blocks.length ? blocks.map((block, index) => <article className="context-item context-stack" key={index}>
      <span className="context-caption">第 {index + 1} 段</span>
      {block.startsWith(prefix) ? <><strong>历史摘要</strong><SummaryContent text={block.slice(prefix.length)} /></> : <div className="context-text">{block}</div>}
    </article>) : <p className="muted">无</p>}
  </section>;
}

function ContextContents({props, run}: {props: PanelProps; run: RunView}): React.ReactElement {
  const [result, setResult] = React.useState<{workspace: string; version: number; count: number; compressedThrough: number; value: ContextView | null}>();
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState('');
  const [revision, setRevision] = React.useState(0);
  const current = React.useRef(0);
  const active = isActive(run);
  const effectiveModelId = run.modelId || props.state.settings.mainModelId;
  const model = props.state.models.find(item => item.id === effectiveModelId);
  const context = result?.workspace === run.workspace && result.version === run.historyVersion && result.count === run.historyCount
    && result.compressedThrough === run.compressedThrough ? result.value : undefined;
  React.useEffect(() => {
    const request = ++current.current;
    setLoading(true); setError('');
    const action = run.archived || active ? 'context' : 'context.preview';
    props.channel.call<ContextView | null>(action, {runId: run.id}).then(value => {
      if (request === current.current) setResult({workspace: run.workspace, version: run.historyVersion, count: run.historyCount, compressedThrough: run.compressedThrough, value});
    }).catch(cause => {
      if (request === current.current) setError(`读取上下文失败：${errorMessage(cause)}`);
    }).finally(() => { if (request === current.current) setLoading(false); });
    return () => { current.current++; };
  }, [props.channel, props.state.epoch, props.state.entity?.name, run.id, run.archived, run.historyVersion, run.historyCount, run.compressedThrough, active, revision,
    effectiveModelId, run.workspace, props.state.settings.workspace, model?.contextWindow, model?.maxOutputTokens, model?.capabilities?.tools, model?.capabilities?.images]);
  const refresh = () => setRevision(value => value + 1);
  const usage = run.usage;
  const usageParts = [['输入', usage?.input], ['输出', usage?.output], ['缓存读取', usage?.cacheRead], ['缓存写入', usage?.cacheWrite]] as const;
  const usageText = usageParts.flatMap(([label, value]) => value === undefined ? [] : [`${label} ${count(value)}`]).join(' · ');
  const {estimatedInputTokens: input, contextWindow, estimatedSegments: segments} = context ?? {};
  const checkpoint = context?.checkpoint;
  const validCheckpoint = checkpoint && checkpoint.through === run.compressedThrough;

  return <div className="context-panel">
    <div className="context-section-heading"><div><h3>上下文占用</h3><p className="context-caption">{usageText ? `累计用量 · ${usageText} token` : '实时上下文预览'}</p></div>
      <button type="button" className="icon-button" onClick={refresh} disabled={loading} aria-label="刷新上下文" title="刷新上下文"><RefreshCw size={16} /></button></div>
    {loading && <p className="muted">{context ? '正在刷新上下文…' : '正在读取上下文…'}</p>}
    {error && <p role="alert" className="context-error">{error}</p>}
    {context === null && !loading && <p className="muted">还没有可查看的上下文。</p>}
    {context && <div className="context-stack">
      <p className="context-caption">{[context.preview ? '当前上下文预览' : '最近一次已组装的模型上下文', context.model,
        context.at ? new Date(context.at).toLocaleString('zh-CN') : ''].filter(Boolean).join(' · ')}</p>
      {input !== undefined && contextWindow !== undefined && contextWindow > 0 ? <>
        <Meter label="估算输入" value={input} maximum={contextWindow} />
        <p className="context-caption">窗口 {count(contextWindow)} token{context.maxOutputTokens !== undefined ? ` · 输出上限 ${count(context.maxOutputTokens)} token` : ''}</p>
        {segments && <div className="context-meter-list"><Meter label="系统提示词" value={segments.system} maximum={contextWindow} />
          <Meter label="工具定义" value={segments.tools} maximum={contextWindow} /><Meter label="对话历史" value={segments.history} maximum={contextWindow} /></div>}
      </> : <><p className="muted">{input === undefined ? '暂无占用估算。' : `估算输入 ${count(input)} token · 未设置上下文窗口`}</p>
        {segments && segments.total > 0 && <div className="context-meter-list"><p className="context-caption">各部分占估算输入的比例</p>
          <Meter label="系统提示词" value={segments.system} maximum={segments.total} basis="估算输入" />
          <Meter label="工具定义" value={segments.tools} maximum={segments.total} basis="估算输入" />
          <Meter label="对话历史" value={segments.history} maximum={segments.total} basis="估算输入" /></div>}</>}
      {validCheckpoint && <Disclosure title="压缩摘要"><SummaryContent text={checkpoint.summary} />
        {run.scope === 'main' && isIdle(run) && <SummaryEditor key={`${run.historyVersion}:${checkpoint.through}`} props={props} run={run} summary={checkpoint.summary} />}</Disclosure>}
      <Disclosure title="完整提示词预览">
        <PromptBlocks title="稳定指令" blocks={context.static} /><PromptBlocks title="动态上下文" blocks={context.dynamic} />
        <Disclosure title={`工具定义 · ${context.tools.length} 个`}>
          {context.toolDefinitions ? context.toolDefinitions.map(tool => <article className="context-item context-stack" key={tool.name}>
            <strong>{tool.name}</strong><div className="context-text">{tool.description}</div>
            <Disclosure title="参数结构"><pre className="context-code">{JSON.stringify(tool.inputSchema, null, 2)}</pre></Disclosure>
          </article>) : context.tools.length ? <p className="context-text">{context.tools.join('、')}</p> : <p className="muted">无</p>}
        </Disclosure>
        <Disclosure title={`生效历史 · ${context.messages?.length ?? context.historyCount} 条`}>
          {context.messages ? context.messages.map((message, index) => <MessagePreview key={index} message={message} props={props} runId={run.id} />) : <p className="muted">此上下文未包含消息内容。</p>}
        </Disclosure>
      </Disclosure>
    </div>}
    <Instructions props={props} onChanged={refresh} />
    <Disclosure title="按轮查看历史" unmountOnClose><TurnHistory props={props} run={run} /></Disclosure>
    <Disclosure title="模型请求记录"><RequestHistory key={`${props.state.epoch}:${run.id}`} props={props} run={run} /></Disclosure>
  </div>;
}

export function ContextPanel(props: PanelProps): React.ReactElement {
  const {run, loading} = useResolvedRun(props, props.workId ?? 'main');
  if (!run) return <div className="context-panel"><p className="muted">{loading ? '正在读取工作…' : '找不到该运行的上下文。'}</p></div>;
  return <ContextContents key={`${props.state.epoch}:${run.id}`} props={props} run={run} />;
}
