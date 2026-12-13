import {bundledCorrection} from '../plugins/samples.js';
import {historyChanges, links, displaced, type HistoryChange} from './history-links.js';
import { parsePackage } from '../plugins/validate.js';
import { unpackPlugin, pluginZipLimit } from '../plugins/archive.js';
import { PluginSandbox, validatePackage, builtinCapabilities, type PluginHook, type PluginHost, type PluginPackage, type PluginPromptSlot } from '../plugins/index.js';
import { checkedWebUrl, fetchRequest, webHeaders } from './plugin-network.js';
import { PluginData, fieldKey, dataPrefix, vectorPrefix } from './plugin-data.js';
import type { RunServices } from './runs.js';
import { bytes, errorText, flag, nonempty, object, string, type Input } from './input.js';
import { get, row, Serial, type Storage } from './storage.js';
import type { PluginView, Scope, SlotView, Tool, WebDocument, WebRead } from './types.js';
import { ExtensionRegistry, SlotBindings } from './extension-registry.js';
import { evaluatePermission } from './policies.js';
import { decidePermission, stricter, type PermissionRequest } from './permission.js';

interface Installation {
  package: PluginPackage;
  enabled: boolean;
  config: Input;
  secretRefs: Record<string, string>;
  wakePolicy: PluginView['wakePolicy'];
  revision: string;
  disabledHooks?: PluginHook[];
  pendingMigration?: {hook: 'on_install' | 'on_upgrade'; previousVersion: string | null};
}

interface HookReport {
  hook: PluginHook;
  at: number;
  runId?: string;
  status: 'completed' | 'failed' | 'cancelled';
}

interface Chain {path: string[]; budget: {remaining: number}}
type Use = 'isolated' | 'migration' | 'localPreview' | 'local' | 'preview' | 'hook' | 'prompt' | 'readOnly' | 'tool';
type RecordAction = 'list' | 'read' | 'remove' | 'create' | 'update';
export interface KeyedWake {
  key: string;
  record?: {key: string; next: string; expected: string | null};
}

export interface ExtensionServices {
  readWeb?: WebRead;
  pluginTimeoutMs?: number;
  generate?(runId: string, pluginId: string, input: Input, signal: AbortSignal): Promise<{text: string}>;
  permissionTarget?: RunServices['permissionTarget'];
  permissions?(): Pick<PermissionRequest, 'mode' | 'rules'>;
  notify?(message: string): Promise<void>;
  embed(text: string, signal?: AbortSignal): Promise<number[]>;
  schedule(id: string, at: number | null, reason: string, keyed?: KeyedWake, signal?: AbortSignal): Promise<unknown>;
  wake(id: string, reason: string, signal?: AbortSignal): Promise<unknown>;
}

const packageKey = (id: string) => `plugin:${id}`;
type WebPage = {at: number; url: string; revision: string; response: WebDocument};

export class Extensions {
  readonly registry = new ExtensionRegistry();
  private readonly data: PluginData;
  private readonly bindings: SlotBindings;
  private readonly sandbox: PluginSandbox;
  private readonly running = new Map<string, Set<AbortController>>();
  private readonly installed = new Map<string, Installation>();
  private readonly samples = new Map<string, PluginPackage>();
  private readonly hookReports = new Map<string, HookReport[]>();
  private readonly writes = new Serial();
  private readonly webPages = new Map<string, WebPage>();

  constructor(
    private readonly platform: 'desktop' | 'android',
    private readonly store: Storage,
    private readonly secrets: Pick<Storage, 'get' | 'set'>,
    private readonly services: ExtensionServices,
  ) {
    this.data = new PluginData(store);
    this.bindings = new SlotBindings(store);
    this.sandbox = new PluginSandbox({timeoutMs: services.pluginTimeoutMs});
  }

  async load(samples: unknown[]): Promise<void> {
    await this.bindings.load();
    const revisions = new Set<string>();
    for (const [key, raw] of await this.store.list('plugin:')) {
      const id = key.slice('plugin:'.length);
      // Let restore roll back a damaged installation instead of partially mounting the backup.
      const install = JSON.parse(raw) as Installation;
      if (install.package?.manifest?.id !== id) throw new Error('安装键与 manifest.id 不一致');
      // Unknown required capabilities stay installed but unavailable on this platform.
      install.package = parsePackage(install.package);
      if (typeof install.enabled !== 'boolean') throw new Error('无效的插件启用状态');
      if (install.pendingMigration && !['on_install', 'on_upgrade'].includes(install.pendingMigration.hook)) {
        throw new Error('无效的插件迁移钩子');
      }
      if (typeof install.revision !== 'string' || !install.revision || revisions.has(install.revision)) {
        install.revision = crypto.randomUUID();
      }
      revisions.add(install.revision);
      install.secretRefs = Object.fromEntries(Object.entries(install.secretRefs ?? {}).filter(([, ref]) =>
        typeof ref === 'string' && ref.startsWith('plugin:' + id + ':')));
      for (const [field, ref] of Object.entries(install.secretRefs)) {
        if (await this.secrets.get(ref) === null) delete install.secretRefs[field];
      }
      this.installed.set(id, install);
    }
    for (const install of this.installed.values()) if (install.pendingMigration) await this.migrate(install);
    for (const sample of samples) {
      const pack = validatePackage(sample, this.registry.capabilityPolicies);
      this.samples.set(pack.manifest.id, pack);
      const installed = this.installed.get(pack.manifest.id);
      const correction = installed && await bundledCorrection(installed.package, pack);
      if (installed && correction) {
        await this.save(pack.manifest.id, {...installed, package: correction, revision: crypto.randomUUID()});
      }
    }
  }

