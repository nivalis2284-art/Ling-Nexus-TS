import { McpManager, type McpServerConfig } from './mcp.js';
import { ProcessManager } from './processes.js';
import { workspaceTools } from './workspace.js';
import type { Tool } from './types.js';

export type { Tool, ToolContext } from './types.js';
export type { McpServerConfig } from './mcp.js';
export { resolveWorkspaceWriteKey } from './workspace.js';

export interface DesktopToolsHost {
  mcpServers?: McpServerConfig[];
  processDirectory?: string;
  /** Optional host networking policy for configured MCP HTTP servers. */
  fetch?: typeof fetch;
  onMcpChange?: () => void;
}

/** One instance owns its managed processes and MCP connections. */
export class DesktopTools {
  readonly processes: ProcessManager;
  private readonly mcp: McpManager;

  constructor(host: DesktopToolsHost = {}) {
    this.processes = new ProcessManager(host.processDirectory);
    this.mcp = new McpManager(host.mcpServers, host.fetch, host.onMcpChange);
  }

  getTools(workspace: string, processes = this.processes): Tool[] {
    return [...workspaceTools(workspace), ...processes.tools(workspace), ...this.mcp.tools(workspace)];
  }

  refreshMcp(servers?: McpServerConfig[], reconnect?: boolean | string): Promise<void> {
    return this.mcp.refresh(servers, reconnect);
  }

  mcpStatus(): Record<string, string> { return this.mcp.status(); }

  async close(): Promise<void> {
    const results = await Promise.allSettled([this.processes.close(), this.mcp.close()]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }
}

export function createDesktopTools(host?: DesktopToolsHost): DesktopTools {
  return new DesktopTools(host);
}
