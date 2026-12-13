import { createHash, randomUUID } from 'node:crypto';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ToolMetadata } from '../../plugins/types.js';
import { validateToolMetadata } from '../../plugins/validate.js';
import { redact } from '../../model/errors.js';
import { checkAbort, type Tool } from './types.js';
import { workspaceForContext } from './workspace.js';

interface McpCommonConfig {
  id: string;
  revision?: string;
  /** Trust server readOnlyHint only when explicitly enabled by the owner. */
  trustHints?: boolean;
  /** Original MCP tool names explicitly designated read-only by the owner. */
  readOnlyTools?: string[];
  /** Mark every tool, or selected original MCP tool names, as workspace-changing. */
  mutatesWorkspace?: boolean | string[];
  timeoutMs?: number;
}

export type McpServerConfig = McpCommonConfig & (
  | { transport: 'http'; url: string; headers?: Record<string, string> }
  | { transport: 'stdio'; command: string; args?: string[]; cwd?: string; env?: Record<string, string> }
);

interface ConnectedTool extends ToolMetadata {
  client: Client;
  server: McpServerConfig;
  remoteName: string;
  name: string;
  revision: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  mutatesWorkspace: boolean;
}

function toolName(serverId: string, remoteName: string): string {
  const result = `mcp_${serverId}_${remoteName}`.replace(/[^A-Za-z0-9_-]/g, '_');
  return result.length <= 64 ? result : shortName(result, serverId, remoteName);
}

function shortName(name: string, serverId: string, remoteName: string): string {
  const hash = createHash('sha256').update(JSON.stringify([serverId, remoteName])).digest('hex').slice(0, 12);
  return `${name.slice(0, 51)}_${hash}`;
}

function configuredEnvironment(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  for (const [name, value] of Object.entries(extra)) {
    if (process.platform === 'win32') {
      for (const inherited of Object.keys(env)) {
        if (inherited.toUpperCase() === name.toUpperCase()) delete env[inherited];
      }
    }
    env[name] = value;
  }
  return env;
}

function serverSecrets(server: McpServerConfig): Record<string, string> {
  if (server.transport === 'stdio') return server.env ?? {};
  const secrets = {...server.headers};
  try {
    const url = new URL(server.url);
    if (url.username) secrets.username = decodeURIComponent(url.username);
    if (url.password) secrets.password = decodeURIComponent(url.password);
    if (url.username || url.password) secrets.basic = Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64');
    for (const [key, value] of url.searchParams) secrets[key] = value;
  } catch { /* Invalid URLs are reported by the connection. */ }
  return secrets;
}

export function redactMcpError(message: string, credentials: Record<string, string> = {}): string {
  const values = Object.values(credentials).filter(value => value.length >= 4).sort((a, b) => b.length - a.length);
  let result = redact(message, values);
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const [name, value] of Object.entries(credentials)) {
    if (!value || value.length >= 4) continue;
    const key = escape(name);
    const secret = escape(value);
    result = result.replace(new RegExp(`(["']?\\b${key}["']?\\s*[:=]\\s*["']?)${secret}(?=$|[\\s"'&,}])`, 'gi'),
      '$1[已隐藏]');
  }
  return result;
}

function redactResult(value: unknown, credentials: Record<string, string> = {}): unknown {
  if (typeof value === 'string') return redactMcpError(value, credentials);
  if (Array.isArray(value)) return value.map(item => redactResult(item, credentials));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactResult(item, credentials)]));
  return value;
}

export class McpManager {
  private servers: McpServerConfig[];
  private readonly fetch?: typeof fetch;
  private readonly connections = new Map<string, {server: McpServerConfig; client: Client; tools: ConnectedTool[]}>();
  private readonly failures = new Map<string, string>();
  private readonly pending = new Map<string, {controller: AbortController; task: Promise<void>}>();
  private readonly stderr = new Map<string, string>();

  status(): Record<string, string> {
    return Object.fromEntries(this.failures);
  }
  private closed = false;

  constructor(servers: McpServerConfig[] = [], fetchOverride?: typeof fetch, private readonly onChange?: () => void) {
    this.servers = servers;
    this.fetch = fetchOverride;
  }