  counts() {
    return [...this.samples.values()].map(({manifest}) => ({id: manifest.id, name: manifest.name}));
  }

  async installDefaults(builtins: readonly string[], signal?: AbortSignal): Promise<void> {
    if (!this.samples.size || await this.store.get('extensions:defaults-installed') !== null) return;
    for (const [id, pack] of this.samples) {
      if (this.installed.has(id)) continue;
      const supported = (this.platform === 'desktop' || !pack.manifest.desktopOnly)
        && (pack.manifest.capabilities ?? []).every(name => this.registry.capabilityPolicies.has(name));
      if (!supported) continue;
      await this.install({sampleId: id}, builtins, signal);
    }
    await this.store.set([['extensions:defaults-installed', '1']]);
  }

  mcpTemplate(id: string, serverId: string) {
    const install = this.require(id);
    if (!install.enabled || !this.available(install)) return;
    const template = install.package.manifest.mcpTemplates?.find(server => server.id === serverId);
    return template && structuredClone(template);
  }

  views(): PluginView[] {
    return [...this.installed.values()].map(install => ({
      manifest: structuredClone(install.package.manifest),
      enabled: install.enabled,
      available: this.available(install),
      config: structuredClone(install.config),
      secretKeys: Object.keys(install.secretRefs),
      wakePolicy: install.wakePolicy,
      disabledHooks: install.disabledHooks?.slice(),
    }));
  }

  private require(id: string): Installation {
    const install = this.installed.get(id);
    if (!install) throw new Error(`找不到插件 ${id}`);
    return install;
  }

  private available(install: Installation): boolean {
    const {desktopOnly, capabilities} = install.package.manifest;
    return (this.platform === 'desktop' || !desktopOnly)
      && (capabilities ?? []).every(name => this.registry.capabilityPolicies.has(name));
  }

  private active(): Installation[] {
    return [...this.installed.values()].filter(install => install.enabled && this.available(install));
  }

  private async save(id: string, install: Installation): Promise<void> {
    await this.writes.run(async () => {
      const manifest = install.package.manifest;
      const keep = install.enabled && this.available(install)
        ? Object.fromEntries(Object.entries(manifest.slots ?? {}).filter(([name]) =>
          this.registry.acceptsSlot(name, manifest))) : undefined;
      await this.bindings.update([row(packageKey(id), install)], id, keep);
      const previous = this.installed.get(id);
      this.installed.set(id, install);
      if (previous && previous.revision !== install.revision) this.invalidate(previous);
    });
  }

  // A keyed wake can atomically update a plugin record in the same SQLite transaction.
  scheduleWrite<T>(id: string, keyed: KeyedWake | undefined, signal: AbortSignal | undefined, write: () => Promise<T>) {
    return this.writes.run(async () => {
      signal?.throwIfAborted();
      const result = await write();
      if (keyed?.record) this.data.changed(dataPrefix(id), [[keyed.record.key, keyed.record.next]]);
      return result;
    });
  }

  private invalidate(install: Installation) {
    for (const controller of this.running.get(install.revision) ?? []) controller.abort(new Error('插件已停用或版本已变化'));
    for (const [key, page] of this.webPages) if (page.revision === install.revision) this.webPages.delete(key);
  }

  validateInstall(data: unknown, builtins: readonly string[]): PluginPackage {
    const pack = validatePackage(data, this.registry.capabilityPolicies);
    const {id, tools} = pack.manifest;
    const commands = new Set([...this.installed.values()].filter(item => item.package.manifest.id !== id)
      .flatMap(item => item.package.manifest.commands?.map(command => command.name) ?? []));
    for (const command of pack.manifest.commands ?? []) {
      if (commands.has(command.name)) throw new Error('快捷指令已注册：/' + command.name);
    }
    const otherNames = new Set([...builtins, ...[...this.installed.values()]
      .filter(value => value.package.manifest.id !== id)
      .flatMap(value => value.package.manifest.tools?.map(tool => tool.name) ?? [])]);
    for (const tool of tools ?? []) {
      if (otherNames.has(tool.name)) throw new Error(`工具名称已经注册：${tool.name}`);
    }
    return pack;
  }

