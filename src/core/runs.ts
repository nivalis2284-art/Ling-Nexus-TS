import { GatewayError, type Message, type ModelProfile, type TokenUsage, type ToolDefinition } from '../model/index.js';
import type { LoopPolicies } from './policies.js';
import type {HistoryChange} from './history-links.js';
import type { ModelRequestMeta } from './model-history.js';
import type { PluginHook } from '../plugins/index.js';
import { assemble, assertGenerationInput, clipTools, estimate, estimateSegments, previewAssembly, type Assembly, type CompactionTask, type Checkpoint } from './context.js';
import { findHistoryAttachment, historyCount, historyPage, historyPrefix, historyRows, historyTurns, orphanAttachments, readHistory, removeHistoryRows, undoPrefix, viewMessage, HistoryEditor, type HistoryTurn, type HistoryUndo } from './history.js';
import { choice, errorText, nonempty, object, string, type StoredAttachment } from './input.js';
import { ApprovalBaselineChanged, decidePermission, stricter, permissionFingerprint, permissionMatches, rememberedScope } from './permission.js';
import { applyEffort } from './providers.js';
import { get, list, row, Serial, type Storage } from './storage.js';
import { changeSummaryKey, fileChangeKey, fileChangeSummaries, saveFileChanges, type FileChangeRecord } from './file-changes.js';
import { inheritToolOutput, readToolOutput, saveToolOutput, toolOutputPrefix, toolOutputPreviewSize } from './tool-output.js';
import type { Attachment, ChannelEvent, ContextView, FileChange, History, HistoryPage, InputDelivery, RequestView, RunView, Scope, Settings, Source, Status, Tool, ToolContext, WorkEvent, WorkProgress } from './types.js';

type Assistant = Extract<History, {role: 'assistant'}>;
type Results = Extract<Message, {role: 'tool'}>['results'];
type ApprovalStatus = NonNullable<Results[number]['approval']>['status'];
type Phase = 'prepared' | 'approval' | 'approved' | 'question' | 'executing';
interface Pending {
  args?: Record<string, unknown>;
  approvalPolicy?: Tool['approvalPolicy'];
  id: string; phase: Phase; at: number; readOnly: boolean; writePreview?: RequestView['writePreview']; targets?: string[];
  revision?: string | null; approvalWorkspace?: string; remember?: string; approvalReason?: string; superseded?: string[];
}
interface Batch { assistant: Assistant; results: Results; current?: Pending; recorded?: boolean }
interface RunState {
  id: string; scope: Scope; title: string; workspace: string; created: number; status: Status;
  mode?: RunView['mode']; parentId?: string; modelId?: string; modelEffort?: string | null; error?: string;
  checkpoint?: Checkpoint; context?: ContextView; turnStart?: number; turnId?: string; steps: number; inbox: History[];
  batch?: Batch; waitingFor?: string; result?: string; work?: WorkProgress; pausedBy?: string;
  historyCount: number; historyVersion?: number; undo?: HistoryUndo; regenerating?: boolean;
  archived?: boolean; directories?: string[]; usage?: TokenUsage; interruptedOutput?: RunView['interruptedOutput'];
  uncertainOutcome?: boolean;
}

interface Session {
  state: RunState;
  recent: History[];
  stream: string;
  thinkingStream?: string;
  retryAt?: number;
}

type ModelInput = Parameters<import('../model/index.js').ModelGateway['generate']>[2];
type HookInput = {historyRange?: {start: number; end: number; compressedThrough: number}; runId: string; scope: Scope; workspace: string; source?: Source; text: string; messages: unknown[]; directories?: string[]};
type PermissionTarget = Awaited<ReturnType<NonNullable<RunServices['permissionTarget']>>>;
const terminal = new Set<Status>(['idle', 'done', 'cancelled', 'failed']);
const childCanReport = (state: RunState) => ['paused', 'cancelled', 'failed', 'done'].includes(state.status);
const ownerInput = (message: History) => message.role === 'user' && (!message.source || message.source.kind === 'owner');
const currentInput = (message: History) => message.delivery !== 'after_turn';
const hasSteering = (state: RunState) => state.inbox.some(message => message.delivery === 'steer');
const activeTurn = (state: RunState) => !state.archived && ['queued', 'running', 'approval', 'question', 'waiting'].includes(state.status)
  ? state.turnId : undefined;
const canResume = (state: RunState) => !state.archived && ['paused', 'cancelled', 'failed'].includes(state.status)
  && (state.turnStart !== undefined || Boolean(state.inbox.length || state.batch || state.waitingFor));
const historyPreview = 30;
const runKey = (id: string) => `run:${id}`;
export const attachmentKey = (id: string) => `attachment:${id}`;
const chunkSize = 256 * 1024;

export function attachmentRows(file: StoredAttachment): [string, string][] {
  const {data, ...metadata} = file;
  const key = attachmentKey(file.id);
  const chunks = Math.ceil(data.length / chunkSize);
  return [row(key, {...metadata, chunks}), ...Array.from({length: chunks}, (_, part): [string, string] =>
    [`${key}:${String(part).padStart(3, '0')}`, data.slice(part * chunkSize, (part + 1) * chunkSize)])];
}

export function makeSource(kind: Source['kind'], channelId: string, reference?: string): Source {
  return {kind, channelId, reference, at: Date.now()};
}

function serializeResult(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value ?? null);
}

function approvalTargets(target: PermissionTarget): string[] | undefined {
  const paths = target?.targets ?? (target?.target ? [target.target] : undefined);
  return paths?.map(path => target?.ignorePathCase ? path.toLowerCase() : path).sort();
}

function approvalReceipt(request: Pending | undefined, status: ApprovalStatus): Results[number]['approval'] {
  if (!request) return undefined;
  const presented = request.approvalWorkspace !== undefined || request.phase === 'approval' || request.phase === 'approved';
  const id = presented ? request.id : request.superseded?.at(-1);
  if (!id) return undefined;
  const superseded = presented ? request.superseded : request.superseded?.slice(0, -1);
  return {id, status: presented ? status : 'expired', ...(superseded?.length ? {superseded} : {})};
}

function unknownEffect(state: RunState, detail?: string): string | undefined {
  const current = state.batch?.current;
  if (current?.phase !== 'executing' || current.readOnly) return undefined;
  const call = state.batch!.assistant.calls[state.batch!.results.length];
  const location = current.targets?.length ? `，目标 ${current.targets.join('、')}` : '';
  return `工具「${call.name}」已中断，结果未知（工作区 ${state.workspace}${location}）。${detail ? `${detail}。` : ''}请核验实际影响后再继续。`;
}

export interface RunServices {
  settings(): Settings;
  policies?: LoopPolicies;
  compact?(task: CompactionTask, runId: string, signal: AbortSignal): Promise<Assembly>;
  stepBudget?: number;
  confirmResumeAfterRestart?: boolean;
  tools(run: {id: string; scope: Scope; workspace: string}): Tool[];
  profile(id?: string): ModelProfile;
  generate(profile: ModelProfile, input: ModelInput, meta: Omit<ModelRequestMeta, 'model' | 'protocol'>): Promise<Extract<Message, {role: 'assistant'}>>;
  prompt(payload: HookInput, tools: Tool[], signal: AbortSignal, preview?: boolean): Promise<{static: string[]; dynamic: string[]}>;
  editHistory?(change: HistoryChange, commit: (extra: [string, string | null][]) => Promise<void>): Promise<void>;
  hook(name: PluginHook, payload: HookInput & Record<string, unknown>, signal: AbortSignal): Promise<void>;
  change(type: ChannelEvent['type'], runId?: string, text?: string): void;
  stopProcesses?(runId: string): Promise<void>;
  removeProcessLogs?(runId: string): Promise<void>;
  workspaceKey?(workspace: string): Promise<string>;
  undoFileChanges?(workspace: string, changes: FileChange[], ctx: ToolContext, preview: boolean): Promise<RequestView['writePreview']>;
  permissionTarget?(workspace: string, tool: string, args: Record<string, unknown>, definition?: Pick<Tool, 'permissionTarget' | 'workspacePaths'>): Promise<{target?: string; targets?: string[]; ignorePathCase?: boolean} | undefined>;
  touch?(workspace: string, tool: Tool, args: Record<string, unknown>, signal: AbortSignal):
    Promise<string[]>;
  workspaceRules?(workspace: string, directories: string[], signal: AbortSignal): Promise<string[]>;
}

function totalUsage(previous: TokenUsage | undefined, next: TokenUsage | undefined): TokenUsage | undefined {
  if (!previous || !next) return previous ?? next;
  const merged = {...previous};
  for (const field of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    if (next[field] !== undefined) merged[field] = (previous[field] ?? 0) + next[field];
  }
  return merged;
}

export async function stopActiveRuns(runs: readonly Pick<RunView, 'id' | 'status'>[], stop: (id: string) => Promise<unknown>): Promise<void> {
  const failures: unknown[] = [];
  for (const run of runs) {
    if (terminal.has(run.status) || run.status === 'paused') continue;
    try { await stop(run.id); }
    catch (error) { failures.push(error); }
  }
  if (failures.length) throw failures[0];
}

export class Runs {
  private readonly sessions = new Map<string, Session>();
  private readonly active = new Map<string, AbortController>();
  private readonly writes = new Map<string, Promise<void>>();
  private readonly executing = new Set<Promise<void>>();
  private readonly modelRequests = new Map<string, number>();
  private readonly rememberedPermissions = new Map<string, Set<string>>();
  private permissionSession = crypto.randomUUID();
  private closed = false;
  private keepMainIdle = false;

  constructor(private readonly store: Storage, private readonly serial: Serial, private readonly services: RunServices) {}

