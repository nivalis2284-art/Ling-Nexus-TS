import { parse } from 'yaml';
import type { PackagedSkill } from '../plugins/index.js';
import { skillResourcePath } from '../plugins/validate.js';
import { nonempty, object, page, string, type Input } from './input.js';
import { get, list, row, type Storage } from './storage.js';

type DiskOrigin = 'workspace' | 'data';
export interface DiskSkills {
  list(workspace: string, signal?: AbortSignal): Promise<Array<{origin: DiskOrigin; folder: string; manifest: string}>>;
  read(workspace: string, origin: DiskOrigin, folder: string, resource: string, signal?: AbortSignal): Promise<string>;
}

interface SkillDescription {
  name: string;
  description: string;
  when?: string;
}

interface CatalogSkill extends SkillDescription {
  id: string;
  source: 'builtin' | 'personal' | 'workspace' | 'plugin';
  editable: boolean;
  content?: string;
  resources?: Record<string, string>;
  disk?: {origin: DiskOrigin; folder: string};
}

function metadata(data: Input): SkillDescription {
  const name = nonempty(data.name, '技能名称');
  const description = nonempty(data.description, '技能简介');
  const when = data.when === undefined ? undefined : string(data.when, '触发时机').trim() || undefined;
  if (name.length > 100 || description.length > 1_000 || (when?.length ?? 0) > 1_000) throw new Error('技能元数据过长');
  return {name, description, when};
}

function parseSkill(markdown: string): SkillDescription | undefined {
  const frontMatter = /^\uFEFF?---[^\S\r\n]*\r?\n([\s\S]+?)\r?\n---[^\S\r\n]*(?:\r?\n|$)/.exec(markdown)?.[1];
  if (!frontMatter) return;
  try {
    return metadata(object(parse(frontMatter, {maxAliasCount: 0})));
  } catch {
    // A directory without valid skill metadata is not part of the catalog.
    return undefined;
  }
}

const skillKey = (name: string) => `skill:${name}`;

export class Skills {
  constructor(
    private readonly store: Storage,
    private readonly plugins: () => Array<{pluginId: string; skill: PackagedSkill}>,
    private readonly files?: DiskSkills,
    private readonly builtins: readonly PackagedSkill[] = [],
  ) {}

  validate(input: Input): {name: string; description: string; when?: string; content: string; resources?: Record<string, string>} {
    const name = nonempty(input.name, '技能名称');
    const fields = metadata({...input, name, description: input.description ?? '个人技能'});
    const content = nonempty(input.content, '技能正文');
    let resources: Record<string, string> | undefined;
    if (input.resources !== undefined) {
      const entries = Object.entries(object(input.resources, '技能资源'));
      resources = Object.fromEntries(entries.map(([path, value]) => {
        if (path === 'SKILL.md' || !skillResourcePath(path)) throw new Error('技能资源须为技能目录内的相对路径');
        return [path, string(value, '技能文本资源')];
      }));
    }
    return {...fields, content, resources};
  }

  private disabledKey(id: string, workspace: string) {
    return 'disabled-skill:' + JSON.stringify([id.startsWith('workspace:') ? workspace : '', id]);
  }

  async enable(workspace: string, id: string, enabled: boolean) {
    if (!(await this.catalog(workspace, undefined, true)).some(item => item.id === id)) throw new Error('找不到技能');
    await this.store.set([[this.disabledKey(id, workspace), enabled ? null : 'true']]);
  }

  async save(input: Input): Promise<void> {
    const name = nonempty(input.name, '技能名称');
    const previous = await get<PackagedSkill>(this.store, skillKey(name));
    const fields = metadata({...input, name, description: input.description ?? previous?.description ?? '个人技能'});
    const content = nonempty(input.content, '技能正文');
    let resources = previous?.resources;
    if (input.resources !== undefined) {
      const entries = Object.entries(object(input.resources, '技能资源'));
      resources = Object.fromEntries(entries.map(([path, value]) => {
        if (path === 'SKILL.md' || !skillResourcePath(path)) throw new Error('技能资源须为技能目录内的相对路径');
        return [path, string(value, '技能文本资源')];
      }));
    }
    await this.store.set([row(skillKey(name), {...fields, content, resources})]);
  }