  async install(input: Input, builtins: readonly string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if ([input.package, input.sampleId, input.zipBase64].filter(item => item !== undefined).length > 1) {
      throw new Error('请只提供一种插件来源');
    }
    let data = input.package;
    if (input.zipBase64 !== undefined) {
      const zip = string(input.zipBase64, '插件 ZIP');
      if (zip.length > Math.ceil(pluginZipLimit / 3) * 4) throw new Error('插件 ZIP 超过 4 MiB');
      data = unpackPlugin(bytes(zip));
    }
    const pack = input.sampleId === undefined ? validatePackage(data, this.registry.capabilityPolicies) : this.samples.get(nonempty(input.sampleId, '样本插件'));
    if (!pack) throw new Error('找不到样本插件');
    const {id, tools} = pack.manifest;
    const commands = new Set([...this.installed.values()].filter(item => item.package.manifest.id !== id)
      .flatMap(item => item.package.manifest.commands?.map(command => command.name) ?? []));
    for (const command of pack.manifest.commands ?? []) {
      if (commands.has(command.name)) throw new Error('快捷指令已注册：/' + command.name);
    }
    const otherNames = new Set([...builtins, ...[...this.installed.values()]
      .filter(value => value.package.manifest.id !== id)
      .flatMap(value => value.package.manifest.tools?.map(tool => tool.name) ?? [])]);
    for (const tool of tools ?? []) {
      if (otherNames.has(tool.name)) throw new Error(`工具名称已经注册：${tool.name}`);
    }
    const existing = this.installed.get(id);
    // Several upgrades may arrive while disabled. Migrate from the version that actually wrote the data.
    const previousVersion = existing?.pendingMigration ? existing.pendingMigration.previousVersion : existing?.package.manifest.version ?? null;
    const hook = previousVersion === null ? 'on_install' : previousVersion !== pack.manifest.version ? 'on_upgrade' : undefined;
    const install: Installation = {
      pendingMigration: hook && pack.manifest.hooks?.[hook] ? {hook, previousVersion} : undefined,
      package: pack, enabled: existing?.enabled ?? true, config: existing?.config ?? {},
      secretRefs: existing?.secretRefs ?? {}, wakePolicy: existing?.wakePolicy ?? 'off',
      disabledHooks: existing?.disabledHooks?.filter(hook => Boolean(pack.manifest.hooks?.[hook])),
      revision: crypto.randomUUID(),
    };
    await this.save(id, install);
    await this.migrate(install, signal);
  }

  private async migrate(install: Installation, signal?: AbortSignal) {
    const pending = install.pendingMigration;
    if (!pending || !install.enabled || !this.available(install)) return;
    const {id, version} = install.package.manifest;
    try {
      await this.hook(pending.hook, {pluginId: id, previousVersion: pending.previousVersion, version}, signal, id);
      signal?.throwIfAborted();
      const {pendingMigration: _done, ...updated} = install;
      if (this.installed.get(id) === install) await this.save(id, updated);
    } catch (error) {
      signal?.throwIfAborted();
      await this.report(`插件 ${id} 的 ${pending.hook} 迁移失败：${errorText(error)}`);
    }
  }

  async enable(id: string, enabled: boolean, signal?: AbortSignal): Promise<void> {
    const install = this.require(id);
    if (enabled && !this.available(install)) throw new Error('当前平台不支持该插件或缺少必需能力');
    const next = {...install, enabled, revision: crypto.randomUUID()};
    await this.save(id, next);
    if (enabled) await this.migrate(next, signal);
  }

  async enableHook(id: string, hook: PluginHook, enabled: boolean): Promise<void> {
    const install = this.require(id);
    if (!install.package.manifest.hooks || !Object.hasOwn(install.package.manifest.hooks, hook)) throw new Error('找不到插件钩子');
    const disabled = new Set(install.disabledHooks ?? []);
    if (enabled) disabled.delete(hook); else disabled.add(hook);
    await this.save(id, {...install, disabledHooks: [...disabled]});
  }

  hookHistory(id: string): HookReport[] {
    this.require(id);
    return this.hookReports.get(id) ?? [];
  }

  private offers(name: string, manifest: PluginPackage['manifest']) {
    return Object.hasOwn(manifest.slots ?? {}, name) && this.registry.acceptsSlot(name, manifest);
  }

  bound(name: string) {
    const id = this.bindings.get(name);
    const install = id && this.installed.get(id);
    if (install && install.enabled && this.available(install) && this.offers(name, install.package.manifest)) {
      return {id: install.package.manifest.id, revision: install.revision};
    }
  }