  async load(workspace: string, name?: string, availableModel?: (id: string) => boolean): Promise<void> {
    const states = await list<RunState>(this.store, 'run:');
    if (!states.some(state => state.id === 'main')) {
      states.unshift({id: 'main', scope: 'main', title: name ?? '灵', workspace, created: Date.now(), status: 'idle', steps: 0, inbox: [], historyCount: 0});
      await this.store.set([row(runKey('main'), states[0])]);
    }
    for (const state of states.sort((a, b) => a.scope === 'main' ? -1 : b.scope === 'main' ? 1 : a.created - b.created)) {
      if (state.id === 'main' && name !== undefined) state.title = name;
      if (state.modelId && availableModel && !availableModel(state.modelId)) {
        state.modelId = undefined;
        state.modelEffort = undefined;
      }
      state.historyCount ??= await historyCount(this.store, state.id);
      state.inbox = (state.inbox ?? []).map(message => ownerInput(message) && !message.queuedId
        ? {...message, queuedId: crypto.randomUUID()} : message);
      state.steps ??= 0;
      if (!state.turnId && (state.turnStart !== undefined || state.batch?.recorded)) state.turnId = crypto.randomUUID();
      const legacy = state as RunState & {parked?: {batch: Batch}; [key: string]: unknown};
      const interrupted: History[] = [];
      if (legacy.parked?.batch) interrupted.push(...this.completeBatch(legacy.parked.batch, '上次运行已中断。'));
      for (const key of ['parked', 'compaction', 'overflow', 'repeatedFailure', 'interrupt', 'answeringWhileWaiting',
        'childReports', 'reportTurn', 'wakeTurn', 'reportedRequests']) delete legacy[key];
      const unknown = unknownEffect(state);
      if (state.batch && (!state.batch.recorded || state.batch.current?.phase === 'executing')) {
        interrupted.push(...this.completeBatch(state.batch, '上次运行已中断。', unknown));
        state.batch = undefined;
        if (state.status === 'approval' || state.status === 'question') state.status = 'queued';
      }
      const wasRunning = state.status === 'running' || (state.status as string) === 'recovery';
      if (unknown) {
        state.status = 'paused';
        state.uncertainOutcome = true;
        state.error = unknown;
      } else if (wasRunning || (state.status === 'queued' && this.services.confirmResumeAfterRestart)) {
        state.status = this.services.confirmResumeAfterRestart ? 'paused' : 'queued';
        state.error = this.services.confirmResumeAfterRestart ? '上次运行已中断，可以继续。' : undefined;
        if (wasRunning && !interrupted.length) interrupted.push({role: 'event',
          text: this.services.confirmResumeAfterRestart ? '上次运行已中断，已暂停。' : '上次运行已中断，正在继续。'});
      }
      const recent = state.scope === 'main' ? await this.read(state.id, Math.max(0, state.historyCount - historyPreview), state.historyCount) : [];
      const run: Session = {state, recent, stream: ''};
      this.sessions.set(state.id, run);
      if (interrupted.length) await this.commit(run, {}, interrupted);
      else await this.store.set([row(runKey(state.id), state)]);
    }
    await this.wakeParents();
  }

  async renameMain(title: string, entries: [string, string][]): Promise<void> {
    await this.commit(this.get('main'), {title}, [], entries);
  }

  hasPending(): boolean {
    return [...this.sessions.values()].some(({state}) => !terminal.has(state.status) && state.status !== 'paused');
  }

  views(): RunView[] { return [...this.sessions.values()].filter(run => !run.state.archived).map(run => this.view(run)); }

  workViews(archived: boolean): RunView[] {
    return [...this.sessions.values()].filter(run => run.state.scope !== 'main' && Boolean(run.state.archived) === archived).map(run => this.view(run));
  }

  view(run: Session): RunView {
    const {id, scope, title, workspace, status, created, parentId, modelId, modelEffort, error, waitingFor, batch, historyCount, checkpoint, usage, archived, work, result} = run.state;
    const current = batch?.current;
    const call = batch?.assistant.calls[batch.results.length];
    const pending: RequestView | undefined = call && current && (current.phase === 'approval' || current.phase === 'question')
      ? {id: current.id, kind: current.phase, name: call.name, args: current.args ?? call.args, scope, workspace: current.approvalWorkspace ?? workspace, at: current.at,
        canRemember: current.phase === 'approval', writePreview: current.writePreview, reason: current.approvalReason,
        rememberScope: current.phase === 'approval' ? rememberedScope({tool: call.name, args: current.args ?? call.args, targets: current.targets, approvalPolicy: current.approvalPolicy}) : undefined} : undefined;
    const approvedTool = call && current?.approvalWorkspace && (current.phase === 'approved' || current.phase === 'executing')
      ? {id: current.id, name: call.name, phase: current.phase} : undefined;
    const historyStart = historyCount - run.recent.length;
    return {id, turnId: activeTurn(run.state), scope, title, workspace, status, created, parentId, modelId, modelEffort, error, waitingFor, usage, archived, work, result,
      historyStart, historyCount, historyVersion: run.state.historyVersion ?? 0, compressedThrough: checkpoint?.through ?? 0,
      canUndo: Boolean(run.state.undo) && this.canEdit(run), history: run.recent.map((message, index) => viewMessage(message, historyStart + index)),
      inbox: run.state.inbox.map(message => ({...viewMessage(message), id: message.queuedId, delivery: message.delivery})),
      stream: run.stream, thinkingStream: run.thinkingStream, pending, approvedTool,
      canResume: canResume(run.state), uncertainOutcome: run.state.uncertainOutcome,
      interruptedOutput: run.state.interruptedOutput, retryAt: run.retryAt, mode: run.state.mode,
      activeTool: current?.phase === 'executing' ? call?.name : undefined};
  }

  private read(id: string, start: number, end: number): Promise<History[]> { return readHistory(this.store, historyPrefix(id), start, end); }

  async history(id: string, before: number | undefined, limit: number): Promise<HistoryPage> {
    const {historyCount, historyVersion} = this.get(id).state;
    return historyPage(this.store, id, historyCount, historyVersion ?? 0, before, limit);
  }
  async turns(id: string, before?: number): Promise<{turns: HistoryTurn[]; version: number; next?: number}> {
    const {historyCount, historyVersion} = this.get(id).state;
    return historyTurns(this.store, id, historyCount, historyVersion ?? 0, before);
  }

  get(id: string): Session {
    const run = this.sessions.get(id);
    if (!run) throw new Error(`找不到运行 ${id}`);
    return run;
  }

  context(id: string): ContextView | undefined {
    const {context, checkpoint, historyCount} = this.get(id).state;
    return context ? {...context, checkpoint: checkpoint ?? context.checkpoint} : (checkpoint ? {static: [], dynamic: [], tools: [], historyCount, checkpoint} : undefined);
  }

  async contextPreview(id: string, signal: AbortSignal): Promise<ContextView> {
    const {state, payload, history} = await this.serial.run(async () => {
      const run = this.get(id);
      const state = run.state;
      const history = await this.read(id, state.checkpoint?.through ?? 0, state.historyCount);
      const ready = state.inbox.filter(currentInput);
      const next = state.turnStart === undefined && state.inbox[0]?.delivery === 'after_turn' ? state.inbox.slice(0, 1) : ready;
      const payload = await this.hookInput(run, Math.max(state.turnStart ?? (next.length ? state.historyCount : state.historyCount - 16), 0), next);
      return {state, payload, history: [...history, ...next]};
    });
    const step = await this.stepView(state, payload, history, signal, true);
    const model = (state.modelId ?? this.services.settings().mainModelId)
      ? await this.route(state, step.input, signal, false, true) : undefined;
    const {available, tools} = this.definitions(state, model);
    const prompt = await this.promptFor(state, step.input, available, signal, true);
    const assembled = await this.finishAssembly(state, previewAssembly(prompt, step.history, step.previous), model, tools, signal, true);
    return {...this.contextDetails(assembled, assembled.hydrated, tools, state.checkpoint, model), preview: true};
  }

  private definitions(state: RunState, model?: ModelProfile) {
    const available = model?.capabilities?.tools === false ? [] : this.tools(state);
    const tools = available.map(({name, description, inputSchema}) => ({name, description, inputSchema}));
    return {available, tools};
  }

  private async stepView(state: RunState, input: HookInput, history: History[], signal: AbortSignal, preview = false) {
    signal.throwIfAborted();
    const previous = state.checkpoint;
    const raw = history.findLast(item => item.role === 'user' || item.role === 'event') ?? previous?.activeInputs?.at(-1);
    if (!raw || raw.role !== 'user' || !this.services.policies) return {input, history, previous};
    const modelId = state.modelId ?? this.services.settings().mainModelId;
    const model = modelId ? this.services.profile(modelId) : undefined;
    const {text} = await this.services.policies.text('input.transform',
      {runId: state.id, scope: state.scope, text: raw.text}, signal, preview, model);
    if (text === raw.text) return {input, history, previous};
    const transformed = {...raw, text};
    const messages = [...input.messages];
    const index = messages.findLastIndex(item => (item as {role: string}).role === 'user');
    const excerpt = text.slice(0, 8_000);
    const entry = {role: 'user', text: excerpt, content: excerpt, source: raw.source};
    if (index >= 0) messages[index] = entry;
    else messages.push(entry);
    return {input: {...input, source: raw.source, text: excerpt, messages},
      history: history.map(item => item === raw ? transformed : item),
      previous: previous?.activeInputs ? {...previous, activeInputs: previous.activeInputs.map(item => item === raw ? transformed : item)} : previous,
      raw, transformed};
  }

  private async route(state: RunState, input: HookInput, signal: AbortSignal, force: boolean, preview = false) {
    const profile = this.services.profile(state.modelId);
    const effort = state.modelEffort !== undefined ? state.modelEffort
      : state.scope === 'main' && !state.modelId ? this.services.settings().mainEffort : undefined;
    const base = applyEffort(profile, effort === null || effort === profile.effort || (effort && profile.capabilities?.effort?.includes(effort)) ? effort : undefined);
    return this.services.policies?.route({runId: state.id, scope: state.scope, profile: base, text: input.text, force}, signal, preview) ?? base;
  }

