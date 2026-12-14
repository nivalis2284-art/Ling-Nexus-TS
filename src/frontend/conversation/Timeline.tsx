import { useState, type ComponentType } from 'react';
import { CheckCircle2, ChevronDown, FileCode2, FilePenLine, FileSearch, Globe, HelpCircle, Play, Search, Terminal, Wrench, XCircle } from 'lucide-react';
import type { Channel, FileDiff, RequestView, RunView } from '../../core/types.js';
import type { ToolCall, ToolResult } from '../../model/types.js';
import { Collapse } from '../Collapse.js';
import { invoke, pretty, toolLabel, usePresence, type Notify } from './shared.js';

type Result = ToolResult;

function describe(name: string, args: Record<string, unknown>): {label: string; Icon: ComponentType<{size?: number}>} {
  const paths = name === 'apply_patch' && Array.isArray(args.files)
    ? args.files.flatMap(file => typeof file?.path === 'string' ? [file.path] : []) : [];
  const target = paths.length ? paths.slice(0, 3).join('、') + (paths.length > 3 ? ` 等 ${paths.length} 个文件` : '')
    : [args.path, args.command, args.query, args.pattern, args.url, args.id, name === 'ask_owner' ? args.question : undefined]
      .find(value => typeof value === 'string' && value.trim());
  const icons: Record<string, ComponentType<{size?: number}>> = {
    read: FileSearch, write: FilePenLine, edit: FilePenLine, apply_patch: FilePenLine,
    shell: Terminal, glob: Search, grep: Search, web_search: Globe, web_read: Globe, skill_read: FileCode2, ask_owner: HelpCircle,
  };
  return {label: [toolLabel(name), target].filter(Boolean).join(' '), Icon: Object.hasOwn(icons, name) ? icons[name] : Wrench};
}

export function ToolTimeline({calls, results, channel, runId}: {calls: ToolCall[]; results: Result[]; channel: Channel; runId: string}) {
  const matched = new Set(calls.map(call => call.id));
  return <div className="conversation-timeline">
    {calls.map(call => <ToolStep key={call.id} call={call} result={results.find(item => item.id === call.id)} channel={channel} runId={runId} />)}
    {results.filter(result => !matched.has(result.id)).map(result => <ToolStep key={result.id} call={{id: result.id, name: '工具结果', args: {}}} result={result} channel={channel} runId={runId} />)}
  </div>;
}

function ToolStep({call, result, channel, runId}: {call: ToolCall; result?: Result; channel: Channel; runId: string}) {
  const [open, setOpen] = useState(false);
  const body = usePresence(open, 320);
  const {label, Icon} = describe(call.name, call.args);
  const approval = result?.approval;
  const approvalLabel = approval && {completed: '审批后执行完成', failed: '审批后执行失败', expired: '批准已失效',
    declined: '审批已拒绝', cancelled: '审批已取消', unknown: '审批后结果未知'}[approval.status];
  const unknown = result?.outcome === 'unknown' || approval?.status === 'unknown';
  const approvalFailed = approval && ['failed', 'expired', 'declined', 'cancelled'].includes(approval.status);
  const started = call.name === 'shell' && call.args.background === true && result && !result.error && !unknown && !approvalFailed;
  return <div className="conversation-tool">
    <button type="button" className="conversation-tool-toggle" aria-label={[label, unknown && '结果未知', approvalLabel].filter(Boolean).join(' · ')} aria-expanded={open} onClick={() => setOpen(!open)}>
      <Icon size={15} /><span>{label}</span>
      {(approvalLabel || unknown) && <span className="conversation-meta">{approvalLabel || '结果未知'}</span>}
      {result && (unknown ? <HelpCircle size={14} /> : result.error || approvalFailed ? <XCircle size={14} /> : started ? <Play size={14} aria-label="后台进程已启动" /> : <CheckCircle2 size={14} />)}<ChevronDown size={14} className="chev" />
    </button>
    {body.mounted && <div className={'accordion-body' + (body.shown ? ' open' : '')}><div className="accordion-inner"><div className="conversation-tool-body">
      {approval && <div>审批编号：{approval.id}{Boolean(approval.superseded?.length) && <div>已替代的审批：{approval.superseded!.join('、')}</div>}</div>}
      {result && <><strong>{unknown ? '结果未知' : result.error ? '执行失败' : started ? '启动结果' : '结果'}</strong><pre>{result.content}</pre>
        {result.output && <PagedOutput channel={channel} runId={runId} id={result.output.id} type="tool" />}
        {['shell', 'process_wait'].includes(call.name) && <CommandLog channel={channel} runId={runId} result={result.content} />}</>}
      <strong>参数</strong><pre>{pretty(call.args)}</pre>
    </div></div></div>}
  </div>;
}