  async remove(name: string): Promise<void> {
    if (!await get(this.store, skillKey(name))) throw new Error('找不到可删除的个人技能');
    await this.store.set([[skillKey(name), null], [this.disabledKey('personal:' + name, ''), null]]);
  }

  async views(workspace: string, signal?: AbortSignal, includeDisabled = false) {
    const catalog = await this.catalog(workspace, signal, includeDisabled);
    signal?.throwIfAborted();
    return catalog.map(({id, name, description, when, source, editable, content, enabled}) => ({
      id, name, description, when, source, editable, ...(includeDisabled ? {enabled} : {}), ...(editable ? {content} : {}),
    }));
  }

  async prompt(workspace: string, signal: AbortSignal): Promise<string | undefined> {
    const entries = await this.catalog(workspace, signal);
    if (!entries.length) return;
    const lines = entries.map(({id, name, description, when}) => `- ${name}（${id}） ${description}${when ? `。适用时机：${when}` : ''}`);
    return `可用技能。需要时调用 skill_read 读取正文或附带资源。\n${lines.join('\n')}`;
  }

  async read(workspace: string, input: Input, signal?: AbortSignal) {
    const identifier = nonempty(input.id ?? input.name, '技能名称或 ID');
    const resource = input.resource === undefined ? 'SKILL.md' : nonempty(input.resource, '资源路径');
    if (!skillResourcePath(resource)) throw new Error('技能资源须为技能目录内的相对路径');
    const entries = await this.catalog(workspace, signal);
    const matches = entries.filter(entry => entry.name === identifier);
    const entry = entries.find(entry => entry.id === identifier) ?? (matches.length === 1 ? matches[0] : undefined);
    if (matches.length > 1 && !entry) throw new Error(`技能同名，请使用 ID：${matches.map(item => item.id).join('、')}`);
    if (!entry) throw new Error('找不到技能');
    const content = entry.disk
      ? await this.files!.read(workspace, entry.disk.origin, entry.disk.folder, resource, signal)
      : resource === 'SKILL.md' ? entry.content : Object.hasOwn(entry.resources ?? {}, resource) ? entry.resources?.[resource] : undefined;
    if (content === undefined) throw new Error('找不到技能资源');
    const current = page(input.page);
    return {name: entry.name, page: current, pages: Math.max(1, Math.ceil(content.length / 24_000)),
      text: content.slice((current - 1) * 24_000, current * 24_000), resources: Object.keys(entry.resources ?? {})};
  }

  private async catalog(workspace: string, signal?: AbortSignal, includeDisabled = false) {
    const entries: CatalogSkill[] = (await list<PackagedSkill>(this.store, 'skill:')).map(skill => ({
      ...skill, description: skill.description ?? '个人技能', id: `personal:${skill.name}`, source: 'personal', editable: true,
    }));
    for (const skill of this.builtins) {
      entries.push({...skill, id: `builtin:${skill.name}`, source: 'builtin', editable: false});
    }
    for (const {pluginId, skill} of this.plugins()) {
      entries.push({...skill, id: `plugin:${pluginId}/${skill.name}`, source: 'plugin', editable: false});
    }
    if (this.files) {
      for (const {origin, folder, manifest} of await this.files.list(workspace, signal)) {
        const data = parseSkill(manifest);
        if (data) entries.push({...data, id: `${origin}:${folder}`, source: origin === 'workspace' ? 'workspace' : 'personal',
          editable: false, disk: {origin, folder}});
      }
    }
    const disabled = new Set((await this.store.list('disabled-skill:')).map(([key]) => key));
    return entries.map(skill => ({...skill, enabled: !disabled.has(this.disabledKey(skill.id, workspace))}))
      .filter(skill => includeDisabled || skill.enabled);
  }
}