  private async finishAssembly(state: RunState, assembly: Assembly, model: ModelProfile | undefined, tools: ToolDefinition[],
    signal: AbortSignal, preview: boolean, rejectedEstimate?: number) {
    const value = {...assembly, hydrated: assembly.hydrated ?? await this.hydrate(assembly.messages, model)};
    const final = await this.services.policies?.assemble({runId: state.id, scope: state.scope, value, model, tools, preview, rejectedEstimate}, signal) ?? value;
    signal.throwIfAborted();
    if (!preview) {
      assertGenerationInput(final.messages);
      if (model && estimate(final.context, tools, final.hydrated, model.capabilities?.images !== false) > model.contextWindow - model.maxOutputTokens) {
        throw new Error('最终模型输入超出可用上下文');
      }
    }
    return final;
  }

  currentWorkspace(): string { return this.get('main').state.workspace; }

  async workspace(workspace: string, entries: [string, string | null][]): Promise<void> {
    const main = this.get('main');
    if (main.state.workspace === workspace) { await this.store.set(entries); return; }
    if (main.state.status !== 'paused' && (this.active.has('main') || !terminal.has(main.state.status))) { throw new Error('请先暂停当前交流，再切换工作区'); }
    await this.commit(main, {workspace, directories: undefined, context: undefined}, [], entries);
    this.rememberedPermissions.delete('main');
  }

  clearRememberedApprovals(): void {
    this.permissionSession = crypto.randomUUID();
    this.rememberedPermissions.clear();
  }

  async input(id: string, text: string, source: Source, files: StoredAttachment[] = [], extra: [string, string | null][] = [],
    transferred: Attachment[] = [], {delivery, expectedTurnId}: {delivery?: InputDelivery; expectedTurnId?: string} = {}): Promise<void> {
    const run = this.get(id);
    if (run.state.archived) throw new Error('该工作已归档');
    if (delivery === 'steer' && (!expectedTurnId || expectedTurnId !== activeTurn(run.state) || source.kind !== 'owner')) {
      throw new Error('当前回合已经结束或切换，请刷新后再调整任务。');
    }
    const originals = files.map(({data: _data, ...file}) => file);
    const message = {...this.message(text, source, [...originals, ...transferred]), delivery};
    const fields: Partial<RunState> = {inbox: [...run.state.inbox, message], undo: undefined};
    const immediate = delivery !== 'after_turn';
    const pending = immediate && source.kind === 'owner' && (run.state.status === 'approval' || run.state.status === 'question') ? run.state.batch : undefined;
    if (pending) Object.assign(fields, {batch: undefined, status: 'queued', waitingFor: undefined, error: undefined});
    else if (!run.state.uncertainOutcome && (terminal.has(run.state.status) && (immediate || run.state.turnStart === undefined)
        || immediate && run.state.status === 'waiting')) {
      Object.assign(fields, {status: 'queued', waitingFor: undefined, error: undefined});
      if (run.state.turnStart === undefined) fields.steps = 0;
    }
    const write = (rows: [string, string | null][]) => this.commit(run, fields, pending ? this.completeBatch(pending, '收到新的所有者输入，此操作已中断。') : [],
      [...extra, ...files.flatMap(attachmentRows), ...this.clearUndo(run), ...rows]);
    if (run.state.undo && id === 'main' && this.services.editHistory) {
      await this.services.editHistory({discard: true, cuts: []}, write);
    } else await write([]);
  }

  async removeQueued(id: string, queuedId: string): Promise<void> {
    const run = this.get(id);
    const inbox = run.state.inbox.filter(message => message.queuedId !== queuedId || !ownerInput(message));
    if (inbox.length === run.state.inbox.length || run.state.archived) throw new Error('这条消息已开始处理或已移出队列');
    await this.commit(run, {inbox});
  }

  private message(text: string, source: Source, files: Attachment[] = []): History {
    return {role: 'user', text, source, files, queuedId: source.kind === 'owner' ? crypto.randomUUID() : undefined};
  }

  async create(scope: 'work' | 'child', workspace: string, title: string, text: string, source: Source,
    modelId?: string, parentId?: string, fork?: boolean, files: Attachment[] = [], extra: [string, string | null][] = [],
    constraints = '', mode?: RunView['mode']): Promise<string> {
    const parent = parentId ? this.get(parentId) : undefined;
    if (scope === 'child' && !parent) throw new Error('子代理必须有父运行');
    let depth = 0;
    for (let ancestor = parent; ancestor?.state.scope === 'child'; ancestor = ancestor.state.parentId ? this.get(ancestor.state.parentId) : undefined) depth++;
    if (scope === 'child' && depth >= 5) throw new Error('子代理嵌套最多五层');
    const id = crypto.randomUUID();
    const origin = fork && parent ? parent.state.checkpoint?.through ?? 0 : 0;
    const history = fork && parent ? await this.read(parent.state.id, origin, parent.state.historyCount - Number(Boolean(parent.state.batch?.recorded))) : [];
    const checkpoint = fork && parent?.state.checkpoint ? {...parent.state.checkpoint, through: 0} : undefined;
    const inherited = scope === 'child' ? parent?.state.work?.constraints ?? '' : '';
    const workConstraints = [inherited, constraints].filter(Boolean).join('\n');
    const inheritedEffort = scope === 'child' && !modelId && parent
      ? parent.state.modelEffort !== undefined ? parent.state.modelEffort
        : parent.state.scope === 'main' && !parent.state.modelId ? this.services.settings().mainEffort : undefined
      : undefined;
    const state: RunState = {
      id, scope, title, mode, workspace, parentId, modelId: modelId ?? (scope === 'child' ? parent?.state.modelId : undefined),
      modelEffort: inheritedEffort, created: Date.now(), status: 'queued', steps: 0,
      inbox: [this.message(text, source, files)], historyCount: history.length,
      checkpoint, work: {goal: text, constraints: workConstraints, steps: [], summary: '', blocked: '', nextStep: ''}, };
    const outputRows: [string, string][] = [];
    if (fork && parent) {
      const outputs = history.flatMap(message => message.role === 'tool' ? message.results.flatMap(result => result.output ?? []) : []);
      for (const output of new Map([...(checkpoint?.toolOutputs ?? []), ...outputs].map(value => [value.id, value])).values()) {
        const link = await inheritToolOutput(this.store, parent.state.id, id, output);
        if (link) outputRows.push(link);
      }
    }
    await this.store.set([row(runKey(id), state), ...historyRows(historyPrefix(id), history, 0), ...outputRows, ...extra]);
    this.sessions.set(id, {state, recent: [], stream: ''});
    this.services.change('state');
    return id;
  }

  children(id: string, includeArchived = false): RunView[] {
    return [...this.sessions.values()].filter(run => run.state.parentId === id && (includeArchived || !run.state.archived)).map(run => this.view(run));
  }

  ownedChild(parent: string, id: string): Session {
    const run = this.get(id);
    if (run.state.parentId !== parent) throw new Error('只能访问自己委派的子代理');
    return run;
  }

  private tools(state: RunState): Tool[] {
    const available = this.services.tools(state).filter(tool => state.mode !== 'inspect' || tool.readOnly && !tool.mutatesWorkspace);
    if (state.scope === 'main') return available;
    const update: Tool = {
      name: 'work_update', readOnly: true, mutatesWorkspace: false,
      description: '可选：更新工作进展、阻塞、步骤与验证。直接回复即可完成工作。', inputSchema: {type: 'object', properties: {
        summary: {type: 'string'}, blocked: {type: 'string'}, nextStep: {type: 'string'},
        decisions: {type: 'array', items: {type: 'string'}},
        evidence: {type: 'array', items: {type: 'object'}}, steps: {type: 'array', items: {type: 'object'}}, }},
      execute: async (args, ctx) => this.serial.run(async () => {
        ctx.signal.throwIfAborted();
        const run = this.get(ctx.runId);
        const work = run.state.work ?? {goal: '', constraints: '', steps: [], summary: '', blocked: '', nextStep: ''};
        const next = {...work};
        for (const key of ['summary', 'blocked', 'nextStep'] as const) if (args[key] !== undefined) next[key] = string(args[key], key);
        const array = (value: unknown, name: string): unknown[] => { if (!Array.isArray(value)) throw new Error(`${name}必须是列表`); return value; };
        if (args.decisions !== undefined) next.decisions = array(args.decisions, '决定').map(value => nonempty(value, '决定'));
        if (args.evidence !== undefined) next.evidence = array(args.evidence, '证据').map(value => {
          const item = object(value, '证据');
          return {source: nonempty(item.source, '证据来源'), summary: nonempty(item.summary, '观察结果'),
            status: choice(item.status ?? 'unverified', ['unverified', 'verified', 'failed', 'unknown'], '验证状态'),
            limitations: item.limitations === undefined ? undefined : string(item.limitations, '验证限制')};
        });
        if (args.steps !== undefined) next.steps = array(args.steps, '步骤').map(value => {
          const item = object(value, '步骤'), content = nonempty(item.content, '步骤内容');
          const previous = work.steps.find(step => step.content === content);
          return {content, status: choice(item.status ?? previous?.status ?? 'pending', ['pending', 'in_progress', 'completed', 'blocked'], '步骤状态'),
            verification: choice(item.verification ?? previous?.verification ?? 'unverified', ['unverified', 'verified', 'failed', 'unknown'], '验证状态'),
            evidence: item.evidence === undefined ? previous?.evidence ?? [] : array(item.evidence, '步骤证据').map(value => nonempty(value, '步骤证据'))};
        });
        await this.commit(run, {work: next});
        return '工作进展已更新';
      }), };
    return [...available.filter(tool => tool.name !== update.name), update];
  }

  async model(id: string, modelId?: string, modelEffort?: string | null, entries: [string, string | null][] = []): Promise<void> {
    if (modelId) this.services.profile(modelId);
    const run = this.get(id);
    if (run.state.archived) throw new Error('该工作已归档');
    await this.commit(run, {modelId, modelEffort}, [], entries);
  }