function CommandLog({channel, runId, result}: {channel: Channel; runId: string; result: string}) {
  let id: string | undefined;
  try {
    const value = JSON.parse(result) as {log?: unknown} | null;
    if (typeof value?.log === 'string') id = value.log;
  } catch { /* Plain tool results have no full log. */ }
  return id ? <div className="conversation-command-log"><PagedOutput channel={channel} runId={runId} id={id} type="process" /></div> : null;
}

export function PagedOutput({channel, runId, id, type}: {channel: Channel; runId: string; id: string; type: 'tool' | 'process'}) {
  const [page, setPage] = useState<{output?: string; text?: string; nextOffset: number; more: boolean;
    status?: 'running' | 'exited' | 'stopped' | 'timed_out' | 'failed' | 'unknown'; exitCode?: number | null; signal?: string | null; error?: string; logTruncated?: boolean}>();
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = async (position: number) => {
    setBusy(true);
    setError('');
    try {
      setPage(await channel.call<NonNullable<typeof page>>(type === 'tool' ? 'tool.output' : 'process.output', {runId, id, offset: position}));
      setOffset(position);
    } catch (cause) {setError(cause instanceof Error ? cause.message : String(cause));}
    finally {setBusy(false);}
  };
  return <div className="conversation-paged-output">
    {!page && <div className="conversation-output-actions">
      <button type="button" className="button small" disabled={busy} onClick={() => void load(0)}>{type === 'tool' ? '读取工具原文' : '读取完整日志'}</button>
    </div>}
    <Collapse open={Boolean(page)} innerClassName="collapse-pad">
      {page && <>
        {page.status && <div className="conversation-meta">
          {{running: '运行中', exited: page.exitCode === 0 ? '已退出' : '执行失败', stopped: '已停止', timed_out: '执行超时', failed: '执行失败', unknown: '退出状态未知'}[page.status]}
          {page.exitCode != null && ' · 退出码 ' + page.exitCode}{page.signal && ' · ' + page.signal}
        </div>}
        {page.logTruncated && <p className="conversation-meta">日志达到存储上限，仅保留前段。</p>}
        {page.error && <p role="alert" className="conversation-output-error">{page.error}</p>}
        <pre>{page.output ?? page.text}</pre>
        <div className="conversation-output-actions">
          <button type="button" className="button small" disabled={busy} onClick={() => void load(offset)}>刷新当前页</button>
          {page.more && <button type="button" className="button small" disabled={busy} onClick={() => void load(page.nextOffset)}>下一页</button>}
        </div>
      </>}
    </Collapse>
    {error && <p role="alert" className="conversation-output-error">{error}</p>}
  </div>;
}

export function FileDiffs({files}: {files: FileDiff[]}) {
  return <div className="conversation-file-diffs">{files.map(file => <section key={file.path}>
    <strong>{file.path}</strong>
    {file.after === null && <p className="conversation-meta">将删除此文件</p>}
    {file.after === '' && !file.afterBinary && (file.before || file.beforeBinary || file.beforeUnavailable) &&
      <p className="conversation-meta">将清空此文件</p>}
    {file.beforeUnavailable && <p className="conversation-meta">原文件超过预览和撤销快照上限。</p>}
    {file.beforeBinary && <p className="conversation-meta">原文件为非 UTF-8 内容。</p>}
    {file.afterBinary ? <p className="conversation-meta">将恢复原始非 UTF-8 内容。</p>
      : <TextDiff before={file.before ?? undefined} after={file.after} filesTruncated={file.truncated} />}
  </section>)}</div>;
}

function Diff({request}: {request: RequestView}) {
  const {args} = request;
  if (request.writePreview?.files) return <FileDiffs files={request.writePreview.files} />;
  if (request.name === 'edit' && typeof args.oldText === 'string' && typeof args.newText === 'string') {
    return <TextDiff before={args.oldText} after={args.newText} />;
  }
  if (request.name === 'write' && typeof args.content === 'string') {
    return <TextDiff before={request.writePreview?.text} after={args.content} previewTruncated={request.writePreview?.truncated} />;
  }
  const diff = typeof args.diff === 'string' ? args.diff : typeof args.patch === 'string' ? args.patch : undefined;
  return diff ? <div className="conversation-diff" aria-label="修改预览">{diff.split('\n').map((line, index) => <div className={line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : ''} key={index}>{line}</div>)}</div> : null;
}

type DiffLine = {kind: 'same' | 'removed' | 'added'; text: string};