  async refresh(servers?: McpServerConfig[], reconnect: boolean | string = servers === undefined): Promise<void> {
    if (this.closed) throw new Error('Desktop tools are closed');
    const next = new Map<string, McpServerConfig>();
    for (const server of servers ?? this.servers) {
      if (!/^[A-Za-z0-9_-]+$/.test(server.id) || next.has(server.id)) throw new Error('Invalid or duplicate MCP server id: ' + server.id);
      next.set(server.id, server);
    }
    const previous = new Map(this.servers.map(server => [server.id, server]));
    this.servers = [...next.values()];
    const tasks: Promise<void>[] = [];
    for (const id of new Set([...previous.keys(), ...next.keys()])) {
      const server = next.get(id), old = previous.get(id);
      const pending = this.pending.get(id), connection = this.connections.get(id);
      const replace = !server || reconnect === true || reconnect === id || (old && !this.sameConfig(old, server));
      if (!replace && (pending || connection || (old && typeof reconnect === 'string'))) {
        if (pending && typeof reconnect !== 'string') tasks.push(pending.task);
        continue;
      }
      pending?.controller.abort(new Error('MCP 配置已更新'));
      this.connections.delete(id);
      if (!server) this.failures.delete(id);
      const controller = new AbortController();
      const task = Promise.allSettled([pending?.task, connection?.client.close()]).then(async () => {
        if (server && !this.closed && !controller.signal.aborted) await this.connectOne(server, controller.signal);
      }).finally(() => {
        if (this.pending.get(id)?.controller === controller) this.pending.delete(id);
      });
      this.pending.set(id, {controller, task});
      tasks.push(task);
    }
    await Promise.all(tasks);
  }

  private sameConfig(a: McpServerConfig, b: McpServerConfig): boolean {
    return a.revision && b.revision ? a.revision === b.revision : JSON.stringify(a) === JSON.stringify(b);
  }