  async dropModels(modelIds: string[], entries: [string, string | null][], writeShared?: () => Promise<void>): Promise<void> {
    const removed = new Set(modelIds);
    if (modelIds.some(id => this.modelRequests.has(id))) throw new Error('有模型正在处理请求，请等待请求结束');
    const defaultModel = this.services.settings().mainModelId;
    const affected = [...this.sessions.values()].filter(run => removed.has(run.state.modelId ?? defaultModel ?? ''));
    if (affected.some(run => !terminal.has(run.state.status) || this.active.has(run.state.id))) { throw new Error('有尚未结束的运行正在使用该模型，请先切换它的模型'); }
    const changes = affected.filter(run => run.state.modelId || run.state.modelEffort !== undefined);
    const states = changes.map(run => ({...run.state, modelId: undefined, modelEffort: undefined}));
    await writeShared?.();
    await this.store.set([...entries, ...states.map(state => row(runKey(state.id), state))]);
    for (const [index, run] of changes.entries()) run.state = states[index];
  }

  /** Text-only model calls share transport, credentials and diagnostics, without re-entering the turn loop. */
  async pluginGenerate(runId: string, pluginId: string, input: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    const run = this.get(runId);
    const profile = this.services.profile(input.modelId === undefined ? run.state.modelId : nonempty(input.modelId, '模型 ID'));
    const system = {static: input.system === undefined ? [] : [string(input.system, '系统提示词')], dynamic: []};
    const messages: Message[] = [{role: 'user', text: nonempty(input.prompt, '插件模型输入')}];
    if (estimate(system, [], messages) > profile.contextWindow - profile.maxOutputTokens) throw new Error('插件模型输入超出可用上下文');
    const response = await this.generate(run, profile, {system, messages, tools: [], signal}, 'plugin', false, pluginId);
    signal.throwIfAborted();
    if (response.incomplete || response.calls.length || !response.text.trim()) throw new Error('模型未返回完整文本');
    return {text: response.text};
  }

  private async generate(run: Session, profile: ModelProfile, input: ModelInput, purpose: ModelRequestMeta['purpose'] = 'generation', count = true, pluginId?: string): Promise<Extract<Message, {role: 'assistant'}>> {
    if (purpose === 'generation' && count) await this.serial.run(async () => {
      input.signal?.throwIfAborted();
      const budget = this.services.stepBudget ?? this.services.settings().stepBudget ?? 0;
      if (budget > 0 && run.state.steps >= budget) throw new Error(`已用完本次模型调用额度（${budget} 步）。可以继续，或先补充要求。`);
      await this.commit(run, {steps: run.state.steps + 1});
    });
    input.signal?.throwIfAborted();
    this.modelRequests.set(profile.id, (this.modelRequests.get(profile.id) ?? 0) + 1);
    try {
      return await this.services.generate(profile, {...input, onRetry: pluginId ? undefined : at => {
        run.retryAt = at;
        this.services.change('state', run.state.id);
      }}, {runId: run.state.id, scope: run.state.scope, purpose, ...(pluginId ? {pluginId} : {})});
    } finally {
      const count = (this.modelRequests.get(profile.id) ?? 1) - 1;
      if (count) this.modelRequests.set(profile.id, count); else this.modelRequests.delete(profile.id);
      if (!pluginId) run.retryAt = undefined;
    }
  }

  async controlActive(action: 'pause' | 'stop'): Promise<void> {
    this.keepMainIdle = this.get('main').state.status === 'idle';
    try {
      if (action === 'stop') {
        await stopActiveRuns(this.views(), id => this.control(id, 'stop'));
      } else {
        await this.stopAllWork();
        if (!this.keepMainIdle) await this.control('main', 'pause');
      }
    } finally { this.keepMainIdle = false; }
  }

  async stopAllWork(): Promise<void> {
    for (const run of this.sessions.values()) {
      if (run.state.scope !== 'main' && !run.state.archived && !terminal.has(run.state.status) && run.state.status !== 'paused') {
        await this.control(run.state.id, 'pause');
      }
    }
  }

  async toolOutput(id: string, reference: string, offset: number) {
    this.get(id);
    return readToolOutput(this.store, id, reference, offset);
  }

  async fileChanges(id: string) { this.get(id); return fileChangeSummaries(this.store, id); }

  async undoFiles(id: string, operation: string, signal: AbortSignal, undoVersions?: Record<string, string>) {
    const run = this.get(id), undo = this.services.undoFileChanges;
    if (!undo || !this.services.workspaceKey) throw new Error('此平台不支持撤销文件变更');
    const key = fileChangeKey(id) + operation;
    const change = await get<FileChangeRecord>(this.store, key);
    if (!change || change.undone || change.changes.some(file => file.beforeUnavailable)) throw new Error('找不到可撤销的文件变更');
    const ctx = {runId: id, scope: run.state.scope, workspace: change.workspace, signal};
    if (!undoVersions) return undo(change.workspace, change.changes, ctx, true);
    return this.write(await this.services.workspaceKey(change.workspace), signal, async () => {
      const latest = await get<FileChangeRecord>(this.store, key);
      if (!latest || latest.undone || !this.sessions.has(id)) throw new Error('找不到可撤销的文件变更');
      await undo(latest.workspace, latest.changes, ctx, false);
      await this.serial.run(async () => {
        if (!this.sessions.has(id)) return;
        await saveFileChanges(this.store, id, {...latest, undone: true});
        this.services.change('state', id);
      });
    });
  }

  async restoreWork(id: string): Promise<void> {
    const run = this.get(id);
    if (!run.state.archived || run.state.scope !== 'work') throw new Error('请选择已归档的工作');
    const group = this.group(run).filter(item => item.state.archived);
    const states = group.map(item => ({...item.state, archived: undefined}));
    await this.store.set(states.map(state => row(runKey(state.id), state)));
    for (const [index, item] of group.entries()) item.state = states[index];
  }

  async manageWork(id: string, archive: boolean): Promise<string[]> {
    const run = this.get(id);
    if (run.state.scope === 'main') throw new Error('主交流无法删除或归档');
    const group = this.group(run);
    if (group.some(item => !terminal.has(item.state.status) && item.state.status !== 'paused')) { throw new Error('请先暂停或结束工作及其子代理'); }
    for (const item of group) await this.services.stopProcesses?.(item.state.id);
    if (archive) {
      await this.store.set(group.map(item => row(runKey(item.state.id), {...item.state, archived: true})));
      for (const item of group) item.state.archived = true;
    } else {
      const rows: [string, null][] = [];
      for (const item of group) {
        const key = item.state.id;
        rows.push([runKey(key), null], ...removeHistoryRows(historyPrefix(key), 0, item.state.historyCount));
        for (const prefix of [fileChangeKey(key), changeSummaryKey(key), toolOutputPrefix(key)]) {
          rows.push(...(await this.store.list(prefix)).map(([entry]): [string, null] => [entry, null]));
        }
      }
      await this.store.set(rows);
      for (const item of group) {
        this.sessions.delete(item.state.id);
        this.rememberedPermissions.delete(item.state.id);
        await this.services.removeProcessLogs?.(item.state.id).catch(error => console.error('Nexus could not remove command logs:', errorText(error)));
      }
      await this.wakeParents();
      return group.map(item => item.state.id);
    }
    return [];
  }

  private group(run: Session): Session[] {
    const group = [run];
    for (let i = 0; i < group.length; i++) group.push(...[...this.sessions.values()].filter(item => item.state.parentId === group[i].state.id));
    return group;
  }

  async decide(id: string, operationId: string, kind: 'approval' | 'question', result: unknown, remember = false): Promise<void> {
    const run = this.get(id), batch = run.state.batch, current = batch?.current;
    if (!batch || current?.id !== operationId || current.phase !== kind) throw new Error('请求已处理或不属于当前运行');
    if (kind === 'approval' && result === true) {
      await this.commit(run, {status: 'queued', error: undefined,
        batch: {...batch, current: {...current, phase: 'approved', remember: remember ? this.permissionSession : undefined, approvalReason: undefined}}});
    } else await this.answerBatch(run, kind === 'approval' ? '所有者拒绝了本次操作。' : serializeResult(result), kind === 'approval', 'queued',
      undefined, kind === 'approval' ? 'declined' : undefined);
  }

  async control(id: string, action: 'stop' | 'pause' | 'resume', acknowledgeUnknown = false): Promise<void> {
    const run = this.get(id);
    if (run.state.archived) throw new Error('该工作已归档');
    const group = this.group(run);
    if (action === 'resume') {
      if (!canResume(run.state)) return;
      if (run.state.uncertainOutcome && !acknowledgeUnknown) throw new Error('请先核验中断工具的实际结果，再确认继续。');
      for (const target of group) {
        const {batch, waitingFor, pausedBy, status, inbox, uncertainOutcome} = target.state;
        if (target !== run && (status !== 'paused' || pausedBy !== id || uncertainOutcome)) continue;
        const phase = batch?.current?.phase;
        const wait = waitingFor && !inbox.some(message => ownerInput(message) && currentInput(message));
        await this.commit(target, {status: phase === 'approval' || phase === 'question' ? phase : wait ? 'waiting' : 'queued',
          waitingFor: wait ? waitingFor : undefined, error: undefined, steps: 0, pausedBy: undefined, uncertainOutcome: undefined});
      }
      await this.wakeParents();
      return;
    }
    // Stop descendants first; their status reports should not remain in a stopped parent's queue.
    for (const target of action === 'stop' ? group.reverse() : group) {
      const state = target.state;
      if (action === 'pause' && state.status === 'paused') continue;
      if (action === 'stop' && state.status === 'cancelled') continue;
      if (terminal.has(state.status) && !this.active.has(state.id)
          && (action === 'pause' || (!state.inbox.length && state.turnStart === undefined && !state.regenerating))) continue;
      const current = state.batch?.current;
      const unknown = unknownEffect(state) ?? (state.uncertainOutcome ? state.error : undefined);
      this.active.get(state.id)?.abort(new Error(action === 'pause' ? '运行已暂停' : '运行已停止'));
      const closeBatch = state.batch && (action === 'stop' || current?.phase === 'executing');
      const entries = closeBatch ? this.completeBatch(state.batch!, '操作已中断。', unknown) : [];
      if (target.stream || target.thinkingStream) entries.push({role: 'assistant', text: target.stream, thinking: target.thinkingStream, calls: [], incomplete: true});
      if (!state.batch || closeBatch) entries.push({role: 'event', text: action === 'pause' ? '运行已暂停。' : '运行已中断。'});
      await this.commit(target, {status: action === 'pause' ? 'paused' : 'cancelled',
        batch: closeBatch ? undefined : state.batch, interruptedOutput: undefined,
        ...(action === 'stop' ? {waitingFor: undefined, regenerating: undefined, inbox: state.inbox.filter(ownerInput)} : {}),
        pausedBy: action === 'pause' && target !== run ? id : undefined, error: unknown, uncertainOutcome: unknown ? true : undefined}, entries);
      target.stream = ''; target.thinkingStream = undefined;
      await this.services.stopProcesses?.(state.id);
      this.services.change('reset', state.id);
    }
    await this.wakeParents();
  }