function diffLines(before: string[], after: string[], maxEdits: number): DiffLine[] | undefined {
  const paths = new Map<number, number>([[1, 0]]);
  const trace: Map<number, number>[] = [];
  for (let edits = 0; edits <= Math.min(before.length + after.length, maxEdits); edits++) {
    trace.push(new Map(paths));
    for (let diagonal = -edits; diagonal <= edits; diagonal += 2) {
      const down = diagonal === -edits || (diagonal !== edits && (paths.get(diagonal - 1) ?? -Infinity) < (paths.get(diagonal + 1) ?? -Infinity));
      let x = down ? paths.get(diagonal + 1) ?? 0 : (paths.get(diagonal - 1) ?? 0) + 1;
      let y = x - diagonal;
      while (x < before.length && y < after.length && before[x] === after[y]) {x++; y++;}
      paths.set(diagonal, x);
      if (x < before.length || y < after.length) continue;

      const result: DiffLine[] = [];
      x = before.length;
      y = after.length;
      for (let depth = trace.length - 1; depth >= 0; depth--) {
        const previous = trace[depth];
        const currentDiagonal = x - y;
        const cameDown = currentDiagonal === -depth || (currentDiagonal !== depth && (previous.get(currentDiagonal - 1) ?? -Infinity) < (previous.get(currentDiagonal + 1) ?? -Infinity));
        const previousDiagonal = currentDiagonal + (cameDown ? 1 : -1);
        const previousX = previous.get(previousDiagonal) ?? 0;
        const previousY = previousX - previousDiagonal;
        while (x > previousX && y > previousY) {result.push({kind: 'same', text: before[--x]}); y--;}
        if (depth > 0) {
          if (cameDown) result.push({kind: 'added', text: after[--y]});
          else result.push({kind: 'removed', text: before[--x]});
        }
      }
      return result.reverse();
    }
  }
  return undefined;
}

function TextDiff({before, after, previewTruncated = false, filesTruncated = false}: {
  before?: string; after: string | null; previewTruncated?: boolean; filesTruncated?: boolean;
}) {
  const [full, setFull] = useState(false);
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const oldLines = lines(before ?? '');
  const newLines = lines(after ?? '');
  if (previewTruncated && oldLines.length && !oldLines.at(-1)!.endsWith('\n')) oldLines.pop();
  let diff = before === undefined ? newLines.map(text => ({kind: 'added' as const, text})) : diffLines(oldLines, newLines, 512);
  const comparisonClipped = !diff;
  if (!diff) {
    if (full) diff = [...oldLines.map(text => ({kind: 'removed' as const, text})), ...newLines.map(text => ({kind: 'added' as const, text}))];
    else {
      let firstChange = 0;
      while (firstChange < oldLines.length && oldLines[firstChange] === newLines[firstChange]) firstChange++;
      const context: DiffLine[] = oldLines.slice(Math.max(0, firstChange - 2), firstChange).map(text => ({kind: 'same', text}));
      diff = [...context, ...diffLines(oldLines.slice(firstChange, firstChange + 120), newLines.slice(firstChange, firstChange + 120), 240)!];
    }
  }
  if (previewTruncated && !full && !comparisonClipped) {
    while (diff.at(-1)?.kind === 'added') diff.pop();
  }

  const visible = new Set<number>();
  diff.forEach((line, index) => {
    if (line.kind !== 'same') {
      for (let context = Math.max(0, index - 2); context <= Math.min(diff!.length - 1, index + 2); context++) visible.add(context);
    }
  });
  const rows: {kind: DiffLine['kind'] | 'omitted'; text: string}[] = [];
  let omitted = 0;
  diff.forEach((line, index) => {
    if (!full && !visible.has(index)) {omitted++; return;}
    if (omitted) {rows.push({kind: 'omitted', text: `… 省略 ${omitted} 行未更改内容`}); omitted = 0;}
    rows.push(line);
  });
  if (omitted && rows.length) rows.push({kind: 'omitted', text: `… 省略 ${omitted} 行未更改内容`});
  const lineLimit = 160;
  return <div>
    {before === undefined && after !== null && <p className="conversation-meta">写入后的内容</p>}
    {previewTruncated && <p className="conversation-meta">原文件预览已截断，后续差异可能不完整。</p>}
    {filesTruncated && <p className="conversation-meta">文件内容预览已截断。</p>}
    {comparisonClipped && <p className="conversation-meta">{full ? '差异较多，完整显示修改前后的内容。' : '差异较多，仅比较首处变化后的各 120 行。'}</p>}
    {(rows.length > 0 || after !== null) && <div className="conversation-diff" aria-label={before === undefined ? '写入内容预览' : '修改预览'}>
      {(full ? rows : rows.slice(0, lineLimit)).map((line, index) => {
        const content = line.text.replace(/\r?\n$/, '');
        const clipped = !full && content.length > 400;
        const ending = line.kind !== 'omitted' && line.text && !line.text.endsWith('\n') ? '（文件末尾无换行）' : '';
        return <div className={line.kind} key={index}>{line.kind === 'removed' ? '− ' : line.kind === 'added' ? '+ ' : line.kind === 'same' ? '  ' : ''}{clipped ? `${content.slice(0, 400)}…（本行省略 ${content.length - 400} 字）` : content}{ending}</div>;
      })}
      {!rows.length && <div>{previewTruncated ? '已读取的完整行没有变化' : oldLines.length || newLines.length ? '内容没有变化' : '空文件'}</div>}
    </div>}
    {!full && rows.length > lineLimit && <p className="conversation-meta">仅显示前 {lineLimit} 行差异，还有 {rows.length - lineLimit} 行未显示。</p>}
    {(full || comparisonClipped || rows.length > lineLimit || rows.some(line => line.kind === 'omitted' || line.text.length > 400)) &&
      <button type="button" className="button small" onClick={() => setFull(!full)}>{full ? '收起完整 Diff' : '展开完整 Diff'}</button>}
  </div>;
}

