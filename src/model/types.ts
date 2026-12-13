export type Protocol = BuiltinProtocol | `plugin:${string}`;
export type BuiltinProtocol = keyof typeof import('./requests.js').builtinProtocols;

export interface ModelProfile {
  id: string;
  protocol: Protocol;
  baseUrl: string;
  model: string;
  contextWindow: number;
  maxOutputTokens: number;
  /** Maximum idle time in milliseconds; 0 or omission means unlimited. */
  timeoutMs?: number;
  capabilities?: {
    tools?: boolean;
    images?: boolean;
    promptCache?: boolean;
    temperature?: boolean;
    topP?: boolean;
    effort?: readonly string[];
  };
  temperature?: number;
  topP?: number;
  effort?: string;
  promptCache?: boolean;
  promptCacheKey?: string;
  promptCacheTtl?: '5m' | '1h' | 'in_memory' | '24h';
  anthropicThinking?: 'adaptive' | 'disabled';
}

export interface EmbeddingProfile {
  id: string;
  baseUrl: string;
  model: string;
  /** Maximum request time in milliseconds; 0 or omission means unlimited. */
  timeoutMs?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  inputError?: string;
  inputErrorKey?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface NativeContinuation {
  protocol: Protocol;
  model: string;
  route: string;
  snapshot: string;
  content: unknown;
}

export interface TokenUsage {
  /** Total input tokens, including tokens read from or written to the cache. */
  input?: number;
  /** Total output tokens, including any reasoning tokens the provider counts as output. */
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ToolOutputReference {
  id: string;
  length: number;
}

export interface ToolApproval {
  id: string;
  status: 'completed' | 'failed' | 'expired' | 'declined' | 'cancelled' | 'unknown';
  superseded?: string[];
}

export interface ToolResult {
  pagedResult?: boolean;
  id: string;
  content: string;
  error?: boolean;
  outcome?: 'unknown';
  approval?: ToolApproval;
  output?: ToolOutputReference;
}

export type Message =
  | {
      role: 'user';
      text: string;
      attachments?: { mediaType: string; data: string }[];
      source?: unknown;
    }
  | {
      role: 'assistant';
      text: string;
      calls: ToolCall[];
      /** The response was truncated or interrupted and can be continued. */
      incomplete?: boolean;
      thinking?: string;
      usage?: TokenUsage;
      native?: NativeContinuation;
      source?: unknown;
    }
  | {
      role: 'tool';
      results: ToolResult[];
      source?: unknown;
    };

export interface GenerateInput {
  system: { static: string[]; dynamic: string[] };
  messages: Message[];
  tools: ToolDefinition[];
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
  /** Append readable reasoning; the returned thinking is authoritative on completion. */
  onThinkingDelta?: (text: string) => void;
  /** Discard both answer and thinking deltas from the previous attempt. */
  onReset?: () => void;
  onRetry?: (at: number | undefined) => void;
  beforeRetry?: () => Promise<void>;
  onAttempt?: (request: {url: string; body: Record<string, unknown>; attempt: number}) => Promise<
    (status: 'completed' | 'failed' | 'cancelled', error?: string) => Promise<void>
  >;
}