  async attachment(id: string, fileId: string): Promise<StoredAttachment> {
    await this.findAttachment(this.get(id), fileId);
    return this.readAttachment(fileId);
  }

  async mainAttachments(ids: string[]): Promise<Attachment[]> {
    const main = this.get('main');
    const files: Attachment[] = [];
    for (const id of ids) files.push(await this.findAttachment(main, id));
    return files;
  }

  async orphanAttachments(remove: boolean): Promise<{files: number; bytes: number}> {
    return orphanAttachments(this.store, [...this.sessions.values()].map(run => run.state), remove);
  }

  private async findAttachment(run: Session, fileId: string): Promise<Attachment> {
    return findHistoryAttachment(this.store, run.state, run.recent, fileId);
  }

  private async readAttachment(fileId: string): Promise<StoredAttachment> {
    const key = attachmentKey(fileId), file = await get<Omit<StoredAttachment, 'data'> & {chunks: number}>(this.store, key);
    if (!file) throw new Error('附件原件不存在');
    const parts = await this.store.list(`${key}:`);
    if (parts.length !== file.chunks) throw new Error('附件原件不完整');
    const {chunks: _chunks, ...metadata} = file;
    return {...metadata, data: parts.map(([, part]) => part).join('')};
  }

  private canEdit(run: Session): boolean {
    return run.state.scope === 'main' && !run.state.uncertainOutcome && !this.active.has(run.state.id) && (run.state.status === 'paused'
      || (terminal.has(run.state.status) && !run.state.batch && !run.state.inbox.length));
  }

  private editable(version?: number): Session {
    const run = this.get('main');
    if (run.state.uncertainOutcome) throw new Error('请先核验中断工具的实际结果。');
    if (!this.canEdit(run)) throw new Error('请先暂停主交流，再编辑历史');
    if (version !== undefined && version !== (run.state.historyVersion ?? 0)) throw new Error('历史已更新，请刷新后再操作');
    return run;
  }

  private clearUndo(run: Session): [string, null][] {
    return run.state.undo ? removeHistoryRows(undoPrefix(run.state.id), run.state.undo.from, run.state.undo.total) : [];
  }

  private editor(version?: number): HistoryEditor {
    const run = this.editable(version);
    const batch = run.state.batch;
    const tail = batch ? this.completeBatch(batch, '历史已编辑，操作已中断。') : [];
    return new HistoryEditor(this.store, run, (fields, history, extra, from, change) => {
      const write = (rows: [string, string | null][]) => this.commit(run, {
      ...fields, ...('turnStart' in fields ? {turnId: undefined} : {}), ...(batch ? {batch: undefined, waitingFor: undefined} : {}),
      }, history, [...extra, ...rows], from);
      return this.services.editHistory ? this.services.editHistory(change, write) : write([]);
    }, assertGenerationInput, tail);
  }

  async editMessage(index: number, version: number, resend?: {text: string; source: Source}): Promise<void> {
    await this.editor(version).editMessage(index, version, resend);
  }
  async regenerate(index?: number, version?: number): Promise<void> {
    if (index !== undefined && version === undefined) throw new Error('指定消息时必须提供历史版本');
    await this.editor(version).regenerate(index, version);
  }
  async editSummary(summary: string, version: number): Promise<void> { await this.editor(version).editSummary(summary, version); }
  async deleteTurns(starts: number[], version: number): Promise<void> { await this.editor(version).deleteTurns(starts, version); }
  async undoHistory(): Promise<void> { await this.editor().undoHistory(); }

  async waitFor(parent: string, id: string): Promise<{waitingFor?: string; content: string; error?: boolean}> {
    return this.serial.run(async () => {
      const child = this.ownedChild(parent, id), owner = this.get(parent);
      if (childCanReport(child.state)) return {content: this.report(child)};
      if (owner.state.waitingFor && owner.state.waitingFor !== id) return {error: true, content: '当前已有等待中的子代理。'};
      return {waitingFor: id, content: `等待子代理 ${id}。结果将作为工作事件送达。`};
    });
  }

  private report(run: Session): string {
    const detail = [run.state.error, run.state.result].filter(Boolean).join('\n');
    return `子代理 ${run.state.title}（${run.state.id}）状态 ${run.state.status}。\n${detail}`.trim();
  }

  kick(): void {
    if (this.closed) return;
    for (const run of this.sessions.values()) {
      const {id, parentId, status} = run.state;
      if (status !== 'queued' || run.state.archived || this.active.has(id)) continue;
      const parent = parentId ? this.sessions.get(parentId) : undefined;
      if (parentId && (!parent || parent.state.status === 'paused' || parent.state.status === 'cancelled')) continue;
      const controller = new AbortController();
      this.active.set(id, controller);
      const task = this.drive(run, controller.signal).catch(error => this.fail(run, error, controller.signal))
        .catch(error => console.error('Nexus could not persist a run error:', errorText(error)))
        .finally(() => {
          this.active.delete(id); this.executing.delete(task);
          if (run.state.undo && this.canEdit(run)) this.services.change('state', id);
          void this.serial.run(() => this.wakeParents()).then(() => this.kick())
            .catch(error => console.error('Nexus could not publish child completion:', errorText(error)));
        });
      this.executing.add(task);
    }
  }

  private async wakeParents(): Promise<void> {
    for (const run of this.sessions.values()) {
      const id = run.state.waitingFor;
      if (!id || run.state.status !== 'waiting') continue;
      const child = this.sessions.get(id);
      if (!child || child.state.parentId !== run.state.id) {
        await this.commit(run, {status: 'queued', waitingFor: undefined, inbox: [...run.state.inbox,
          this.message('等待的子代理已不存在。', makeSource('work', 'nexus', id))]});
      } else if (childCanReport(child.state)) {
        const reported = run.state.inbox.some(message => message.source?.reference === id);
        await this.commit(run, {status: 'queued', waitingFor: undefined, inbox: reported ? run.state.inbox : [...run.state.inbox,
          this.message(this.report(child), makeSource('work', 'nexus', id))]});
      }
    }
  }