export function PendingCard({channel, run, notify, reload}: {channel: Channel; run: RunView; notify: Notify; reload: () => Promise<void>}) {
  const request = run.pending!;
  const [expanded, setExpanded] = useState(false);
  const paramsBody = usePresence(expanded, 300);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const {label, Icon} = describe(request.name, request.args);
  const title = request.kind === 'approval' ? '需要你的批准' : '需要你的回答';

  async function decide(action: string, input: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    const result = await invoke(channel, notify, reload, action, {runId: run.id, id: request.id, ...input});
    if (result.ok) setValue('');
    setBusy(false);
  }

  return <section className="conversation-pending card swap-enter-fade" aria-label={title}>
    <div className="conversation-pending-heading"><Icon size={18} /><div><strong>{title}</strong>{request.kind !== 'question' && <p>{label}</p>}</div></div>
    <p className="conversation-meta">{run.title} · 工作区 {request.workspace}</p>
    {request.kind === 'approval' && <>{request.reason && <p>重新审批原因：{request.reason}</p>}<Diff request={request} />
      {request.canRemember !== false && <div className="conversation-remember-scope conversation-meta">
        <strong>记住的范围</strong>
        <span>仅限当前会话中此工作（{run.title}）存在期间，工作区：{request.workspace}。权限规则或模式变更、宿主重启后失效。</span>
        {request.rememberScope?.kind === 'directories' ? <span>相同工具的目录：{request.rememberScope.directories.map((directory, index) => <span key={index}>{index > 0 && '、'}<code>{directory || '工作区根目录（空路径）'}</code></span>)}</span>
          : request.rememberScope?.kind === 'shell' ? <><span>命令前缀（按词匹配）：<code>{JSON.stringify(request.rememberScope.prefix)}</code></span><span>执行目录：<code>{request.rememberScope.cwd}</code></span></>
            : request.rememberScope?.kind === 'exact' ? <span>仅相同工具和完全相同的参数。</span> : <span>记住范围未提供，暂不能记住。</span>}
      </div>}
      <div className="actions">
        <button className="button primary" type="button" disabled={busy} onClick={() => void decide('approval', {allow: true})}>批准本次</button>
        {request.canRemember !== false && <button className="button" type="button" disabled={busy || !request.rememberScope} onClick={() => void decide('approval', {allow: true, remember: true})}>记住范围并批准</button>}
        <button className="button" type="button" disabled={busy} onClick={() => void decide('approval', {allow: false})}>拒绝</button>
      </div>
    </>}
    {request.kind === 'question' && <form onSubmit={event => {event.preventDefault(); if (value.trim()) void decide('question', {answer: value.trim()});}}>
      {typeof request.args.question === 'string' && <p>{request.args.question}</p>}
      <label className="field"><span>你的回答</span><textarea value={value} onChange={event => setValue(event.target.value)} rows={3} /></label>
      <div className="actions"><button className="button primary" disabled={busy || !value.trim()}>发送回答</button></div>
    </form>}
    <button className="conversation-secondary" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}><HelpCircle size={14} />查看技术参数 <ChevronDown size={14} className="chev" /></button>
    {paramsBody.mounted && <div className={'accordion-body' + (paramsBody.shown ? ' open' : '')}><div className="accordion-inner"><pre className="conversation-parameters">{pretty(request.args)}</pre></div></div>}
  </section>;
}
