import type { EmbeddingProfile, Message, ModelProfile, Protocol, TokenUsage, ToolCall, ToolDefinition } from '../model/index.js';
import type { ToolResult } from '../model/types.js';
import type { PluginHook, PluginManifest, ToolMetadata } from '../plugins/index.js';
import type { ApprovalPolicy, PermissionRule, RememberedScope } from './permission.js';

export type Scope = 'main' | 'work' | 'child';
export type Status = 'idle' | 'queued' | 'running' | 'approval' | 'question' | 'waiting' | 'paused' | 'done' | 'cancelled' | 'failed';
export type Permissions = 'ask' | 'allow';
export type WakePolicy = 'off' | 'notify' | 'run';
export type InputDelivery = 'steer' | 'after_turn';

export interface Provider {
  id: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
}

export type ConfiguredProfile<T> = T & {providerId?: string; label?: string};

export interface Source {
  kind: 'owner' | 'work' | 'wake' | 'system';
  channelId: string;
  at: number;
  reference?: string;
  workEvent?: WorkEvent;
}

export interface WorkEvent {
  id: string;
  runId: string;
  title: string;
  status: Status;
  detail: string;
  at: number;
}

export interface Attachment {
  id: string;
  name: string;
  mediaType: string;
  size: number;
}

export type History = (Message | {role: 'event'; text: string}) & {
  source?: Source; files?: Attachment[]; queuedId?: string; delivery?: InputDelivery;
};
export type HistoryView = Omit<History, 'attachments' | 'native' | 'source' | 'files' | 'queuedId'> & {
  id?: string;
  text?: string;
  calls?: ToolCall[];
  results?: ToolResult[];
  attachments?: Attachment[];
  source?: Source;
  thinking?: string;
  incomplete?: boolean;
  usage?: TokenUsage;
};

export interface HistoryPage {
  messages: HistoryView[];
  start: number;
  total: number;
  version: number;
}

export interface RequestView {
  id: string;
  kind: 'approval' | 'question';
  name: string;
  args: Record<string, unknown>;
  scope: Scope;
  workspace: string;
  at: number;
  canRemember?: boolean;
  rememberScope?: RememberedScope;
  reason?: string;
  process?: string;
  writePreview?: {text: string; truncated: boolean; versions?: Record<string, string>; files?: FileDiff[]};
}

export interface FileDiff {
  path: string;
  before: string | null;
  after: string | null;
  truncated?: boolean;
  beforeUnavailable?: boolean;
  beforeBinary?: boolean;
  afterBinary?: boolean;
}

export interface CommandOutcome {
  status: 'running' | 'exited' | 'stopped' | 'timed_out' | 'failed' | 'unknown';
  exitCode: number | null;
  signal: string | null;
  finishedAt?: number;
  error?: string;
  logTruncated?: boolean;
}

export interface FileChange {
  path: string;
  before: string | null;
  after: string | null;
  afterVersion?: string;
  mode?: number;
  beforeBinary?: string;
  beforeUnavailable?: boolean;
}

export interface WorkStep {
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'blocked';
  verification: 'unverified' | 'verified' | 'failed' | 'unknown';
  evidence: string[];
}

export interface WorkProgress {
  goal: string;
  constraints: string;
  steps: WorkStep[];
  summary: string;
  blocked: string;
  nextStep: string;
  decisions?: string[];
  evidence?: {source: string; summary: string; status: WorkStep['verification']; limitations?: string}[];
}

export interface RunView {
  mode?: 'inspect' | 'execute';
  activeTool?: string;
  approvedTool?: {id: string; name: string; phase: 'approved' | 'executing'};
  canResume?: boolean;
  uncertainOutcome?: boolean;
  retryAt?: number;
  interruptedOutput?: {text: string; thinking?: string};
  id: string;
  turnId?: string;
  scope: Scope;
  title: string;
  workspace: string;
  status: Status;
  created?: number;
  parentId?: string;
  modelId?: string;
  modelEffort?: string | null;
  error?: string;
  work?: WorkProgress;
  result?: string;
  history: HistoryView[];
  historyStart: number;
  historyCount: number;
  historyVersion: number;
  compressedThrough: number;
  canUndo: boolean;
  usage?: TokenUsage;
  archived?: boolean;
  inbox: HistoryView[];
  stream?: string;
  thinkingStream?: string;
  pending?: RequestView;
  waitingFor?: string;
}