  async settled(): Promise<void> { await Promise.allSettled([...this.executing]); }
  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.active.values()) controller.abort(new Error('Nexus 正在关闭'));
    await this.settled();
  }

  private async commit(run: Session, fields: Partial<RunState>, history: History[] = [],
    extra: [string, string | null][] = [], from = run.state.historyCount): Promise<void> {
    const previous = run.state, next = {...previous, ...fields, historyCount: from + history.length};
    // The persisted run owns the checkpoint. Rejoin it when serving the diagnostic view.
    if (next.context?.checkpoint && next.checkpoint) {
      const {checkpoint: _duplicate, ...context} = next.context;
      next.context = context;
    }
    let recent = run.recent;
    if (next.scope === 'main' && (from !== previous.historyCount || history.length)) {
      const keep = Math.max(0, historyPreview - history.length);
      const before = from === previous.historyCount ? recent.slice(-keep || recent.length) : await this.read(next.id, Math.max(0, from - keep), from);
      recent = [...before, ...history.slice(-historyPreview)].slice(-historyPreview);
    }
    let parent: Session | undefined, parentState: RunState | undefined;
    if (next.status !== previous.status && next.scope !== 'main') {
      parent = this.sessions.get(next.parentId ?? (next.scope === 'work' ? 'main' : ''));
      const reportable = next.scope === 'child' ? childCanReport(next) : ['done', 'failed', 'cancelled', 'paused', 'approval', 'question', 'waiting'].includes(next.status);
      if (parent && reportable && !(this.keepMainIdle && parent.state.scope === 'main')) {
        const detail = next.status === 'done' ? next.result ?? '' : next.error ?? '';
        const event: WorkEvent = {id: crypto.randomUUID(), runId: next.id, title: next.title, status: next.status, detail, at: Date.now()};
        const source = {...makeSource('work', 'nexus', next.id), workEvent: event};
        const message: History = {role: 'event', text: next.scope === 'child' ? this.report({...run, state: next})
          : `后台工作「${next.title}」状态 ${next.status}。${detail ? `\n${detail}` : ''}`, source};
        const waiting = parent.state.status === 'waiting' && parent.state.waitingFor === next.id;
        const start = waiting || (parent.state.scope === 'main' && parent.state.status === 'idle');
        parentState = {...parent.state, status: start ? 'queued' : parent.state.status,
          waitingFor: waiting ? undefined : parent.state.waitingFor, inbox: [...parent.state.inbox, message]};
      }
    }
    await this.store.set([row(runKey(next.id), next), ...historyRows(historyPrefix(next.id), history, from),
      ...removeHistoryRows(historyPrefix(next.id), Math.min(next.historyCount, previous.historyCount), previous.historyCount),
      ...extra, ...(parentState ? [row(runKey(parentState.id), parentState)] : [])]);
    run.state = next; run.recent = recent;
    if (parent && parentState) parent.state = parentState;
    this.services.change('state');
  }

  private async fail(run: Session, error: unknown, signal: AbortSignal): Promise<void> {
    await this.serial.run(async () => {
      if (run.state.status !== 'running') return;
      const text = errorText(error);
      const partial: History[] = run.stream || run.thinkingStream
        ? [{role: 'assistant', text: run.stream, thinking: run.thinkingStream, calls: [], incomplete: true}] : [];
      const batch = run.state.batch;
      const unknown = unknownEffect(run.state, signal.aborted ? undefined : text);
      const interrupted: History[] = batch ? this.completeBatch(batch, '操作已中断。', unknown) : partial;
      if (signal.aborted) interrupted.push({role: 'event', text: '运行已中断。'});
      run.stream = ''; run.thinkingStream = undefined;
      const status: Status = unknown ? 'paused' : this.closed ? 'queued'
        : signal.aborted || text.startsWith('已用完本次模型调用额度') ? 'paused' : 'failed';
      await this.commit(run, {status, batch: undefined, uncertainOutcome: unknown ? true : undefined,
        error: unknown ?? (status === 'queued' ? undefined : text)}, interrupted);
    });
  }

  private async hookInput(run: Session, from: number, queued: History[] = []): Promise<HookInput> {
    const end = run.state.historyCount, lower = Math.max(from, end - 16);
    const raw = [...await this.read(run.state.id, lower, end), ...queued].slice(-16);
    const request = raw.findLast(message => message.role === 'user' || message.role === 'event') ??
      (lower > from ? (await this.read(run.state.id, from, from + 1))[0] : undefined);
    const messages = clipTools(raw).map(message => {
      if (message.role === 'tool') return {role: message.role, source: message.source,
        results: message.results.map(({id, content, error}) => ({id, content: content.slice(0, 2_000), error}))};
      const text = message.text?.slice(0, 8_000);
      return {role: message.role, text, content: text, source: message.source};
    });
    return {runId: run.state.id, scope: run.state.scope, workspace: run.state.workspace, source: request?.source,
      historyRange: {start: from, end, compressedThrough: run.state.checkpoint?.through ?? 0},
      text: request?.role === 'user' || request?.role === 'event' ? request.text.slice(0, 8_000) : '', messages, directories: run.state.directories};
  }

  private async promptFor(state: RunState, input: HookInput, tools: Tool[], signal: AbortSignal, preview = false) {
    const prompt = await this.services.prompt(input, tools, signal, preview);
    if (!state.work) return prompt;
    const work = state.work;
    const progress = [`工作目标：${work.goal}`, work.constraints && `工作约束：${work.constraints}`,
      work.summary && `已有进展：${work.summary}`, work.blocked && `当前阻塞：${work.blocked}`,
      work.nextStep && `下一步：${work.nextStep}`,
      work.steps.length && `步骤：\n${work.steps.map(step => `- ${step.content}（${step.status}，${step.verification}）${step.evidence.length ? `：${step.evidence.join('；')}` : ''}`).join('\n')}`,
      work.decisions?.length && `决定：\n${work.decisions.join('\n')}`,
      work.evidence?.length && `证据：\n${work.evidence.map(item => `${item.source}（${item.status}）${item.summary}`).join('\n')}`,
      '可用 work_update 记录进展；直接回复即可完成工作。'].filter(Boolean).join('\n');
    return {...prompt, dynamic: [...prompt.dynamic, progress]};
  }

  private contextDetails(assembled: ReturnType<typeof previewAssembly>, messages: Message[], tools: ToolDefinition[],
    checkpoint: Checkpoint | undefined, model?: ModelProfile): ContextView {
    const estimatedSegments = estimateSegments(assembled.context, tools, messages, model?.capabilities?.images !== false);
    return {...assembled.context, tools: tools.map(tool => tool.name), toolDefinitions: tools,
      messages: messages.map((message, index) => viewMessage({...message, source: assembled.messages[index].source} as History)),
      historyCount: messages.length, checkpoint, estimatedSegments, estimatedInputTokens: estimatedSegments.total,
      contextWindow: model?.contextWindow, maxOutputTokens: model?.maxOutputTokens, model: model?.model, at: Date.now()};
  }

  private async afterHook(name: PluginHook, payload: HookInput & Record<string, unknown>, signal: AbortSignal): Promise<void> {
    try { await this.services.hook(name, payload, signal); }
    catch { signal.throwIfAborted(); console.error(`Nexus ${name} hook failed`); }
  }

  private async drive(run: Session, signal: AbortSignal): Promise<void> {
    const {id, scope} = run.state;
    const started = await this.serial.run(async () => {
      if (run.state.status !== 'queued' || signal.aborted) return false;
      await this.commit(run, {status: 'running'}); return true;
    });
    if (!started) return;
    while (!signal.aborted && run.state.status === 'running') {
      if (run.state.batch) {
        if (!hasSteering(run.state) || !await this.serial.run(() => this.skipSteeredBatch(run))) await this.runTool(run, signal);
        continue;
      }
      const prepared = await this.serial.run(async () => {
        signal.throwIfAborted();
        const {inbox, turnStart, regenerating} = run.state;
        if (!inbox.length && turnStart === undefined) {
          await this.commit(run, {status: scope === 'main' ? 'idle' : 'done'}); return undefined;
        }
        const from = turnStart ?? run.state.historyCount;
        const turnId = regenerating ? crypto.randomUUID() : run.state.turnId ?? crypto.randomUUID();
        const ready = inbox.filter(currentInput);
        const nextFollowUp = turnStart === undefined && inbox[0]?.delivery === 'after_turn';
        const selected = nextFollowUp ? inbox.slice(0, 1) : ready;
        if (selected.length && !regenerating) {
          const remaining = nextFollowUp ? inbox.slice(1) : inbox.filter(message => !currentInput(message));
          await this.commit(run, {inbox: remaining, turnStart: from, turnId},
            selected.map(({queuedId: _queuedId, delivery: _delivery, ...message}) => message));
        } else if (turnStart === undefined || regenerating || !run.state.turnId) {
          await this.commit(run, {turnStart: from, turnId, regenerating: undefined});
        }
        return {from, fresh: turnStart === undefined || Boolean(regenerating)};
      });
      if (!prepared) return;
      const historyStart = run.state.checkpoint?.through ?? 0;
      const step = await this.stepView(run.state, await this.hookInput(run, prepared.from),
        await this.read(id, historyStart, run.state.historyCount), signal);
      const stepInput = step.input;
      if (prepared.fresh) await this.services.hook('before_turn', stepInput, signal);
      let rejectedEstimate: number | undefined, answer: Assistant | undefined;
      let model = await this.route(run.state, stepInput, signal, false);
      let previous = step.previous;
      while (!answer) {
        signal.throwIfAborted();
        if (rejectedEstimate !== undefined) model = await this.route(run.state, stepInput, signal, true);
        const {available, tools} = this.definitions(run.state, model);
        await this.services.hook('before_model_call', {...stepInput, model: model.id}, signal);
        const prompt = await this.promptFor(run.state, stepInput, available, signal);
        const summaries: Extract<Message, {role: 'assistant'}>[] = [];
        const compressed = await assemble(prompt, tools, step.history, previous, model, async (system, messages) => {
            await this.services.hook('before_model_call', {...stepInput, model: model.id, purpose: 'compaction'}, signal);
            const response = await this.generate(run, model, {system, messages, tools: [], signal}, 'compaction');
            if (response.usage) await this.serial.run(() => { signal.throwIfAborted(); return this.commit(run, {usage: totalUsage(run.state.usage, response.usage)}); });
            if (response.incomplete || response.calls.length) throw new Error('模型未返回完整的压缩摘要');
            summaries.push(response);
            return response.text;
          }, details => this.services.hook('before_compaction', {...stepInput, ...details}, signal), historyStart, rejectedEstimate !== undefined, {
            signal,
            dispatch: this.services.compact && (task => this.services.compact!(task, id, signal)),
            hydrateAndVerify: async candidate => {
              const hydrated = await this.hydrate(candidate.messages, model);
              const size = estimate(candidate.context, tools, hydrated, model.capabilities?.images !== false);
              if (size > model.contextWindow - model.maxOutputTokens || rejectedEstimate !== undefined && size >= rejectedEstimate) {
                throw new Error('压缩后的实际模型输入仍超过预算');
              }
              return hydrated;
            },
          });
        signal.throwIfAborted();
        const assembled = await this.finishAssembly(run.state, compressed, model, tools, signal, false, rejectedEstimate);
        const modelMessages = assembled.hydrated;
        previous = assembled.checkpoint ?? previous;
        // A transformed request belongs to the model view only, including across overflow retries.
        const checkpoint = previous?.activeInputs && step.raw ? {...previous,
          activeInputs: previous.activeInputs.map(item => item === step.transformed ? step.raw! : item)} : previous;
        const compacted = assembled.checkpoint && (checkpoint?.through !== run.state.checkpoint?.through || checkpoint?.summary !== run.state.checkpoint?.summary);
        const context = this.contextDetails(assembled, modelMessages, tools, checkpoint, model);
        if (rejectedEstimate !== undefined && context.estimatedInputTokens! >= rejectedEstimate) {
          throw new Error('压缩后无法进一步缩小模型输入。请缩短当前要求、减少附件，或换用上下文更大的模型。');
        }
        await this.serial.run(() => { signal.throwIfAborted(); return this.commit(run, {checkpoint, context}); });
        if (assembled.checkpoint) for (const response of summaries) await this.afterHook('after_model_call',
          {...stepInput, model: model.id, purpose: 'compaction', response: viewMessage({...response, source: undefined})}, signal);
        if (compacted && assembled.checkpoint) {
          const {state: _private, ...details} = assembled.checkpoint;
          await this.afterHook('after_compaction', {...stepInput, ...details}, signal);
        }
        try {
          const response = await this.generate(run, model, {system: assembled.context, messages: modelMessages, tools, signal,
            onDelta: text => { if (!signal.aborted) { run.stream += text; this.services.change('delta', id, text); } },
            onThinkingDelta: text => { if (!signal.aborted) { run.thinkingStream = (run.thinkingStream ?? '') + text; this.services.change('thinking', id, text); } },
            onReset: () => { run.stream = ''; run.thinkingStream = undefined; this.services.change('reset', id); },
          }, 'generation', rejectedEstimate === undefined);
          answer = {...response, source: makeSource('system', `model:${model.id}`, id)};
        } catch (error) {
          if (rejectedEstimate === undefined && error instanceof GatewayError && error.contextOverflow && !run.stream && !run.thinkingStream) {
            rejectedEstimate = context.estimatedInputTokens!;
            continue;
          }
          throw error;
        }
      }
      let assistant = answer.incomplete ? {...answer, calls: [], native: undefined} : answer;
      if (assistant.incomplete) {
        const error = answer.calls.length ? '模型回复未完整，未执行其中的工具调用。可以继续本轮。' : '模型回复未完整，可以继续本轮。';
        const partial: History[] = assistant.text || assistant.thinking ? [assistant] : [];
        const steer = await this.serial.run(async () => {
          signal.throwIfAborted();
          const steer = hasSteering(run.state);
          partial.push({role: 'event', text: steer ? '模型回复未完整，按当前任务的新要求继续。' : error, source: makeSource('system', 'nexus')});
          run.stream = ''; run.thinkingStream = undefined;
          await this.commit(run, {status: steer ? 'running' : 'paused', error: steer ? undefined : error, result: undefined, interruptedOutput: undefined,
            usage: totalUsage(run.state.usage, assistant.usage)}, partial);
          return steer;
        });
        await this.afterHook('after_model_call', {...stepInput, model: model.id, response: viewMessage(assistant)}, signal);
        if (steer) continue;
        return;
      }
      if (!assistant.calls.length && !hasSteering(run.state) && this.services.policies) {
        const {text} = await this.services.policies.text('turn.after', {runId: id, scope, text: assistant.text}, signal);
        if (text !== assistant.text) assistant = {...assistant, text, native: undefined};
      }
      const finished = await this.serial.run(async () => {
        signal.throwIfAborted();
        const steer = hasSteering(run.state);
        if (!steer && !assistant.calls.length && !assistant.text.trim() && !assistant.thinking?.trim()) throw new Error('模型返回空回复');
        run.stream = ''; run.thinkingStream = undefined;
        const usage = totalUsage(run.state.usage, assistant.usage);
        if (assistant.calls.length) {
          await this.commit(run, {batch: {assistant, results: [], recorded: true}, usage}, [assistant]);
          return false;
        }
        if (steer) {
          const partial: History[] = assistant.text || assistant.thinking ? [{...assistant, incomplete: true, native: undefined}] : [];
          partial.push({role: 'event', text: '收到当前任务的新要求，按新要求继续。', source: makeSource('system', 'nexus')});
          await this.commit(run, {usage}, partial);
          return false;
        }
        await this.commit(run, {turnStart: undefined, turnId: undefined, result: assistant.text, usage,
          status: run.state.inbox.length ? 'queued' : scope === 'main' ? 'idle' : 'done', steps: 0, interruptedOutput: undefined}, [assistant]);
        return true;
      });
      await this.afterHook('after_model_call', {...stepInput, model: model.id, response: viewMessage(assistant)}, signal);
      if (!finished) continue;
      await this.afterHook('after_turn', await this.hookInput(run, prepared.from), signal);
      return;
    }
  }

  private async hydrate(history: History[], model?: ModelProfile): Promise<Message[]> {
    const messages: Message[] = [];
    for (const message of history) {
      if (message.role === 'event') {
        const label = message.source?.kind === 'system' ? '系统消息' : '系统投递的后台工作事件';
        messages.push({role: 'user', text: `【${label}】\n${message.text}`});
        continue;
      }
      if (message.role === 'assistant' && message.incomplete && !message.text && !message.calls.length) {
        messages.push({role: 'assistant', text: '上一条回复在生成正文前中断。', calls: []});
        continue;
      }
      if (message.role !== 'user' || !message.files?.length) { messages.push(message); continue; }
      const images: {mediaType: string; data: string}[] = [];
      for (const item of message.files) if (model?.capabilities?.images !== false && /^image\/(png|jpeg|gif|webp)$/.test(item.mediaType)) {
        const file = await this.readAttachment(item.id); images.push({mediaType: file.mediaType, data: file.data});
      }
      const index = message.files.map(item => `${item.name}（${item.mediaType}，ID ${item.id}）`).join('、');
      messages.push({...message, attachments: images, text: `${message.text}\n附件：${index}。通过 attachment_read 读取文本附件。`});
    }
    return messages;
  }

  private completeBatch(batch: Batch, skipped = '操作已中断。', unknown?: string): History[] {
    const results: Results = [...batch.results, ...batch.assistant.calls.slice(batch.results.length).map((call, index) => {
      const uncertain = index === 0 ? unknown : undefined;
      const approval = index === 0 ? approvalReceipt(batch.current, uncertain ? 'unknown' : 'cancelled') : undefined;
      return {id: call.id, content: uncertain ?? skipped, error: true, ...(uncertain ? {outcome: 'unknown' as const} : {}),
        ...(approval ? {approval} : {})};
    })];
    return [...(batch.recorded ? [] : [batch.assistant]), {role: 'tool', results, source: makeSource('system', 'tool')}];
  }

  // Run under the serial lock, before launching the next tool.
  private async skipSteeredBatch(run: Session): Promise<boolean> {
    const {batch, status} = run.state;
    if (status !== 'running' || !batch || batch.current?.phase === 'executing' || !hasSteering(run.state)) return false;
    await this.commit(run, {batch: undefined, waitingFor: undefined, error: undefined}, this.completeBatch(batch,
      '所有者调整了当前任务，本批次剩余操作未执行。'));
    return true;
  }

  private async answerBatch(run: Session, content: string, error: boolean, status = run.state.status, waitingFor?: string,
    approvalStatus: ApprovalStatus = error ? 'failed' : 'completed', pagedResult = false,
    prepared?: Awaited<ReturnType<typeof saveToolOutput>>): Promise<void> {
    const batch = run.state.batch!, call = batch.assistant.calls[batch.results.length];
    const saved = prepared ?? (content.length > toolOutputPreviewSize && !pagedResult
      ? await saveToolOutput(this.store, run.state.id, batch.current?.id ?? crypto.randomUUID(), content) : undefined);
    const approval = approvalReceipt(batch.current, approvalStatus);
    const result = {id: call.id, content: saved?.preview ?? content, output: saved?.output, error, ...(pagedResult ? {pagedResult} : {}), ...(approval ? {approval} : {})};
    const next: Batch = {...batch, current: undefined, results: [...batch.results, result]};
    const done = next.results.length === batch.assistant.calls.length;
    if (approvalStatus === 'expired') {
      await this.commit(run, {batch: undefined, waitingFor: undefined, status, error: undefined}, this.completeBatch(next,
        '文件版本已变化，剩余操作未执行。请先根据最新内容重新判断。'), saved?.rows);
      return;
    }
    const wait = waitingFor ?? run.state.waitingFor;
    if (!done) { await this.commit(run, {batch: next, waitingFor: wait, status, error: undefined}, [], saved?.rows); return; }
    const child = wait ? this.sessions.get(wait) : undefined;
    const shouldWait = wait && !run.state.inbox.some(currentInput) && child && !childCanReport(child.state);
    await this.commit(run, {batch: undefined, waitingFor: shouldWait ? wait : undefined, error: undefined,
      status: shouldWait ? 'waiting' : status}, this.completeBatch(next), saved?.rows);
  }

  private toolPermission(run: Session, tool: Tool, call: Assistant['calls'][number], target: PermissionTarget) {
    const {mode, permissionRules: rules} = this.services.settings();
    const targets = approvalTargets(target);
    const candidate = this.permissionKey(run.state, call, targets, tool);
    const remembered = [...(this.rememberedPermissions.get(run.state.id) ?? [])].some(saved => permissionMatches(saved, candidate));
    return decidePermission({mode, rules, tool: call.name, args: call.args,
      readOnly: tool.readOnly && !tool.mutatesWorkspace, permissionTarget: tool.permissionTarget,
      approvalPolicy: tool.approvalPolicy, remembered, ...target});
  }

  private async renewApproval(run: Session, tool: Tool, reason: string): Promise<Pending> {
    const previous = run.state.batch!.current!;
    const request: Pending = {id: crypto.randomUUID(), phase: 'prepared', at: Date.now(),
      readOnly: tool.readOnly && !tool.mutatesWorkspace, args: previous.args, approvalReason: reason, superseded: [...(previous.superseded ?? []), previous.id]};
    await this.commit(run, {batch: {...run.state.batch!, current: request}});
    return request;
  }

  private async promptApproval(run: Session, call: Assistant['calls'][number], tool: Tool, request: Pending,
    target: PermissionTarget, originalTarget: PermissionTarget, signal: AbortSignal): Promise<void> {
    const ctx = {runId: run.state.id, scope: run.state.scope, workspace: run.state.workspace, signal};
    let cancel!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(signal.reason); signal.addEventListener('abort', cancel, {once: true});
    });
    let writePreview: RequestView['writePreview'];
    try {
      signal.throwIfAborted();
      writePreview = await Promise.race([Promise.resolve(tool.approvalPreview?.(call.args, ctx)), aborted]);
    } finally { signal.removeEventListener('abort', cancel); }
    await this.serial.run(async () => {
      if (signal.aborted || run.state.status !== 'running' || run.state.batch?.current?.id !== request.id) return;
      if (await this.skipSteeredBatch(run)) return;
      const latest = this.tools(run.state).find(candidate => candidate.name === call.name);
      if (!latest || latest.revision !== tool.revision) return;
      const batch = run.state.batch;
      const original = batch.assistant.calls[batch.results.length];
      const policy = stricter(this.toolPermission(run, latest, call, target), this.toolPermission(run, latest, original, originalTarget));
      if (policy === 'deny') {
        await this.answerBatch(run, '该操作被所有者的权限规则拒绝。', true, 'running', undefined, 'declined');
        return;
      }
      if (policy === 'allow' && !request.approvalReason) return;
      await this.commit(run, {status: 'approval', error: undefined, batch: {...run.state.batch!, current: {
        ...request, phase: 'approval', approvalPolicy: tool.approvalPolicy, approvalWorkspace: ctx.workspace, targets: approvalTargets(target), revision: tool.revision ?? null, writePreview,
      }}});
    });
  }

  private async runTool(run: Session, signal: AbortSignal): Promise<void> {
    const batch = run.state.batch;
    if (!batch || signal.aborted) return;
    const original = batch.assistant.calls[batch.results.length];
    let call = original;
    const answer = (content: string, error: boolean, waitingFor?: string, remember?: {key: string; session: string},
      approvalStatus?: ApprovalStatus, prepared?: Awaited<ReturnType<typeof saveToolOutput>>) => this.serial.run(async () => {
      if (signal.aborted || run.state.status !== 'running' || !run.state.batch) return;
      await this.answerBatch(run, content, error, 'running', waitingFor, approvalStatus, !error && tool?.pagedResult, prepared);
      if (!error && remember?.session === this.permissionSession) {
        const saved = this.rememberedPermissions.get(run.state.id) ?? new Set<string>();
        saved.add(remember.key);
        this.rememberedPermissions.set(run.state.id, saved);
      }
    });
    const tool = this.tools(run.state).find(candidate => candidate.name === call.name);
    if (call.inputError || !tool) {
      await answer(call.inputError ? 'Invalid tool arguments: ' + call.inputError : '工具不可用。', true);
      return;
    }
    let request: Pending = batch.current ?? {id: crypto.randomUUID(), phase: 'prepared', at: Date.now(), readOnly: tool.readOnly && !tool.mutatesWorkspace};
    if (!batch.current) {
      await this.serial.run(() => { signal.throwIfAborted(); return this.commit(run, {batch: {...run.state.batch!, current: request}}); });
    }
    const {id, scope, workspace} = run.state;
    const ctx = {runId: id, scope, workspace, signal};
    let recordingResult = false;
    let originalTarget: PermissionTarget;
    const attempt = async () => {
      originalTarget = await this.services.permissionTarget?.(workspace, original.name, original.args, tool);
      signal.throwIfAborted();
      const originalPolicy = () => this.toolPermission(run, tool, original, originalTarget);
      if (originalPolicy() === 'deny') {
        await answer('该操作被所有者的权限规则拒绝。', true, undefined, undefined, 'declined');
        return;
      }
      const policies = this.services.policies;
      // Bind the effective arguments to the approval. Resuming or approving never replays a transformation.
      if (request.phase === 'prepared' && !request.args && policies) {
        const {args} = await policies.before({runId: id, scope, tool: original.name, args: original.args}, signal);
        if (args !== original.args) {
          request = {...request, args};
          await this.serial.run(() => {
            signal.throwIfAborted();
            return this.commit(run, {batch: {...run.state.batch!, current: request}});
          });
        }
      }
      if (request.args) call = {...original, args: request.args};
      const target = call === original ? originalTarget : await this.services.permissionTarget?.(workspace, call.name, call.args, tool);
      const owner = () => stricter(originalPolicy(), this.toolPermission(run, tool, call, target));
      const action = owner();
      const evaluation = policies ? await policies.evaluate({runId: id, scope, tool: call.name, args: call.args, action,
        readOnly: request.readOnly, targets: approvalTargets(target)}, signal) : {action};
      signal.throwIfAborted();
      if (evaluation.action === 'deny') {
        await answer(evaluation.reason ?? '该操作被权限规则拒绝。', true, undefined, undefined, 'declined');
        return;
      }
      if (evaluation.action === 'ask' && !request.approvalReason) {
        request = {...request, approvalReason: evaluation.reason ?? (action === 'allow' ? '插件要求所有者确认此操作。' : undefined)};
      }
      const previous = run.state.directories ?? [];
      const touched = await this.services.touch?.(workspace, tool, call.args, signal) ?? [];
      const rules = this.services.workspaceRules && tool.mutatesWorkspace && tool.permissionTarget?.path
        ? await this.services.workspaceRules(workspace, touched, signal) : [];
      const knownRules = new Set(run.state.context?.dynamic);
      const unseenRules = rules.some(rule => !knownRules.has(rule));
      const start = await this.serial.run(async () => {
        signal.throwIfAborted();
        if (await this.skipSteeredBatch(run)) return;
        const latest = this.tools(run.state).find(candidate => candidate.name === call.name);
        if (touched.some(dir => !previous.includes(dir))) await this.commit(run, {directories: [...new Set([...previous, ...touched])]});
        if (!latest) { await this.answerBatch(run, '工具不可用。', true); return; }
        if (latest.revision !== tool.revision) return; // Recompute targets with the new declaration.
        const policy = stricter(owner(), evaluation.action);
        if (policy === 'deny') {
          await this.answerBatch(run, '该操作被所有者的权限规则拒绝。', true, 'running', undefined, 'declined');
          return;
        }
        if (unseenRules) {
          await this.commit(run, {batch: undefined, waitingFor: undefined, error: undefined}, this.completeBatch(run.state.batch!,
            '发现新的或更新后的项目指令，本批次剩余操作未执行。请根据下一轮提供的项目指令重新判断。'));
          return;
        }
        if (call.name === 'ask_owner') {
          nonempty(call.args.question, '问题');
          await this.commit(run, {status: 'question', batch: {...run.state.batch!, current: {...request, phase: 'question'}}});
          return;
        }
        const approved = request.phase === 'approved';
        const targets = approvalTargets(target);
        if (approved && (request.approvalWorkspace !== workspace || request.revision !== (latest.revision ?? null)
            || JSON.stringify(request.targets) !== JSON.stringify(targets))) {
          return {approval: latest, target, request: await this.renewApproval(run, latest, '工作区、工具或目标已变化，原批准已失效。请重新核对后批准。')};
        }
        if (!approved && (policy === 'ask' || request.approvalReason)) return {approval: latest, target, request};
        const active = {...request, phase: 'executing' as const, targets, readOnly: latest.readOnly && !latest.mutatesWorkspace};
        await this.commit(run, {batch: {...run.state.batch!, current: active}});
        signal.throwIfAborted();
        const completion = call.name === 'subagent_wait'
          ? this.waitFor(id, nonempty(call.args.runId, '子代理 ID'))
          : latest.execute(call.args, {...ctx, approvedVersions: approved ? request.writePreview?.versions : undefined,
            recordFileChanges: changes => this.sessions.has(id) ? saveFileChanges(this.store, id,
              {id: request.id, workspace, changes, at: Date.now()}) : Promise.resolve()})
              .then(value => ({content: serializeResult(value), error: latest.resultFailed?.(value), waitingFor: undefined}));
        const remember = approved && request.remember === this.permissionSession
          ? {key: this.permissionKey(run.state, call, targets, latest), session: this.permissionSession} : undefined;
        return {completion, remember};
      });
      if (start?.completion) {
        let response: Awaited<typeof start.completion>;
        try {
          response = await start.completion;
        } catch (error) {
          if (request.phase === 'approved' && error instanceof ApprovalBaselineChanged && !error.readAgain) {
            return this.serial.run(async () => {
              if (signal.aborted || run.state.status !== 'running') return;
              const latest = this.tools(run.state).find(candidate => candidate.name === call.name);
              if (!latest) { await this.answerBatch(run, '工具不可用。', true); return; }
              return {approval: latest, target, request: await this.renewApproval(run, latest, '文件在批准后已变化，原批准已失效。请核对新的差异。')};
            });
          }
          throw error;
        }
        recordingResult = true;
        signal.throwIfAborted();
        const error = response.error === true, pagedResult = !error && Boolean(tool.pagedResult);
        const info = {runId: id, scope, tool: call.name};
        const {content} = await policies?.after({...info, args: call.args, content: response.content, error, pagedResult}, signal) ?? response;
        // Archive the unmodified result, even if middleware has already condensed it.
        const full = response.content.length > toolOutputPreviewSize ? response.content : content;
        const saved = !pagedResult && full.length > toolOutputPreviewSize
          ? await saveToolOutput(this.store, id, request.id, full, content) : undefined;
        if (saved && policies) saved.preview = await policies.output({...info, content, preview: saved.preview, output: saved.output}, signal);
        await answer(content, error, response.waitingFor, start.remember, undefined, saved);
      }
      if (start?.approval) return {approval: start.approval, target: start.target, request: start.request};
    };
    try {
      const key = tool.mutatesWorkspace && call.name !== 'shell' && this.services.workspaceKey ? await this.services.workspaceKey(workspace) : undefined;
      const next = key ? await this.write(key, signal, attempt) : await attempt();
      if (next) await this.promptApproval(run, call, next.approval, next.request, next.target, originalTarget, signal);
    } catch (error) {
      if (recordingResult) throw error;
      if (error instanceof ApprovalBaselineChanged && error.readAgain) {
        await answer(`文件版本已变化（${error.readAgain}），本次操作未写入。请先重新读取文件，再按当前内容提出新的修改。`,
          true, undefined, undefined, 'expired');
        return;
      }
      const unknown = error instanceof Error && 'uncertain' in error && error.uncertain === true
        ? unknownEffect(run.state, errorText(error)) : undefined;
      if (unknown) {
        await this.serial.run(async () => {
          if (signal.aborted || run.state.status !== 'running' || !run.state.batch) return;
          await this.commit(run, {status: 'paused', error: unknown, uncertainOutcome: true, batch: undefined},
            this.completeBatch(run.state.batch, '后续操作未执行。', unknown));
        });
      } else await answer(errorText(error), true);
    }
  }

  private permissionKey(state: RunState, call: Assistant['calls'][number], targets: string[] | undefined, tool: Tool): string {
    return permissionFingerprint({runId: state.id, workspace: state.workspace, sessionId: tool.revision ?? 'nexus'},
      {tool: call.name, args: call.args, targets, approvalPolicy: tool.approvalPolicy});
  }

  private async write<T>(key: string, signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this.writes.set(key, tail);
    let cancel!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(signal.reason); signal.addEventListener('abort', cancel, {once: true});
    });
    try { signal.throwIfAborted(); await Promise.race([previous, aborted]); signal.throwIfAborted(); return await operation(); }
    finally {
      signal.removeEventListener('abort', cancel); release();
      void tail.then(() => { if (this.writes.get(key) === tail) this.writes.delete(key); });
    }
  }
}
