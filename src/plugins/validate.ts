import { CAPABILITIES, type PluginPackage } from './types.js';
import { encodeJson } from './json.js';

const HANDLER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const KEY = /^[a-zA-Z][a-zA-Z0-9_.-]*$/;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const scopes = new Set(['main', 'work', 'child']);
const fieldTypes = new Set(['text', 'password', 'number', 'boolean', 'select']);

export function skillResourcePath(path: string): boolean {
  return !/[:\\\x00-\x1f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..');
}

function record(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
}

function string(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${label} must be a nonempty string`);
}

function key(value: unknown, label: string): asserts value is string {
  string(value, label);
  if (!KEY.test(value)) throw new Error(`${label} has an invalid format`);
}

function handler(value: unknown, label: string): asserts value is string {
  string(value, label);
  if (!HANDLER.test(value)) throw new Error(`${label} must be a handler name`);
}

function array(value: unknown, label: string): asserts value is unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
}

function unique(values: string[], label: string): void {
  if (new Set(values).size !== values.length) throw new Error(`${label} contains duplicates`);
}

export function extensionName(value: unknown, label: string): asserts value is string {
  string(value, label);
  if (!/^[a-zA-Z][a-zA-Z0-9_.:-]*$/.test(value)) throw new Error(`${label} has an invalid format`);
}

function checkHandlers(value: unknown, label: string): void {
  record(value, label);
  for (const [slot, name] of Object.entries(value)) {
    extensionName(slot, label);
    handler(name, `${label}.${slot}`);
  }
}

export function validateToolMetadata(value: unknown): void {
  record(value, 'tool metadata');
  if (value.pagedResult !== undefined && typeof value.pagedResult !== 'boolean') throw new Error('pagedResult must be boolean');
  const target = value.permissionTarget;
  if (target !== undefined) {
    record(target, 'permissionTarget');
    string(target.field, 'permissionTarget.field');
    if (target.fallbackField !== undefined) string(target.fallbackField, 'permissionTarget.fallbackField');
    if (target.path !== undefined && typeof target.path !== 'boolean') throw new Error('permissionTarget.path must be boolean');
  }
}

const defaults = new Set<string>(CAPABILITIES);
export function validatePackage(input: unknown, capabilities: {has(name: string): boolean} = defaults): PluginPackage {
  const pkg = parsePackage(input);
  for (const name of pkg.manifest.capabilities ?? []) {
    if (!capabilities.has(name)) throw new Error(`Unknown capability: ${name}`);
  }
  return pkg;
}

export function parsePackage(input: unknown): PluginPackage {
  // Copy into plain JSON data so callers cannot change validation results through getters.
  const pkg = JSON.parse(encodeJson(input, 4 * 1024 * 1024)) as unknown;
  record(pkg, 'package');
  record(pkg.manifest, 'manifest');
  const manifest = pkg.manifest;
  key(manifest.id, 'manifest.id');
  string(manifest.name, 'manifest.name');
  string(manifest.version, 'manifest.version');
  string(pkg.source, 'source');
  if (pkg.skills !== undefined) {
    array(pkg.skills, 'skills');
    const names: string[] = [];
    for (const skill of pkg.skills) {
      record(skill, 'skill');
      string(skill.name, 'skill.name');
      string(skill.description, 'skill.description');
      string(skill.content, 'skill.content');
      if (skill.when !== undefined) string(skill.when, 'skill.when');
      if (skill.resources !== undefined) {
        record(skill.resources, 'skill.resources');
        for (const [path, text] of Object.entries(skill.resources)) {
          if (!skillResourcePath(path) || path === 'SKILL.md' || typeof text !== 'string') throw new Error('Invalid skill text resource');
        }
      }
      names.push(skill.name);
    }
    unique(names, 'skills');
  }
  if (manifest.desktopOnly !== undefined && typeof manifest.desktopOnly !== 'boolean') throw new Error('desktopOnly must be boolean');
  if (manifest.identityMode !== undefined && manifest.identityMode !== 'append' && manifest.identityMode !== 'replace') {
    throw new Error('identityMode must be append or replace');
  }
  if (manifest.apiVersion !== undefined && !(Number.isSafeInteger(manifest.apiVersion) && Number(manifest.apiVersion) > 0)) {
    string(manifest.apiVersion, 'apiVersion');
  }
  if (manifest.networkDomains !== undefined) {
    array(manifest.networkDomains, 'networkDomains');
    for (const domain of manifest.networkDomains) {
      string(domain, 'networkDomains');
      if (domain.length > 253 || domain.split('.').some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))
          || new URL('https://' + domain).hostname !== domain.toLowerCase()) throw new Error('Invalid networkDomains host');
    }
    unique(manifest.networkDomains.map(domain => String(domain).toLowerCase()), 'networkDomains');
  }
  if (manifest.services !== undefined) {
    checkHandlers(manifest.services, 'services');
    for (const name of Object.keys(manifest.services as object)) key(name, 'service');
  }
  if (manifest.subscriptions !== undefined) {
    checkHandlers(manifest.subscriptions, 'subscriptions');
    for (const topic of Object.keys(manifest.subscriptions as object)) {
      const parts = topic.split(':');
      if (parts.length !== 2 || !parts.every(part => KEY.test(part))) throw new Error('Invalid subscription topic');
    }
  }
  if (manifest.extensions !== undefined) record(manifest.extensions, 'extensions');
  for (const label of ['capabilities', 'optionalCapabilities']) {
    const names = manifest[label];
    if (names === undefined) continue;
    array(names, label);
    for (const name of names) extensionName(name, label);
    unique(names as string[], label);
  }
  for (const label of ['hooks', 'prompts', 'slots']) {
    if (manifest[label] !== undefined) checkHandlers(manifest[label], label);
  }
  for (const label of ['actions', 'middleware']) {
    const declarations = manifest[label];
    if (declarations === undefined) continue;
    array(declarations, label);
    const names: string[] = [];
    for (const item of declarations) {
      record(item, label);
      extensionName(item.name, label);
      names.push(item.name);
      handler(item.handler, label);
      if (label === 'actions') {
        if (typeof item.readOnly !== 'boolean' || (item.mutatesWorkspace !== undefined && item.mutatesWorkspace !== false)) {
          throw new Error('Actions require a readOnly flag and cannot mutate the workspace');
        }
        validateToolMetadata(item);
      } else if (item.priority !== undefined && !Number.isFinite(item.priority)) throw new Error('Invalid middleware priority');
    }
    if (label === 'actions') unique(names, label);
  }
  const fields: string[] = [];
  if (manifest.fields !== undefined) {
    array(manifest.fields, 'fields');
    for (const field of manifest.fields) {
      record(field, 'field');
      key(field.key, 'field.key');
      fields.push(field.key);
      string(field.label, 'field.label');
      if (typeof field.type !== 'string' || !fieldTypes.has(field.type)) throw new Error('Unknown field type');
      if (field.options !== undefined) {
        array(field.options, 'field.options');
        for (const option of field.options) string(option, 'field option');
        if (field.type !== 'select') throw new Error('options are only valid for select fields');
      }
      if (field.type === 'select' && (!Array.isArray(field.options) || field.options.length === 0)) throw new Error('select fields require options');
      if (field.visibleWhen !== undefined) {
        record(field.visibleWhen, 'field.visibleWhen');
        key(field.visibleWhen.key, 'field.visibleWhen.key');
        if (!Object.hasOwn(field.visibleWhen, 'equals')) throw new Error('visibleWhen requires equals');
      }
    }
    unique(fields, 'fields');
    for (const field of manifest.fields) {
      record(field, 'field');
      if (field.visibleWhen !== undefined) {
        record(field.visibleWhen, 'field.visibleWhen');
        if (!fields.includes(field.visibleWhen.key as string)) throw new Error('visibleWhen refers to an unknown field');
      }
    }
  }
  if (manifest.pages !== undefined) {
    array(manifest.pages, 'pages');
    const ids: string[] = [];
    for (const page of manifest.pages) {
      record(page, 'page');
      if (Object.hasOwn(page, 'html')) throw new Error('Unknown page property: html');
      key(page.id, 'page.id');
      ids.push(page.id);
      string(page.title, 'page.title');
      if (page.description !== undefined && typeof page.description !== 'string') throw new Error('page.description must be text');
      if (page.fields !== undefined) {
        array(page.fields, 'page.fields');
        for (const field of page.fields) {
          if (typeof field !== 'string' || !fields.includes(field)) throw new Error('page refers to an unknown field');
        }
        unique(page.fields as string[], 'page.fields');
      }
      if (page.records !== undefined) {
        record(page.records, 'page.records');
        string(page.records.listTool, 'page.records.listTool');
        string(page.records.readTool, 'page.records.readTool');
        for (const name of ['removeTool', 'createTool', 'updateTool', 'label']) {
          if (page.records[name] !== undefined) string(page.records[name], `page.records.${name}`);
        }
        for (const name of ['fields', 'filters']) {
          const definitions = page.records[name];
          if (definitions === undefined) continue;
          array(definitions, `page.records.${name}`);
          const keys: string[] = [];
          for (const definition of definitions) {
            record(definition, 'record field');
            key(definition.key, 'record field key');
            keys.push(definition.key);
            string(definition.label, 'record field label');
            if (typeof definition.type !== 'string' || !['text', 'textarea', 'select', 'boolean', 'number', 'datetime'].includes(definition.type)) throw new Error('Invalid record field type');
            if (definition.required !== undefined && typeof definition.required !== 'boolean') throw new Error('Invalid record field required flag');
            if (definition.type === 'select') {
              array(definition.options, 'record field options');
              for (const option of definition.options) string(option, 'record field option');
            }
          }
          unique(keys, name);
        }
      }
    }
    unique(ids, 'pages');
  }
  if (manifest.tools !== undefined) {
    array(manifest.tools, 'tools');
    const names: string[] = [];
    for (const tool of manifest.tools) {
      record(tool, 'tool');
      string(tool.name, 'tool.name');
      if (!TOOL_NAME.test(tool.name)) throw new Error('tool.name must contain 1 to 64 letters, digits, hyphens or underscores');
      names.push(tool.name);
      handler(tool.handler, 'tool.handler');
      validateToolMetadata(tool);
      string(tool.description, 'tool.description');
      record(tool.inputSchema, 'tool.inputSchema');
      if (typeof tool.readOnly !== 'boolean' || typeof tool.mutatesWorkspace !== 'boolean') throw new Error('tool flags must be boolean');
      if (tool.readOnly && tool.mutatesWorkspace) throw new Error('a read-only tool cannot mutate the workspace');
      if (tool.scopes !== undefined) {
        array(tool.scopes, 'tool.scopes');
        for (const scope of tool.scopes) if (typeof scope !== 'string' || !scopes.has(scope)) throw new Error('Unknown tool scope');
        unique(tool.scopes as string[], 'tool.scopes');
      }
    }
    unique(names, 'tools');
  }
  const pack = pkg as unknown as PluginPackage;
  const {commands, panels, mcpTemplates, attachmentTypes, actions} = pack.manifest;
  if (attachmentTypes !== undefined) {
    array(attachmentTypes, 'attachmentTypes');
    for (const value of attachmentTypes) {
      if (typeof value !== 'string' || !/^(?:\.[a-z0-9][a-z0-9.+_-]*|[a-z0-9-]+\/[a-z0-9][a-z0-9.+_-]*)$/i.test(value)) {
        throw new Error('Invalid attachmentTypes MIME or extension');
      }
    }
  }
  for (const items of [commands, panels]) {
    if (items === undefined) continue;
    array(items, 'commands/panels');
    for (const item of items as unknown[]) {
      record(item, 'command/panel');
      const action = actions?.find(entry => entry.name === item.action);
      if (!action) throw new Error('Unknown plugin action');
      if (items === panels) {
        string(item.title, 'panel.title');
        if (!action.readOnly) throw new Error('Panel action must be read-only');
      } else {
        string(item.name, 'command.name');
        if (!/^[a-z][a-z0-9_-]{0,31}$/.test(item.name)) throw new Error('Invalid command name');
        string(item.description, 'command.description');
      }
    }
  }
  if (commands) unique(commands.map(item => item.name), 'commands');
  if (mcpTemplates !== undefined) {
    array(mcpTemplates, 'mcpTemplates');
    for (const server of mcpTemplates) {
      record(server, 'MCP template');
      if (typeof server.id !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(server.id)) throw new Error('Invalid MCP id');
      const fields = ['id', 'transport'];
      if (server.transport === 'http') {
        fields.push('url');
        string(server.url, 'MCP URL');
        const url = new URL(server.url);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid MCP URL');
      } else if (server.transport === 'stdio') {
        fields.push('command', 'args');
        string(server.command, 'MCP command');
        if (server.args !== undefined) {
          array(server.args, 'MCP args');
          for (const arg of server.args) if (typeof arg !== 'string') throw new Error('Invalid MCP args');
        }
      } else throw new Error('Invalid MCP transport');
      const values = server.transport === 'http' ? [server.url] : [server.command, ...server.args ?? []];
      if (values[0] !== values[0].trim() || values.some(value => /[\0\u202a-\u202e\u2066-\u2069]/u.test(value))) {
        throw new Error('Invalid MCP display or command');
      }
      if (Object.keys(server).some(key => !fields.includes(key))) throw new Error('Unsupported MCP template field');
    }
    unique(mcpTemplates.map(server => server.id), 'mcpTemplates');
  }
  for (const page of pack.manifest.pages ?? []) {
    if (!page.records) continue;
    for (const action of ['listTool', 'readTool', 'removeTool', 'createTool', 'updateTool'] as const) {
      const name = page.records[action];
      if (name !== undefined && !pack.manifest.tools?.some(tool => tool.name === name && !tool.mutatesWorkspace
        && tool.readOnly === (action === 'listTool' || action === 'readTool') && (!tool.scopes || tool.scopes.includes('main')))) {
        throw new Error(`Invalid record tool for page ${page.id}`);
      }
    }
  }
  return pack;
}
