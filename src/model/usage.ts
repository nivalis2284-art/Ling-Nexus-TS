import type { Protocol, TokenUsage } from './types.js';

type WireUsage = Record<string, unknown>;

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function updateAnthropicUsage(target: WireUsage, cumulative?: WireUsage | null): void {
  for (const field of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    const value = tokenCount(cumulative?.[field]);
    if (value !== undefined) target[field] = value;
  }
}

export function readUsage(protocol: Protocol, wire?: WireUsage | null): TokenUsage | undefined {
  if (!wire) return undefined;
  const chat = protocol === 'openai_chat_completions';
  const anthropic = protocol === 'anthropic_messages';
  const rawDetails = chat ? wire.prompt_tokens_details : wire.input_tokens_details;
  const details = rawDetails && typeof rawDetails === 'object' ? rawDetails as WireUsage : undefined;
  const cacheRead = anthropic
    ? tokenCount(wire.cache_read_input_tokens)
    : tokenCount(details?.cached_tokens) ?? (chat ? tokenCount(wire.prompt_cache_hit_tokens) : undefined);
  const cacheWrite = tokenCount(anthropic ? wire.cache_creation_input_tokens : details?.cache_write_tokens);
  const rawInput = tokenCount(chat ? wire.prompt_tokens : wire.input_tokens);
  const input = anthropic && rawInput !== undefined
    ? tokenCount(rawInput + (cacheRead ?? 0) + (cacheWrite ?? 0))
    : rawInput;
  const output = tokenCount(chat ? wire.completion_tokens : wire.output_tokens);
  const usage: TokenUsage = {};
  if (input !== undefined) usage.input = input;
  if (output !== undefined) usage.output = output;
  if (cacheRead !== undefined) usage.cacheRead = cacheRead;
  if (cacheWrite !== undefined) usage.cacheWrite = cacheWrite;
  return Object.keys(usage).length ? usage : undefined;
}