export interface Settings {
  mode: Permissions;
  stepBudget?: number;
  permissionRules?: PermissionRule[];
  mainModelId?: string;
  mainEffort?: string | null;
  enterToSend?: boolean;
  embeddingId?: string;
  workspace: string;
  principles: string;
}

export interface PluginView {
  manifest: PluginManifest;
  enabled: boolean;
  available: boolean;
  config: Record<string, unknown>;
  secretKeys: string[];
  wakePolicy: WakePolicy;
  disabledHooks?: PluginHook[];
}

export interface Notification {
  id: string;
  text: string;
  at: number;
  source: Source;
}

export interface Project {
  id: string;
  name: string;
  workspace: string;
}

export interface EntityProfile {
  id: string;
  name: string;
  color?: string;
  createdAt: number;
}

export interface SlotView {
  name: string;
  label: string;
  pluginId: string | null;
  candidates: {id: string; name: string}[];
}

export interface Snapshot {
  needsOnboarding?: boolean;
  entity?: EntityProfile;
  entities?: EntityProfile[];
  epoch: string;
  seq: number;
  platform: 'desktop' | 'android';
  settings: Settings;
  providers: (Provider & {hasKey: boolean})[];
  models: (ConfiguredProfile<ModelProfile> & {hasKey: boolean})[];
  embeddings: (ConfiguredProfile<EmbeddingProfile> & {hasKey: boolean})[];
  embeddingId?: string;
  runs: RunView[];
  plugins: PluginView[];
  slots?: SlotView[];
  samples: {id: string; name: string}[];
  notifications: Notification[];
  projects: Project[];
}

export interface ChannelEvent {
  epoch: string;
  seq: number;
  type: 'state' | 'delta' | 'thinking' | 'reset';
  runId?: string;
  text?: string;
}

export interface Channel {
  call<T = unknown>(action: string, input?: unknown, signal?: AbortSignal): Promise<T>;
  subscribe(listener: (event: ChannelEvent) => void): () => void;
}

export interface ToolContext {
  runId: string;
  scope: Scope;
  workspace: string;
  signal: AbortSignal;
  approvedVersions?: Readonly<Record<string, string>>;
  recordFileChanges?(changes: FileChange[]): Promise<void>;
  recordProcess?(id: string): Promise<void>;
}

export interface Tool extends ToolDefinition, ToolMetadata {
  approvalPolicy?: ApprovalPolicy;
  /** Trusted extractor for operations affecting several workspace paths. */
  workspacePaths?(args: Record<string, unknown>): string[];
  readOnly: boolean;
  mutatesWorkspace: boolean;
  revision?: string;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown>;
  approvalPreview?(args: Record<string, unknown>, ctx: ToolContext): Promise<RequestView['writePreview']>;
  resultFailed?(value: unknown): boolean;
}

export interface WebDocument {
  truncated?: boolean;
  encoding?: 'base64';
  url: string;
  status: number;
  contentType: string;
  body: string;
}

export interface WebPost { json: string }
export type WebRead = (url: string, headers: Record<string, string>, signal?: AbortSignal, post?: WebPost, options?: import('./plugin-network.js').WebOptions) => Promise<WebDocument>;

export interface ContextView {
  static: string[];
  dynamic: string[];
  tools: string[];
  toolDefinitions?: ToolDefinition[];
  messages?: HistoryView[];
  historyCount: number;
  estimatedSegments?: {system: number; tools: number; history: number; total: number};
  estimatedInputTokens?: number;
  contextWindow?: number;
  maxOutputTokens?: number;
  model?: string;
  at?: number;
  preview?: boolean;
  checkpoint?: { through: number; summary: string; at: number; pluginId?: string; state?: unknown; toolOutputs?: import('../model/types.js').ToolOutputReference[];
    activeInputs?: Extract<History, {role: 'user' | 'event'}>[] };
}
