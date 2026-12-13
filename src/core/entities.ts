import { isSharedEntry, pluginCredentialKey, storagePages } from './entity-storage.js';
import { nonempty, object, RequestError, string } from './input.js';
import { Nexus, defaultPrinciples } from './nexus.js';
import { get, list, row, Serial, type Storage } from './storage.js';
import type { Channel, ChannelEvent, EntityProfile, Snapshot } from './types.js';

const registryKey = 'entities:registry';
const removalKey = 'entities:remove:';
const legacyId = 'legacy';
const legacyCleanupKey = 'entities:legacy-cleanup';
const activeRestoreError = '请先暂停或结束当前运行，再恢复本地备份';

interface Registry {
  activeId?: string;
  entities: EntityProfile[];
}

export interface EntityStore {
  store: Storage;
  nexus: Nexus;
  hasRunningProcesses?(): boolean;
  close(): void | Promise<void>;
}

interface LegacyStore {
  store: Storage;
  secrets: Storage;
  close(): void | Promise<void>;
  prepare?(id: string): Promise<boolean | void>;
}

export interface EntityHostOptions {
  platform: Snapshot['platform'];
  shared: Storage;
  secrets: Storage;
  open(entity: EntityProfile): Promise<EntityStore>;
  remove(id: string): Promise<void>;
  legacy?(): Promise<LegacyStore | undefined>;
  finishMigration?(): Promise<void>;
  openStore(id: string): Promise<{store: Storage; close(): void | Promise<void>}>;
  export?(store: Storage, includeCredentials: boolean): Promise<unknown>;
  restore?(id: string, input: unknown, signal?: AbortSignal, mount?: () => Promise<void>): Promise<unknown>;
}

type Active = EntityStore & {
  entity: EntityProfile;
  unsubscribe?: () => void;
  requests: Set<Promise<unknown>>;
};

function name(value: unknown): string {
  const text = nonempty(value, '个体名称');
  if ([...text].length > 40 || /[\u0000-\u001f\u007f]/u.test(text)) throw new Error('个体名称须为 1 至 40 个可见字符');
  return text;
}