  private async connectOne(server: McpServerConfig, signal: AbortSignal): Promise<void> {
    const client = new Client({name: 'nexus', version: '1.0.0'});
    // The SDK otherwise imposes a 60-second timeout even when none was requested.
    if (server.timeoutMs === undefined) {
      (client as unknown as {_setupTimeout: () => void})._setupTimeout = () => {};
    }
    let closing: Promise<void> | undefined;
    const abort = () => { closing = client.close().catch(() => undefined); };
    signal.addEventListener('abort', abort, {once: true});
    this.stderr.delete(server.id);
    this.failures.set(server.id, '正在连接');
    this.onChange?.();
    const connectionRevision = server.revision ?? randomUUID();
    try {
      if (server.timeoutMs !== undefined && (!Number.isInteger(server.timeoutMs) || server.timeoutMs < 1)) {
        throw new Error('MCP timeoutMs must be a positive integer');
      }
      let transport: StdioClientTransport | StreamableHTTPClientTransport;
      if (server.transport === 'http') {
        const url = new URL(server.url);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('MCP URL must use HTTP or HTTPS');
        const headers = new Headers(server.headers);
        if ((url.username || url.password) && !headers.has('authorization')) {
          const user = decodeURIComponent(url.username);
          const password = decodeURIComponent(url.password);
          headers.set('authorization', 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64'));
        }
        url.username = '';
        url.password = '';
        transport = new StreamableHTTPClientTransport(url, {
          requestInit: {headers},
          fetch: this.fetch,
        });
      } else {
        if (!server.command) throw new Error('MCP stdio command is required');
        transport = new StdioClientTransport({
          command: server.command,
          args: server.args,
          cwd: server.cwd,
          env: configuredEnvironment(server.env),
          stderr: 'pipe',
        });
        transport.stderr?.on('data', (chunk: Buffer) => {
          this.stderr.set(server.id, ((this.stderr.get(server.id) ?? '') + chunk.toString('utf8')).slice(-8192));
        });
      }
      await client.connect(transport, {timeout: server.timeoutMs, signal});
      const tools = await this.catalog(client, server, connectionRevision, signal);
      signal.throwIfAborted();
      const entry = {client, server, tools};
      this.connections.set(server.id, entry);
      this.failures.delete(server.id);
      this.onChange?.();
      client.onclose = () => {
        if (this.connections.get(server.id) !== entry) return;
        this.connections.delete(server.id);
        this.failures.set(server.id, this.formatError(server, '连接已关闭，可刷新重连'));
        this.onChange?.();
      };
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        try {
          const updated = await this.catalog(client, server, connectionRevision);
          if (this.connections.get(server.id) === entry) {
            entry.tools = updated;
            this.failures.delete(server.id);
            this.onChange?.();
          }
        } catch (error) {
          if (this.connections.get(server.id) === entry) {
            entry.tools = [];
            this.failures.set(server.id, this.formatError(server, error));
            this.onChange?.();
          }
        }
      });
    } catch (error) {
      if (this.connections.get(server.id)?.client === client) this.connections.delete(server.id);
      if (!signal.aborted) {
        this.failures.set(server.id, this.formatError(server, error));
        this.onChange?.();
      }
      await (closing ?? client.close().catch(() => undefined));
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  private formatError(server: McpServerConfig, error: unknown): string {
    const detail = this.stderr.get(server.id)?.trim();
    const message = redactMcpError((error instanceof Error ? error.message.trim() : String(error)) + (detail ? `\n${detail}` : ''),
      serverSecrets(server));
    return error instanceof StreamableHTTPError && error.code ? 'HTTP ' + error.code + ' · ' + message : message;
  }

  private async catalog(client: Client, server: McpServerConfig, connectionRevision: string, signal?: AbortSignal): Promise<ConnectedTool[]> {
    const tools: ConnectedTool[] = [];
    const names = new Set<string>();
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: server.timeoutMs, signal });
      for (const remote of page.tools) {
        const name = toolName(server.id, remote.name);
        if (names.has(remote.name)) continue;
        names.add(remote.name);
        const mutatesWorkspace = server.mutatesWorkspace === true
          || (Array.isArray(server.mutatesWorkspace) && server.mutatesWorkspace.includes(remote.name));
        const ownerAllowsReadOnly = server.readOnlyTools?.includes(remote.name) === true;
        const trustedHint = server.trustHints === true && remote.annotations?.readOnlyHint === true
          && remote.annotations?.destructiveHint !== true;
        const readOnly = !mutatesWorkspace && (ownerAllowsReadOnly || trustedHint);
        const metadata = remote._meta?.['nexus/tool'] ?? {};
        validateToolMetadata(metadata);
        const {pagedResult, permissionTarget} = metadata as ToolMetadata;
        const revision = createHash('sha256').update(JSON.stringify({
          connectionRevision, name, pagedResult, permissionTarget, inputSchema: remote.inputSchema, description: remote.description, readOnly, mutatesWorkspace,
        })).digest('hex');
        tools.push({
          client, server, remoteName: remote.name, name, revision, pagedResult, permissionTarget,
          description: remote.description ?? `Tool ${remote.name} from MCP server ${server.id}`,
          inputSchema: remote.inputSchema,
          readOnly,
          mutatesWorkspace,
        });
      }
      cursor = page.nextCursor;
      if (cursor && seenCursors.has(cursor)) throw new Error(`MCP server ${server.id} repeated a pagination cursor`);
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return tools;
  }

  private toolNames(): Map<string, ConnectedTool[]> {
    const names = new Map<string, ConnectedTool[]>();
    for (const {tools} of this.connections.values()) {
      for (const tool of tools) {
        const group = names.get(tool.name);
        if (group) group.push(tool);
        else names.set(tool.name, [tool]);
      }
    }
    for (const [name, group] of [...names]) {
      if (group.length < 2) continue;
      names.delete(name);
      for (const tool of group) names.set(shortName(name, tool.server.id, tool.remoteName), [tool]);
    }
    return names;
  }

  tools(workspace: string): Tool[] {
    return [...this.toolNames()].map(([name, [tool]]) => ({
      name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly,
      mutatesWorkspace: tool.mutatesWorkspace,
      revision: tool.revision,
      pagedResult: tool.pagedResult, permissionTarget: tool.permissionTarget,
      resultFailed: (value: unknown) => Boolean(value && typeof value === 'object' && 'isError' in value && value.isError === true),
      execute: async (args, ctx) => {
        await workspaceForContext(workspace, ctx);
        checkAbort(ctx.signal);
        const current = this.toolNames().get(name);
        if (current?.length !== 1 || current[0] !== tool) throw new Error('MCP tool revision changed; retrieve the current tool before execution');
        try {
          const result = await tool.client.callTool(
            { name: tool.remoteName, arguments: args },
            undefined,
            { signal: ctx.signal, timeout: tool.server.timeoutMs },
          );
          if (result.isError) {
            return redactResult(result, serverSecrets(tool.server));
          }
          return result;
        } catch (error) {
          throw new Error(this.formatError(tool.server, error));
        }
      },
    }));
  }

  async close(): Promise<void> {
    this.closed = true;
    const pending = [...this.pending.values()];
    for (const {controller} of pending) controller.abort(new Error('MCP 正在关闭'));
    await Promise.allSettled(pending.map(({task}) => task));
    const entries = [...this.connections.values()];
    this.connections.clear();
    await Promise.all(entries.map(entry => entry.client.close()));
  }
}
