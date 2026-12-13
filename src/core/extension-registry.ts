import { builtinCapabilities, type PluginManifest } from '../plugins/index.js';
import { extensionName } from '../plugins/validate.js';
import { row, type Storage } from './storage.js';

interface CapabilityPolicy {
  readOnly: boolean;
  prompt?: boolean;
  local?: boolean;
  preview?: boolean;
  migration?: boolean;
  maxCalls?: number;
}
export interface Capability extends CapabilityPolicy {
  invoke(input: unknown, signal: AbortSignal, pluginId: string): Promise<unknown>;
}

type Slot<T = unknown> = {
  label?: string;
  access?: 'local' | 'readOnly' | 'isolated';
  accepts?(manifest: PluginManifest): boolean;
  matches?(input: T, manifest: PluginManifest): boolean;
  default(input: T, signal: AbortSignal): Promise<unknown>;
  /** Project host-only inputs to the sandbox JSON boundary. */
  payload?(input: T, pluginId: string): unknown;
} & ({validate(output: unknown, input: T): boolean} | {
  /** Validate and reconstruct the trusted result, throwing if the proposal is invalid. */
  resolve(output: unknown, input: T, pluginId: string): Promise<unknown>;
});

type PromptPhase = 'static' | 'dynamic';
interface PromptSources {owner: string[]; persona: string[]; rules: string[]; work: string[]}
interface PromptPolicy {
  blocks?(sources: PromptSources): string[];
  replace?(manifest: PluginManifest): boolean;
  failure?: string;
}
type PipelineAccess = 'local' | 'readOnly';
type HookPolicy = 'propagate' | 'notify';

function register<T>(map: Map<string, T>, name: string, value: T) {
  extensionName(name, 'extension');
  if (map.has(name)) throw new Error(`扩展点已经注册：${name}`);
  map.set(name, value);
}

/** Each entity owns its host registrations. A package can declare consumers, never grant itself access. */
export class ExtensionRegistry {
  private readonly capabilities = new Map<string, CapabilityPolicy | Capability>(Object.entries(builtinCapabilities));
  private readonly hooks = new Map<string, HookPolicy>([
    ['before_turn', 'propagate'], ['after_turn', 'notify'],
    ['before_model_call', 'propagate'], ['after_model_call', 'notify'],
    ['before_compaction', 'notify'], ['after_compaction', 'notify'],
    ['on_install', 'notify'], ['on_upgrade', 'notify'],
    ['on_scheduled_wake', 'propagate'], ['on_restore', 'notify'],
  ]);
  private readonly prompts = new Map<string, PromptPhase>();
  private readonly promptPolicies = new Map<string, PromptPolicy>();
  private readonly pipelines = new Map<string, PipelineAccess>();

  constructor() {
    this.registerPrompt('principles', 'static', {blocks: sources => sources.owner});
    this.registerPrompt('identity', 'static', {blocks: sources => sources.persona, replace: manifest => manifest.identityMode === 'replace'});
    this.registerPrompt('permissions', 'static', {blocks: sources => sources.rules});
    this.registerPrompt('recall', 'dynamic', {failure: '记忆召回'});
    this.registerPrompt('observation', 'dynamic', {blocks: sources => sources.work});
  }

  private readonly slots = new Map<string, Slot>();

  registerCapability(name: string, capability: Capability) { register(this.capabilities, name, capability); }
  registerHook(name: string, policy: HookPolicy = 'notify') { register(this.hooks, name, policy); }
  registerPrompt(name: string, phase: PromptPhase = 'dynamic', policy: PromptPolicy = {}) {
    register(this.prompts, name, phase);
    this.promptPolicies.set(name, policy);
  }
  promptPolicy(name: string) { return this.promptPolicies.get(name); }
  registerMiddleware(name: string, access: PipelineAccess = 'local') { register(this.pipelines, name, access); }
  pipelineAccess(name: string) { return this.pipelines.get(name); }
  registerSlot<T = unknown>(name: string, slot: Slot<T>) { register(this.slots, name, slot); }
  acceptsSlot(name: string, manifest: PluginManifest) {
    return this.slots.get(name)?.accepts?.(manifest) ?? true;
  }
  slotNames() { return this.slots.keys(); }

  get capabilityPolicies(): ReadonlyMap<string, CapabilityPolicy | Capability> { return this.capabilities; }
  hookPolicy(name: string) { return this.hooks.get(name); }
  get promptSlots(): ReadonlyMap<string, PromptPhase> { return this.prompts; }
  slot(name: string) {
    const slot = this.slots.get(name);
    if (!slot) throw new Error(`未注册的策略插槽：${name}`);
    return slot;
  }
}

const prefix = 'extensions:slot:';
export class SlotBindings {
  private readonly bindings = new Map<string, string>();

  constructor(private readonly store: Storage) {}

  async load() {
    for (const [key, value] of await this.store.list(prefix)) this.bindings.set(key.slice(prefix.length), JSON.parse(value));
  }

  get(name: string) { return this.bindings.get(name); }

  async set(name: string, id: string | null) {
    await this.store.set([id === null ? [prefix + name, null] : row(prefix + name, id)]);
    if (id === null) this.bindings.delete(name);
    else this.bindings.set(name, id);
  }

  // Include removals in the same write as the installation change, including slots unknown to this host.
  async update(entries: [string, string | null][], id: string, keep?: Record<string, string>) {
    const removed = [...this.bindings].filter(([name, owner]) => owner === id && !(keep && Object.hasOwn(keep, name)));
    await this.store.set([...entries, ...removed.map(([name]): [string, null] => [prefix + name, null])]);
    for (const [name] of removed) this.bindings.delete(name);
  }
}
