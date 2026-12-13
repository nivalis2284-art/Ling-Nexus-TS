import { redactMcpError } from './tools/mcp.js';
import { createHash } from 'node:crypto';
import { choice, errorText, nonempty, object, string, type Input } from '../core/input.js';
import { get, row, Serial, type Storage } from '../core/storage.js';
import type { DesktopTools, McpServerConfig } from './tools/index.js';

type PublicServer = (Omit<Extract<McpServerConfig, {transport: 'http'}>, 'headers'> & {headerKeys: string[]})
  | (Omit<Extract<McpServerConfig, {transport: 'stdio'}>, 'env'> & {envKeys: string[]});
interface SavedServer {
  server: PublicServer;
  credentialRef?: string;
}

function strings(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${name}必须是列表`);
  return value.map(item => string(item, name));
}

function key(value: unknown): string {
  const id = nonempty(value, 'MCP 标识');
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(id)) throw new Error('MCP 标识只允许 1 至 32 位字母、数字、下划线、连字符');
  return id;
}

function info(input: Input): PublicServer {
  const common: Pick<PublicServer, 'id' | 'trustHints' | 'readOnlyTools' | 'mutatesWorkspace' | 'timeoutMs'> = {id: key(input.id)};
  if (input.trustHints !== undefined) common.trustHints = input.trustHints === true;
  if (input.readOnlyTools !== undefined) common.readOnlyTools = strings(input.readOnlyTools, '只读工具');
  if (input.mutatesWorkspace !== undefined) {
    common.mutatesWorkspace = typeof input.mutatesWorkspace === 'boolean' ? input.mutatesWorkspace : strings(input.mutatesWorkspace, '写入工作区的工具');
  }
  if (input.timeoutMs !== undefined) {
    if (!Number.isSafeInteger(input.timeoutMs) || Number(input.timeoutMs) < 0) {
      throw new Error('MCP 超时须为非负整数，0 表示不限');
    }
    if (input.timeoutMs) common.timeoutMs = Number(input.timeoutMs);
  }
  const transport = choice(input.transport, ['http', 'stdio'], 'MCP 传输方式');
  if (transport === 'http') {
    const url = new URL(nonempty(input.url, 'MCP 地址'));
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('请填写 HTTP(S) 地址');
    return {...common, transport, url: url.href, headerKeys: []};
  }
  return {...common, transport, command: nonempty(input.command, 'MCP 程序'),
    args: input.args === undefined ? [] : strings(input.args, 'MCP 参数'),
    cwd: input.cwd ? string(input.cwd, 'MCP 目录') : undefined, envKeys: []};
}

export class McpSettings {
  private records: SavedServer[] = [];
  private error?: string;
  private readonly serial = new Serial();

  constructor(private readonly tools: DesktopTools, private readonly state: Storage, private readonly secrets: Storage) {}

  async start(): Promise<void> {
    this.records = await get<SavedServer[]>(this.state, 'desktop:mcp') ?? [];
  }

  connect(): Promise<void> { return this.refresh(); }

  call(action: string, input: Input, signal?: AbortSignal): Promise<unknown> {
    return action === 'mcp.list' ? Promise.resolve({servers: this.records.map(({server}) => ({...server, error: this.tools.mcpStatus()[server.id]})), error: this.error})
      : this.serial.run(() => {
        signal?.throwIfAborted();
        return this.update(action, input);
      });
  }

  private async update(action: string, input: Input): Promise<unknown> {
    if (action === 'mcp.get') {
      const record = this.records.find(item => item.server.id === key(input.id));
      if (!record) throw new Error('MCP 服务已不存在');
      const values = record.credentialRef ? await get<Record<string, string>>(this.secrets, record.credentialRef) : undefined;
      return {...record.server, [record.server.transport === 'http' ? 'headers' : 'env']: values ?? {}};
    }
    if (action === 'mcp.refresh') {
      const id = input.id === undefined ? undefined : key(input.id);
      if (id && !this.records.some(record => record.server.id === id)) throw new Error('MCP 服务已不存在');
      await this.refresh(true, id);
      return null;
    }
    if (action === 'mcp.remove') {
      const id = key(input.id);
      const old = this.records.find(record => record.server.id === id);
      await this.save(this.records.filter(record => record !== old), old?.credentialRef);
      return null;
    }
    if (action === 'mcp.import') {
      if (input.confirmed !== true) throw new Error('导入服务需要所有者确认');
      const data = object(input.server);
      const server = info(data.transport === 'http'
        ? {id: data.id, transport: data.transport, url: data.url}
        : {id: data.id, transport: data.transport, command: data.command, args: data.args});
      if (this.records.some(item => item.server.id === server.id)) throw new Error('MCP 标识已存在，请在 MCP 设置中管理');
      await this.save([...this.records, {server}]);
      return null;
    }
    if (action !== 'mcp.save') throw new Error(`未知接口 ${action}`);
    const data = object(input.server);
    const server = info(data);
    const old = this.records.find(record => record.server.id === server.id);
    const updates = object((server.transport === 'http' ? data.headers : data.env) ?? {}, 'MCP 凭据');
    const values: Record<string, string> = Object.create(null);
    if (old?.credentialRef && old.server.transport === server.transport) Object.assign(values, await get(this.secrets, old.credentialRef));
    for (const [name, value] of Object.entries(updates)) {
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) throw new Error(`无效的 MCP 凭据名称：${name}`);
      const nameKey = server.transport === 'http' ? name.toLowerCase() : name;
      if (value === null) delete values[nameKey];
      else values[nameKey] = string(value, 'MCP 凭据值');
    }
    const keys = Object.keys(values);
    if (server.transport === 'http') server.headerKeys = keys;
    else server.envKeys = keys;
    const credentialRef = keys.length ? `desktop:mcp:${server.id}:${crypto.randomUUID()}` : undefined;
    if (credentialRef) await this.secrets.set([row(credentialRef, values)]);
    await this.save([...this.records.filter(record => record !== old), {server, credentialRef}], old?.credentialRef);
    return null;
  }

  private async save(records: SavedServer[], old?: string): Promise<void> {
    await this.state.set([row('desktop:mcp', records)]);
    this.records = records;
    await this.refresh();
    if (old) await this.secrets.set([[old, null]]);
  }

  private async refresh(reconnect = false, id?: string): Promise<void> {
    const configs: McpServerConfig[] = [];
    const credentialsSeen: Record<string, string>[] = [];
    for (const {server, credentialRef} of this.records) {
      const credentials = credentialRef ? await get<Record<string, string>>(this.secrets, credentialRef) : undefined;
      if (credentials) credentialsSeen.push(credentials);
      const revision = createHash('sha256').update(JSON.stringify({server, credentialRef})).digest('hex');
      if (server.transport === 'http') {
        const {headerKeys: _keys, ...config} = server;
        configs.push({...config, revision, headers: credentials});
      } else {
        const {envKeys: _keys, ...config} = server;
        configs.push({...config, revision, env: credentials});
      }
    }
    void this.tools.refreshMcp(configs, reconnect ? id ?? true : false).then(() => {
      this.error = undefined;
    }, error => {
      this.error = credentialsSeen.reduce((message, values) => redactMcpError(message, values), errorText(error));
    });
  }
}