function color(value: unknown): string | undefined {
  if (value === undefined || value === '') return;
  const text = string(value, '标识色');
  if (!/^#[0-9a-f]{6}$/i.test(text)) throw new Error('请选择有效的标识色');
  return text;
}

function hasUserData(key: string, value: string): boolean {
  if (key === 'run:main') {
    const run = JSON.parse(value);
    return Boolean(run.historyCount || run.inbox?.length || run.modelId
      || run.status !== 'idle' || (run.title && run.title !== '灵'));
  }
  if (key === 'instructions') {
    const instructions = JSON.parse(value);
    const owner = instructions.owner ?? [];
    return Object.keys(instructions.roles ?? {}).length > 0 || owner.length !== 1
      || owner[0].text !== defaultPrinciples || owner[0].enabled !== true;
  }
  return key !== 'desktop:frontend' && key !== 'projects.initialized' && !key.startsWith('project:') && !key.startsWith('frontend:');
}

export class EntityHost {
  private registry: Registry = {entities: []};
  private readonly serial = new Serial();
  private readonly listeners = new Set<(event: ChannelEvent) => void>();
  private event: ChannelEvent = {type: 'state', epoch: crypto.randomUUID(), seq: 0};
  private active?: Active;
  private closed = false;

  constructor(private readonly options: EntityHostOptions) {}

  async start(): Promise<void> {
    const {shared} = this.options;
    this.registry = await get<Registry>(shared, registryKey) ?? await this.migrate();
    if (await get(shared, legacyCleanupKey)) {
      const {secrets} = this.options;
      for await (const page of storagePages(secrets, 'plugin:')) await secrets.set(page.map(([key]) => [key, null]));
      await this.options.finishMigration?.();
      await shared.set([[legacyCleanupKey, null]]);
    }
    for (const [key] of await shared.list(removalKey)) {
      await this.options.remove(key.slice(removalKey.length));
      await shared.set([[key, null]]);
    }
    const entity = this.registry.entities.find(item => item.id === this.registry.activeId) ?? this.registry.entities[0];
    if (entity) await this.activate(entity, this.registry.entities);
  }

  desktopStateChanged(): void { this.active?.nexus.desktopStateChanged(); }

  channel(options = {id: 'web'}): Channel {
    return {
      call: <T>(action: string, input?: unknown, signal?: AbortSignal) => this.call(action, input, options, signal) as Promise<T>,
      subscribe: listener => {
        this.listeners.add(listener);
        listener({type: 'state', epoch: this.event.epoch, seq: this.event.seq});
        return () => this.listeners.delete(listener);
      },
    };
  }

  closeForRestore(expectedId?: string): Promise<void> {
    return this.serial.run(async () => {
      if (expectedId && this.active?.entity.id !== expectedId) throw new Error('个体已切换，请重新选择备份');
      await this.detach(false, activeRestoreError);
      this.closed = true;
      this.listeners.clear();
    });
  }

  closeForUpdate(): Promise<void> {
    return this.serial.run(async () => {
      if (this.closed) throw new Error('Nexus 正在关闭');
      if (this.active?.hasRunningProcesses?.()) throw new Error('后台命令仍在运行，请先等待命令完成或停止命令，再更新。');
      await this.detach(false, '有任务正在运行或等待处理，请先暂停或结束任务，再更新。');
      this.closed = true;
      this.listeners.clear();
    });
  }

  close(): Promise<void> {
    return this.serial.run(async () => {
      this.closed = true;
      await this.detach(false);
      this.listeners.clear();
    });
  }

  private async call(action: string, payload: unknown, options: {id: string}, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    if (this.closed) throw new RequestError('Nexus 正在关闭', 503);
    if (action === 'snapshot' || action.startsWith('entity.') || action === 'data.export' || action === 'data.restore') {
      return this.serial.run(async () => {
        signal?.throwIfAborted();
        if (this.closed) throw new RequestError('Nexus 正在关闭', 503);
        if (action === 'snapshot') return this.snapshot();
        const input = object(payload ?? {});
        if (action === 'entity.list') return this.registry;
        if (action === 'entity.create') return this.create(name(input.name), color(input.color), string(input.persona ?? '', '初见约定').trim());
        if (action === 'data.export' && this.options.export) {
          if (!this.active) throw new Error('请先创建个体');
          if (input.id !== undefined && input.id !== this.active.entity.id) throw new Error('个体已切换，请重新导出');
          return this.options.export(this.active.store, input.includeCredentials === true);
        }
        if (action === 'data.restore' && this.options.restore) return this.restore(input, signal);
        const id = nonempty(input.id, '个体 ID');
        const entity = this.registry.entities.find(item => item.id === id);
        if (!entity) throw new Error('找不到该个体');
        switch (action) {
          case 'entity.switch':
            if (this.active?.entity.id !== id) await this.activate(entity, this.registry.entities);
            return entity;
          case 'entity.rename':
            return this.rename({...entity, name: name(input.name), color: input.color === undefined ? entity.color : color(input.color)});
          case 'entity.remove':
            return this.remove(entity, input.confirmed === true);
          default: throw new RequestError('未知接口 ' + action, 404);
        }
      });
    }
    const active = this.active;
    if (!active) throw new RequestError('当前没有可用个体', 409);
    const request = active.nexus.channel(options).call(action, payload, signal);
    active.requests.add(request);
    try { return await request; }
    finally { active.requests.delete(request); }
  }

  private async snapshot(): Promise<Snapshot> {
    if (this.active) {
      const snapshot = await this.active.nexus.channel().call<Snapshot>('snapshot');
      return {...snapshot, needsOnboarding: false, entities: this.registry.entities};
    }
    const {shared, platform, secrets} = this.options;
    const connections = await list<{provider: Snapshot['providers'][number]; secretRef?: string}>(shared, 'provider:');
    const providers = await Promise.all(connections.map(async ({provider, secretRef}) =>
      ({...provider, hasKey: Boolean(secretRef && await secrets.get(secretRef))})));
    const profiles = async <T extends {providerId?: string}>(prefix: string) => Promise.all(
      (await list<{profile: T; secretRef?: string}>(shared, prefix)).map(async ({profile, secretRef}) =>
        ({...profile, hasKey: profile.providerId
          ? providers.some(provider => provider.id === profile.providerId && provider.hasKey)
          : Boolean(secretRef && await secrets.get(secretRef))})));
    return {
      epoch: this.event.epoch, seq: this.event.seq, platform, needsOnboarding: this.registry.entities.length === 0,
      entities: this.registry.entities, settings: {mode: 'ask', principles: defaultPrinciples, workspace: platform === 'android' ? 'Android' : 'Work'},
      providers, models: await profiles<Snapshot['models'][number]>('model:'), embeddings: await profiles<Snapshot['embeddings'][number]>('embedding:'),
      projects: await list(shared, 'project:'), runs: [], plugins: [], samples: [], notifications: [],
    };
  }

  private publish(event: ChannelEvent): void {
    this.event = event;
    for (const listener of this.listeners) {
      try { listener(event); } catch { this.listeners.delete(listener); }
    }
  }

  private async save(registry: Registry, extra: [string, string | null][] = []): Promise<void> {
    await this.options.shared.set([row(registryKey, registry), ...extra]);
    this.registry = registry;
  }

  private async detach(pause: boolean, pendingError?: string): Promise<void> {
    const active = this.active;
    if (!active) return;
    this.active = undefined;
    try {
      if (pendingError && await active.nexus.hasPendingRuns()) throw new Error(pendingError);
      if (pause) await active.nexus.pauseForSwitch();
    } catch (error) {
      this.active = active;
      throw error;
    }
    active.unsubscribe?.();
    try {
      await active.nexus.close();
      await Promise.allSettled(active.requests);
    } finally {
      await active.close();
    }
  }

  private async mount(entity: EntityProfile, entities: EntityProfile[], initialize?: (store: Storage) => Promise<void>) {
    const runtime = await this.options.open(entity);
    try {
      if (initialize) await initialize(runtime.store);
      await runtime.nexus.start();
      if (this.registry.activeId !== entity.id || this.registry.entities !== entities) {
        await this.save({activeId: entity.id, entities});
      }
    } catch (error) {
      try { await runtime.nexus.close(); }
      finally { await runtime.close(); }
      throw error;
    }
    const active: Active = {...runtime, entity, requests: new Set()};
    this.active = active;
    active.unsubscribe = runtime.nexus.channel().subscribe(event => this.publish(event));
  }

  private async activate(entity: EntityProfile, entities: EntityProfile[], initialize?: (store: Storage) => Promise<void>) {
    const previous = this.active?.entity;
    try {
      await this.detach(true);
      await this.mount(entity, entities, initialize);
    } catch (error) {
      if (previous && !this.active) await this.mount(previous, this.registry.entities);
      throw error;
    }
  }

  private async create(name: string, color: string | undefined, persona: string) {
    const entity = {id: crypto.randomUUID(), name, color, createdAt: Date.now()};
    try {
      await this.activate(entity, [...this.registry.entities, entity], persona ? store =>
        store.set([row('instructions', {owner: [{id: crypto.randomUUID(), text: persona, enabled: true},
          {id: crypto.randomUUID(), text: defaultPrinciples, enabled: true}], roles: {}})]) : undefined);
      return entity;
    } catch (error) {
      await this.options.remove(entity.id);
      throw error;
    }
  }

  private async rename(entity: EntityProfile) {
    const previous = this.registry;
    await this.save({...previous, entities: previous.entities.map(item => item.id === entity.id ? entity : item)});
    try {
      if (this.active?.entity.id === entity.id) {
        await this.active.nexus.renameEntity(entity);
        this.active.entity = entity;
      } else {
        this.active?.nexus.desktopStateChanged();
      }
    } catch (error) {
      await this.save(previous);
      throw error;
    }
    return entity;
  }

  private async remove(entity: EntityProfile, confirmed: boolean) {
    const active = this.active?.entity.id === entity.id;
    const entities = this.registry.entities.filter(item => item.id !== entity.id);
    const next = active ? entities[0]?.id : this.registry.activeId;
    if (active) await this.detach(true, confirmed ? undefined : '删除前请确认永久清除该个体及其正在运行的任务');
    const key = removalKey + entity.id;
    try {
      await this.save({activeId: next, entities}, [row(key, true)]);
    } catch (error) {
      if (active) await this.mount(entity, this.registry.entities);
      throw error;
    }
    try {
      await this.options.remove(entity.id);
      await this.options.shared.set([[key, null]]);
    } finally {
      if (active && entities[0]) await this.mount(entities[0], entities);
      else if (active) this.publish({type: 'state', epoch: crypto.randomUUID(), seq: 0});
      else this.active?.nexus.desktopStateChanged();
    }
  }

  private async restore(input: Record<string, unknown>, signal?: AbortSignal) {
    const active = this.active;
    if (!active || !this.options.restore) throw new Error('请先创建个体');
    if (input.id !== active.entity.id) throw new Error('个体已切换，请重新选择备份');
    await this.detach(false, activeRestoreError);
    const mount = () => this.mount(active.entity, this.registry.entities);
    try {
      return await this.options.restore(active.entity.id, input, signal, mount);
    } finally {
      if (!this.active) await mount();
    }
  }

  private async migrate(): Promise<Registry> {
    const {shared, secrets} = this.options;
    const legacy = await this.options.legacy?.();
    if (!legacy) {
      await this.save({entities: []});
      return this.registry;
    }
    try {
      let used = false;
      for await (const page of storagePages(legacy.store)) {
        if (page.some(([key, value]) => hasUserData(key, value))) {
          used = true;
          break;
        }
      }
      // A personal skills directory can exist even if the old SQLite store is empty.
      used = Boolean(await legacy.prepare?.(legacyId)) || used;
      const main = await get<{title?: string; created?: number; workspace?: string}>(legacy.store, 'run:main');
      if (!used) {
        const projects = await list<{name: string; workspace: string}>(legacy.store, 'project:');
        used = projects.some(project => project.workspace !== main?.workspace
          || project.name !== project.workspace.split(/[\\/]/).filter(Boolean).at(-1));
      }
      const entities = used ? [{
        id: legacyId, name: main?.title?.trim() || '灵', createdAt: main?.created ?? Date.now(),
      }] : [];
      const target = used ? await this.options.openStore(legacyId) : undefined;
      try {
        for await (const page of storagePages(legacy.store)) {
          const global = page.filter(([key]) => isSharedEntry(key));
          if (global.length) await shared.set(global);
          const local = page.filter(([key]) => !isSharedEntry(key));
          if (target && local.length) await target.store.set(local);
        }
        if (legacy.secrets !== secrets) {
          for await (const page of storagePages(legacy.secrets)) {
            const global = page.filter(([key]) => !key.startsWith('plugin:'));
            if (global.length) await secrets.set(global);
          }
        }
        if (target) {
          for await (const page of storagePages(legacy.secrets, 'plugin:')) {
            await target.store.set(page.map(([key, value]) => [pluginCredentialKey(key), value]));
          }
        }
        await this.save({activeId: entities[0]?.id, entities}, [row(legacyCleanupKey, true)]);
      } finally { await target?.close(); }
    } finally { await legacy.close(); }
    return this.registry;
  }
}