  slots(): SlotView[] {
    const active = this.active();
    return [...this.registry.slotNames()].map(name => {
      const candidates = active.map(item => item.package.manifest)
        .filter(manifest => this.offers(name, manifest)).map(({id, name}) => ({id, name}));
      const bound = this.bindings.get(name);
      return {name, label: this.registry.slot(name).label ?? name, candidates,
        pluginId: candidates.find(candidate => candidate.id === bound)?.id ?? null};
    });
  }

  async bindSlot(name: string, id: string | null): Promise<void> {
    await this.writes.run(async () => {
      this.registry.slot(name);
      if (id !== null) {
        const install = this.require(id);
        if (!install.enabled || !this.available(install) || !this.offers(name, install.package.manifest)) {
          throw new Error('插件未启用或未提供此策略插槽');
        }
      }
      await this.bindings.set(name, id);
    });
  }

  private async report(message: string) {
    try {
      if (this.services.notify) await this.services.notify(message);
      else console.warn(message);
    } catch { console.warn(message); }
  }

  async pipe<T>(name: string, initial: T, signal: AbortSignal, runId: string,
    apply: (current: T, output: unknown) => T, payload: (current: T) => unknown = value => value, preview = false): Promise<T> {
    signal.throwIfAborted();
    const access = this.registry.pipelineAccess(name);
    if (!access) return initial;
    const chain = this.active().flatMap(install => {
      const {id, middleware} = install.package.manifest;
      return (middleware ?? []).filter(item => item.name === name)
        .map(({handler, priority = 0}) => ({install, id, handler, priority}));
    });
    // Stable sort preserves declaration order even when the installation order changes on restore.
    chain.sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let current = initial;
    for (const {install, id, handler} of chain) {
      signal.throwIfAborted();
      try {
        const output = await this.invoke(install, handler, payload(current), preview ? 'localPreview' : access, signal, runId);
        signal.throwIfAborted();
        if (this.installed.get(id)?.revision !== install.revision) throw new Error('插件配置已改变');
        if (output != null) current = apply(current, output);
      } catch (error) {
        signal.throwIfAborted();
        if (!preview) await this.report(`插件 ${id} 的 ${name} 中间件执行失败，已跳过：${errorText(error)}`);
      }
    }
    signal.throwIfAborted();
    return current;
  }

  async runSlot(name: string, input: unknown, signal: AbortSignal, runId = 'main', preview = false): Promise<unknown> {
    signal.throwIfAborted();
    const slot = this.registry.slot(name);
    const id = this.bindings.get(name);
    const install = id && this.installed.get(id);
    const handlers = install && install.package.manifest.slots;
    if (id && install && install.enabled && this.available(install) && handlers && this.offers(name, install.package.manifest)
        && (!slot.matches || slot.matches(input, install.package.manifest))) {
      const checkBinding = () => {
        signal.throwIfAborted();
        if (this.installed.get(id)?.revision !== install.revision || this.bindings.get(name) !== id) throw new Error('绑定已变更');
      };
      try {
        const payload = slot.payload ? await slot.payload(input, id) : input;
        checkBinding();
        const use = slot.access === 'isolated' ? 'isolated' : preview ? 'localPreview' : slot.access ?? 'readOnly';
        const output = await this.invoke(install, handlers[name], payload, use, signal, runId);
        signal.throwIfAborted();
        let result: unknown;
        if ('resolve' in slot) result = await slot.resolve(output, input, id);
        else if (slot.validate(output, input)) result = output;
        else throw new Error('结果无效');
        checkBinding();
        return result;
      } catch (error) {
        signal.throwIfAborted();
        if (!preview) await this.report(`插件 ${id} 的 ${name} 执行失败，已使用内置实现：${errorText(error)}`);
      }
    }
    signal.throwIfAborted();
    return slot.default(input, signal);
  }

  private async ownerPermission(name: string, {readOnly, permissionTarget}: Pick<Tool, 'readOnly' | 'permissionTarget'>,
    args: Input, workspace: string, signal: AbortSignal, records = false) {
    const resolved = permissionTarget?.path
      ? await this.services.permissionTarget?.(workspace, name, args, {permissionTarget}) : undefined;
    signal.throwIfAborted();
    const owner = () => {
      const permissions = this.services.permissions?.();
      return decidePermission({tool: name, args, readOnly, permissionTarget, approvalPolicy: {remember: 'exact'},
        mode: records ? 'allow' : permissions?.mode ?? 'ask', rules: permissions?.rules, ...resolved});
    };
    const action = owner();
    if (!this.bindings.get('permission.evaluator') || action === 'deny') return {action};
    const decision = await evaluatePermission(this, {runId: 'main', scope: 'main', tool: name, args,
      action, readOnly, targets: resolved?.targets}, signal);
    return {...decision, action: stricter(owner(), decision.action)};
  }

