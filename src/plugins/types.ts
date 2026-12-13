// Built-in policies also supply the default registry for standalone package validation.
export const builtinCapabilities = {
  'store.get': {readOnly: true, prompt: true, local: true},
  'store.list': {readOnly: true, prompt: true, local: true},
  'store.set': {readOnly: false, migration: true},
  'store.batch': {readOnly: false, migration: true},
  'store.search': {readOnly: true, prompt: true, local: true, maxCalls: 32},
  'vector.upsert': {readOnly: false, migration: true},
  'vector.search': {readOnly: true, prompt: true, local: true, maxCalls: 32},
  'vector.delete': {readOnly: false, migration: true},
  'events.emit': {readOnly: false},
  'services.call': {readOnly: false},
  'net.fetch': {readOnly: true, maxCalls: 16},
  'config.get': {readOnly: true, prompt: true, local: true},
  'secret.get': {readOnly: true},
  'web.read': {readOnly: true},
  'model.generate': {readOnly: true, maxCalls: 2},
  'model.embed': {readOnly: true, prompt: true, preview: false},
  'wake.schedule': {readOnly: false},
  'wake.request': {readOnly: false},
} as const;
export const CAPABILITIES = Object.keys(builtinCapabilities) as (keyof typeof builtinCapabilities)[];
export type PluginCapability = string;
export type PluginScope = 'main' | 'work' | 'child';
export interface PluginToolContext {
  runId: string;
  scope: PluginScope;
  workspace: string;
}
export type PluginHook = string;
export type PluginPromptSlot = string;

export interface ToolMetadata {
  pagedResult?: boolean;
  permissionTarget?: {field: string; fallbackField?: string; path?: boolean};
}

export interface PluginAction {
  name: string;
  handler: string;
  readOnly: boolean;
  permissionTarget?: ToolMetadata['permissionTarget'];
}

export interface PluginMiddleware {
  name: string;
  handler: string;
  priority?: number;
}

export interface PluginField {
  key: string;
  label: string;
  type: 'text' | 'password' | 'number' | 'boolean' | 'select';
  options?: string[];
  visibleWhen?: { key: string; equals: unknown };
}

export interface RecordField {
  key: string;
  label: string;
  type: 'text' | 'textarea' | 'select' | 'boolean' | 'number' | 'datetime';
  options?: string[];
  required?: boolean;
}

/** Pages are data for the host UI. Strings are displayed as text, never HTML. */
export interface PluginPage {
  id: string;
  title: string;
  description?: string;
  fields?: string[];
  records?: {
    listTool: string; readTool: string; removeTool?: string;
    createTool?: string; updateTool?: string; label?: string;
    filters?: RecordField[]; fields?: RecordField[];
  };
}

export interface PluginTool extends ToolMetadata {
  name: string;
  handler: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  mutatesWorkspace: boolean;
  scopes?: PluginScope[];
}

export type McpTemplate = {id: string} & (
  | {transport: 'http'; url: string}
  | {transport: 'stdio'; command: string; args?: string[]}
);

export interface PluginCard {
  title: string;
  text?: string;
  rows?: {label: string; value: string}[];
}

export interface PluginManifest {
  commands?: {name: string; description: string; action: string}[];
  panels?: {title: string; action: string}[];
  mcpTemplates?: McpTemplate[];
  attachmentTypes?: string[];

  id: string;
  name: string;
  version: string;
  desktopOnly?: boolean;
  apiVersion?: string | number;
  capabilities?: PluginCapability[];
  optionalCapabilities?: PluginCapability[];
  networkDomains?: string[];
  subscriptions?: Record<string, string>;
  services?: Record<string, string>;
  slots?: Record<string, string>;
  middleware?: PluginMiddleware[];
  actions?: PluginAction[];
  extensions?: Record<string, unknown>;
  [extension: string]: unknown;
  fields?: PluginField[];
  pages?: PluginPage[];
  tools?: PluginTool[];
  hooks?: Partial<Record<PluginHook, string>>;
  prompts?: Partial<Record<PluginPromptSlot, string>>;
  identityMode?: 'append' | 'replace';
}

/** A portable JSON file. Source assigns handlers to globalThis.nexusPlugin. */
export interface PluginPackage {
  manifest: PluginManifest;
  source: string;
  skills?: PackagedSkill[];
}

export interface PackagedSkill {
  name: string;
  description: string;
  when?: string;
  content: string;
  resources?: Record<string, string>;
}

/** Host functions can use the signal to cancel pending I/O on timeout or stop. */
export type PluginHost = Partial<Record<PluginCapability, (input: unknown, signal?: AbortSignal) => Promise<unknown>>>;

export interface PluginSandboxOptions {
  timeoutMs?: number;
  /** Cumulative time spent executing guest code, excluding host waits. */
  cpuTimeMs?: number;
  memoryLimitBytes?: number;
  maxResultBytes?: number;
  maxHostCalls?: number;
}