  async action(id: string, name: string, args: Input, workspace: string, signal: AbortSignal): Promise<unknown> {
    const install = this.require(id);
    if (!install.enabled || !this.available(install)) throw new Error('请先启用此插件');
    const action = install.package.manifest.actions?.find(entry => entry.name === name);
    if (!action) throw new Error('插件未声明此动作');
    const {action: policy, reason} = await this.ownerPermission(`plugin:${id}:${name}`, action, args, workspace, signal);
    if (policy === 'deny') throw new Error(reason ?? '该动作被所有者的权限规则拒绝');
    if (policy === 'ask') throw new Error(reason ?? '该动作需要所有者明确授权，请先配置权限规则');
    return this.invoke(install, action.handler, {...args, context: {runId: 'main', scope: 'main', workspace}},
      action.readOnly ? 'readOnly' : 'tool', signal);
  }

  async pageRecords(id: string, pageId: string, action: RecordAction, args: Input, workspace: string, signal: AbortSignal): Promise<unknown> {
    const install = this.require(id);
    if (!install.enabled || !this.available(install)) throw new Error('请先启用此插件');
    const records = install.package.manifest.pages?.find(page => page.id === pageId)?.records;
    const name = records?.[`${action}Tool`];
    const tool = name && install.package.manifest.tools?.find(tool => tool.name === name);
    if (!tool) throw new Error('此插件页面未提供这项操作');
    // A records operation is an explicit owner action. A deny rule still wins.
    const policy = await this.ownerPermission(tool.name, tool, args, workspace, signal, true);
    if (policy.action !== 'allow') throw new Error(policy.reason ?? '该操作被所有者的权限规则拒绝');
    return this.invoke(install, tool.handler, {...args, context: {runId: 'main', scope: 'main', workspace}},
      tool.readOnly ? 'readOnly' : 'tool', signal);
  }

  async editHistory(change: HistoryChange, commit: (extra: [string, string | null][]) => Promise<void>) {
    await this.writes.run(async () => {
      const rows = await historyChanges(this.store, change);
      await commit(rows);
      for (const [key, json] of rows) {
        if (key.startsWith('plugindata:')) this.data.changed(dataPrefix(key.split(':')[1]), [[key, json]]);
      }
    });
  }

  async uninstall(id: string, removeData: boolean, extra: [string, null][]): Promise<void> {
    await this.writes.run(async () => {
      const install = this.require(id);
      this.installed.delete(id);
      try {
        const data: [string, null][] = [];
        if (removeData) for (const prefix of [dataPrefix(id), vectorPrefix(id), links + dataPrefix(id), displaced + dataPrefix(id)]) {
          for (const [key] of await this.store.list(prefix)) data.push([key, null]);
        }
        const secrets = Object.values(install.secretRefs).map((ref): [string, null] => [ref, null]);
        if (secrets.length) await this.secrets.set(secrets);
        await this.bindings.update([[packageKey(id), null], ...extra, ...data], id);
        this.invalidate(install);
        this.data.forget(id);
        this.hookReports.delete(id);
      } catch (error) {
        this.installed.set(id, install);
        throw error;
      }
    });
  }

  skills() {
    return this.active().flatMap(install => (install.package.skills ?? [])
      .map(skill => ({pluginId: install.package.manifest.id, skill})));
  }

  async configure(id: string, config: Input, secrets: Input, policy?: PluginView['wakePolicy']): Promise<void> {
    const install = this.require(id);
    const values = {...install.config};
    const secretRefs = {...install.secretRefs};
    const fields = new Map(install.package.manifest.fields?.map(field => [field.key, field]));
    for (const [key, value] of Object.entries(config)) {
      const field = fields.get(key);
      if (!field || field.type === 'password') throw new Error(`无效的插件配置字段：${key}`);
      if (field.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw new Error(`${field.label}必须是数字`);
      if (field.type === 'boolean') flag(value, field.label);
      if (field.type === 'text') string(value, field.label);
      if (field.type === 'select' && (typeof value !== 'string' || !field.options?.includes(value))) throw new Error(`无效的${field.label}`);
      values[key] = value;
    }
    const remove: [string, null][] = [];
    const add: [string, string][] = [];
    for (const [key, value] of Object.entries(secrets)) {
      if (fields.get(key)?.type !== 'password') throw new Error(`无效的插件凭据字段：${key}`);
      const secret = string(value, '插件凭据');
      if (Object.hasOwn(secretRefs, key)) remove.push([secretRefs[key], null]);
      if (secret) {
        const ref = `plugin:${id}:${crypto.randomUUID()}`;
        secretRefs[key] = ref;
        add.push([ref, secret]);
      } else {
        delete secretRefs[key];
      }
    }
    if (add.length) await this.secrets.set(add);
    await this.save(id, {...install, config: values, secretRefs, wakePolicy: policy ?? install.wakePolicy, revision: crypto.randomUUID()});
    if (remove.length) await this.secrets.set(remove);
  }

  async secret(id: string, key: string): Promise<string | null> {
    const refs = this.installed.get(id)?.secretRefs;
    const ref = refs && Object.hasOwn(refs, key) ? refs[key] : undefined;
    return ref ? this.secrets.get(ref) : null;
  }

  policy(id: string): PluginView['wakePolicy'] {
    const install = this.installed.get(id);
    return install?.enabled && this.available(install) ? install.wakePolicy : 'off';
  }

  async runCode(code: string, signal: AbortSignal): Promise<unknown> {
    return this.sandbox.runCode(code, signal);
  }

  tools(scope: Scope): Tool[] {
    return this.active().flatMap(install => (install.package.manifest.tools ?? [])
      .filter(tool => !tool.scopes || tool.scopes.includes(scope))
      .map(tool => ({
        name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
        readOnly: tool.readOnly, mutatesWorkspace: tool.mutatesWorkspace,
        approvalPolicy: {remember: 'exact'}, permissionTarget: tool.permissionTarget, pagedResult: tool.pagedResult,
        revision: install.revision,
        execute: (args, ctx) => this.invoke(install, tool.handler, {
          ...args, context: {runId: ctx.runId, scope: ctx.scope, workspace: ctx.workspace},
        }, tool.readOnly ? 'readOnly' : 'tool', ctx.signal, ctx.runId),
      })));
  }

  async prompt(slot: PluginPromptSlot, input: unknown, signal: AbortSignal,
    onError?: (id: string, error: unknown) => Promise<void>, preview = false): Promise<{text: string; replace: boolean}[]> {
    if (!this.registry.promptSlots.has(slot)) return [];
    const result: {text: string; replace: boolean}[] = [];
    for (const install of this.active()) {
      const {prompts} = install.package.manifest;
      const handler = prompts && Object.hasOwn(prompts, slot) && prompts[slot];
      if (!handler) continue;
      const id = install.package.manifest.id;
      try {
        const output = await this.invoke(install, handler, input, preview ? 'preview' : 'prompt', signal);
        if (output === null || output === undefined || output === '') continue;
        const text = string(output, `插件 ${id} 的提示词`);
        result.push({text, replace: this.registry.promptPolicy(slot)?.replace?.(install.package.manifest) ?? false});
      } catch (error) {
        signal.throwIfAborted();
        if (!onError) throw error;
        await onError(id, error);
      }
    }
    return result;
  }

  async hook(hook: PluginHook, input: unknown, signal?: AbortSignal, pluginId?: string): Promise<void> {
    if (!this.registry.hookPolicy(hook)) return;
    const errors: string[] = [];
    for (const install of this.active()) {
      const id = install.package.manifest.id;
      if ((pluginId && id !== pluginId) || install.disabledHooks?.includes(hook)) continue;
      const {hooks} = install.package.manifest;
      const handler = hooks && Object.hasOwn(hooks, hook) && hooks[hook];
      if (!handler) continue;
      const payload = input && typeof input === 'object' && 'runId' in input ? input.runId : undefined;
      const record: HookReport = {hook, at: Date.now(), runId: typeof payload === 'string' ? payload : undefined, status: 'completed'};
      try {
        let event = input;
        if (hook === 'on_restore' && input && typeof input === 'object' && 'pending' in input && Array.isArray(input.pending)) {
          event = {...input, pending: input.pending.filter(wake => wake?.pluginId === id)};
        }
        const migration = hook === 'on_install' || hook === 'on_upgrade';
        await this.invoke(install, handler, event, migration ? 'migration' : 'hook', signal, record.runId);
      } catch (error) {
        record.status = signal?.aborted ? 'cancelled' : 'failed';
        signal?.throwIfAborted();
        errors.push(`${id} · ${hook} · ${errorText(error)}`);
      } finally {
        if (this.installed.get(id)?.revision === install.revision) this.hookReports.set(id, [record, ...(this.hookReports.get(id) ?? []).slice(0, 29)]);
      }
    }
    if (errors.length) throw new Error(errors.join('；'));
  }

  private async invoke(install: Installation, handler: string, input: unknown, use: Use, signal?: AbortSignal,
    runId = 'main', chain: Chain = {path: [], budget: {remaining: 32}}): Promise<unknown> {
    const id = install.package.manifest.id;
    signal?.throwIfAborted();
    if (this.installed.get(id)?.revision !== install.revision) {
      throw new Error('插件配置已改变，请重新请求');
    }
    if (chain.path.includes(id)) throw new Error('拒绝插件循环调用：' + [...chain.path, id].join(' → '));
    if (chain.path.length >= 8 || --chain.budget.remaining < 0) throw new Error('插件协作调用超出限额');
    const next = {path: [...chain.path, id], budget: chain.budget};
    const host: PluginHost = Object.create(null);
    const namespace = dataPrefix(id);
    const dataKey = (value: unknown) => namespace + fieldKey(value);
    const {capabilities = [], optionalCapabilities = [], networkDomains: domains} = install.package.manifest;
    const queued = (operation: (value: Input, signal: AbortSignal) => Promise<unknown>): NonNullable<PluginHost[string]> =>
      (value, request) => this.writes.run(() => {
        request!.throwIfAborted();
        if (this.installed.get(id)?.revision !== install.revision) throw new Error('插件已经停用或配置有变动');
        return operation(object(value), request!);
      });
    const methods: PluginHost = {
      'store.get': async value => await get<unknown>(this.store, dataKey(object(value).key)) ?? null,
      'store.list': async value => {
        const input = object(value);
        const prefix = string(input.prefix ?? '', '插件存储前缀');
        if (prefix.length > 128) throw new Error('插件存储前缀过长');
        const count = input.limit ?? 100;
        if (!Number.isInteger(count) || Number(count) < 1 || Number(count) > 250) throw new Error('插件存储列表上限必须在 1 至 250 之间');
        const before = input.before === undefined ? undefined : fieldKey(input.before);
        if (before !== undefined && !before.startsWith(prefix)) throw new Error('插件存储游标与前缀不匹配');
        return (await this.store.list(namespace + prefix, Number(count), before === undefined ? undefined : namespace + before))
          .slice(-Number(count)).reverse().map(([key, json]) => [key.slice(namespace.length), JSON.parse(json)]);
      },
      'store.set': queued(async (value, request) => {
        const {applied} = await this.data.batch(id, {writes: [value]}, request);
        return applied ? null : false;
      }),
      'store.batch': queued((value, request) => this.data.batch(id, value, request)),
      'store.search': queued((value, request) => this.data.search(id, value, false, request)),
      'vector.search': queued((value, request) => this.data.search(id, value, true, request)),
      'vector.upsert': queued((value, request) => this.data.writeVector(id, value, false, request)),
      'vector.delete': queued((value, request) => this.data.writeVector(id, value, true, request)),
      'config.get': async value => {
        if (value === null || value === undefined) return install.config;
        return install.config[fieldKey(object(value).key)] ?? null;
      },
      'secret.get': async value => {
        const key = fieldKey(object(value).key);
        const ref = Object.hasOwn(install.secretRefs, key) ? install.secretRefs[key] : undefined;
        return ref ? this.secrets.get(ref) : null;
      },
      'events.emit': async (value, request) => {
        const event = object(value), name = nonempty(event.name, '事件名');
        if (!/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(name)) throw new Error('事件名无效');
        const topic = id + ':' + name;
        let delivered = 0;
        // The live manifest is the subscription table. Never retain a detached guest callback.
        for (const target of this.active()) {
          request!.throwIfAborted();
          const manifest = target.package.manifest;
          if (!Object.hasOwn(manifest.subscriptions ?? {}, topic)) continue;
          if (next.budget.remaining <= 0) throw new Error('插件协作调用超出限额');
          try {
            await this.invoke(target, manifest.subscriptions![topic], {source: id, name, data: event.data ?? null},
              'hook', request, runId, next);
            delivered++;
          } catch (error) {
            request!.throwIfAborted();
            await this.report(`插件 ${manifest.id} 处理事件 ${topic} 失败：${errorText(error)}`);
          }
        }
        return {delivered};
      },
      'services.call': async (value, request) => {
        const call = object(value), target = this.require(nonempty(call.pluginId, '服务插件 ID'));
        const name = nonempty(call.name, '服务名'), services = target.package.manifest.services;
        if (!target.enabled || !this.available(target) || !services || !Object.hasOwn(services, name)) throw new Error('插件服务不可用');
        return this.invoke(target, services[name], {caller: id, name, data: call.data ?? null}, 'hook', request, runId, next);
      },
      'net.fetch': this.services.readWeb && (async (value, request) => {
        const {url, headers, options} = fetchRequest(object(value), domains, use === 'tool' || use === 'hook');
        const response = await this.services.readWeb!(url, headers, request, undefined, options);
        checkedWebUrl(response.url, options);
        return response;
      }),
      'web.read': !this.services.readWeb && !capabilities.includes('web.read') ? undefined : async (value, invocationSignal) => {
        const input = object(value);
        if (!this.services.readWeb) throw new Error('联网读取不可用');
        const headers = webHeaders(input.headers);
        const url = nonempty(input.url, '网页地址');
        if (domains) checkedWebUrl(url, {domains});
        const read = async (post?: {json: string}) => {
          const response = await this.services.readWeb!(url, headers, invocationSignal ?? signal, post, domains ? {domains} : undefined);
          if (domains) checkedWebUrl(response.url, {domains});
          return response;
        };
        if (input.json !== undefined) return read({json: JSON.stringify(input.json)});
        if (input.page === undefined || Object.keys(headers).length) return read();
        if (input.page === 'continue') {
          const matches = (page?: WebPage) =>
            page && (page.url === url || page.response.url === url) && page.revision === install.revision;
          const id = typeof input.snapshot === 'string' ? input.snapshot : [...this.webPages.keys()].reverse()
            .find(key => matches(this.webPages.get(key)));
          const cached = id ? this.webPages.get(id) : undefined;
          if (!cached || !matches(cached) || Date.now() - cached.at >= 120_000) {
            throw new Error('网页分页已过期，请从第一页重新读取');
          }
          return {...cached.response, snapshot: id};
        }
        const response = await read();
        const snapshot = crypto.randomUUID();
        if (this.webPages.size >= 8) this.webPages.delete(this.webPages.keys().next().value!);
        this.webPages.set(snapshot, {at: Date.now(), url, revision: install.revision, response});
        return {...response, snapshot};
      },
      'model.generate': this.services.generate && ((value, invocationSignal) =>
        this.services.generate!(runId, id, object(value), invocationSignal!)),
      'model.embed': async (value, invocationSignal) => this.services.embed(nonempty(object(value).text, '向量输入'), invocationSignal ?? signal),
      'wake.schedule': async (value, invocationSignal) => {
        const schedule = async (input: Input) => {
          invocationSignal?.throwIfAborted();
          const key = input.key === undefined ? undefined : fieldKey(input.key);
          if (!(typeof input.at === 'number' && Number.isFinite(input.at)) && !(key && input.at === null)) throw new Error('唤醒时间无效');
          let keyed: KeyedWake | undefined;
          if (key !== undefined) {
            keyed = {key};
            if (input.record !== undefined) {
              if (!host['store.set']) throw new Error('插件缺少存储写入权限');
              const record = object(input.record);
              if (record.value === undefined || record.expected === undefined) throw new Error('唤醒记录缺少更新值或原值');
              const recordKey = dataKey(record.key);
              keyed.record = {key: recordKey, next: JSON.stringify(record.value),
                expected: record.expected === null ? null : JSON.stringify(record.expected)};
            }
          }
          return this.services.schedule(id, input.at as number | null, input.at === null ? '' : nonempty(input.reason, '唤醒原因'), keyed, invocationSignal);
        };
        if (!Array.isArray(value)) return schedule(object(value));
        for (const item of value) await schedule(object(item));
        return null;
      },
      'wake.request': async (value, invocationSignal) => {
        invocationSignal?.throwIfAborted();
        return this.services.wake(id, nonempty(object(value).reason, '唤醒原因'), invocationSignal);
      },
    } satisfies Record<keyof typeof builtinCapabilities, PluginHost[string]>;
    for (const name of use === 'isolated' ? [] : [...capabilities, ...optionalCapabilities]) {
      const policy = this.registry.capabilityPolicies.get(name);
      if (!policy) continue;
      if (use === 'migration') {
        // Installation is serialized by Nexus. No callbacks into the run queue or other plugins here.
        if (!Object.hasOwn(methods, name) || !(policy.local || policy.migration)) continue;
      } else if (use !== 'tool' && use !== 'hook' && !policy.readOnly) continue;
      if ((use === 'local' || use === 'localPreview') && !policy.local) continue;
      if ((use === 'prompt' || use === 'preview') && !policy.prompt) continue;
      if ((use === 'preview' || use === 'localPreview') && policy.preview === false) continue;
      const invoke = 'invoke' in policy ? policy.invoke : methods[name];
      if (!invoke) continue;
      let calls = 0;
      host[name] = async (value, invocationSignal) => {
        invocationSignal?.throwIfAborted();
        if (policy.maxCalls !== undefined && ++calls > policy.maxCalls) throw new Error(`${name} 超出本次插件调用额度（${policy.maxCalls} 次）`);
        if (this.installed.get(id)?.revision !== install.revision) throw new Error('插件已经停用或配置有变动');
        return invoke(value, invocationSignal!, id);
      };
    }
    const controller = new AbortController();
    const running = this.running.get(install.revision) ?? new Set<AbortController>();
    this.running.set(install.revision, running);
    running.add(controller);
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, {once: true});
    try {
      const result = await this.sandbox.invoke(install.package, handler, input, host, controller.signal);
      controller.signal.throwIfAborted();
      return result;
    } catch (error) {
      controller.signal.throwIfAborted();
      throw new Error(`插件 ${id} / ${handler}：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      signal?.removeEventListener('abort', abort);
      running.delete(controller);
      if (!running.size) this.running.delete(install.revision);
    }
  }
}
