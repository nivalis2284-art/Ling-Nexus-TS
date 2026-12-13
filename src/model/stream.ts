import { GatewayError, streamError } from './errors.js';
import { nativeContinuation } from './requests.js';
import type { BuiltinProtocol, Message, ModelProfile, TokenUsage, ToolCall } from './types.js';
import { readUsage, updateAnthropicUsage } from './usage.js';

type Wire = Record<string, any>;
type Assistant = Extract<Message, { role: 'assistant' }>;

function toolArgs(value: unknown): Record<string, unknown> {
  if (value == null || (typeof value === 'string' && !value.trim())) return {};
  let parsed: unknown;
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    throw new GatewayError('Model returned invalid tool argument JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GatewayError('Model returned tool arguments that are not an object');
  }
  return parsed as Record<string, unknown>;
}

function toolCall(id: unknown, name: unknown, args: unknown): ToolCall {
  if (typeof id !== 'string' || !id || typeof name !== 'string' || !name) {
    throw new GatewayError('Model returned a tool call without an id or name');
  }
  try {
    return { id, name, args: toolArgs(args) };
  } catch (error) {
    if (!(error instanceof GatewayError)) throw error;
    const received = typeof args === 'string' ? args : JSON.stringify(args) ?? '';
    let hash = 2166136261;
    for (let index = 0; index < received.length; index++) hash = Math.imul(hash ^ received.charCodeAt(index), 16777619);
    return { id, name, args: {}, inputError: error.message, inputErrorKey: received.length + ':' + (hash >>> 0).toString(16) };
  }
}

function joinThinking(parts: unknown[]): string | undefined {
  return parts.filter((part) => typeof part === 'string' && part.length > 0).join('\n\n') || undefined;
}

function thinkingEmitter(emit: (text: string) => void): (part: string | number, text: unknown) => void {
  let previous: string | number | undefined;
  return (part, text) => {
    if (typeof text !== 'string' || !text) return;
    if (previous !== undefined && previous !== part) emit('\n\n');
    emit(text);
    previous = part;
  };
}

function fromAnthropic(profile: ModelProfile, content: Wire[], usage: TokenUsage | undefined): Assistant {
  let text = '';
  const calls: ToolCall[] = [];
  const thoughts: string[] = [];
  for (const block of content) {
    if (block.type === 'text') text += block.text ?? '';
    if (block.type === 'tool_use') calls.push(toolCall(block.id, block.name, block.input));
    if (block.type === 'thinking' && typeof block.thinking === 'string') thoughts.push(block.thinking);
  }
  const thinking = joinThinking(thoughts);
  const parsed = new Map(calls.map(call => [call.id, call.args]));
  const native = content.map(block => block.type === 'tool_use' ? {...block, input: parsed.get(block.id)} : block);
  return {
    role: 'assistant', text, calls, native: nativeContinuation(profile, text, calls, native),
    ...(thinking ? { thinking } : {}), ...(usage ? { usage } : {}),
  };
}

function fromChat(profile: ModelProfile, message: Wire, usage: TokenUsage | undefined): Assistant {
  const text = typeof message.content === 'string' ? message.content : (message.refusal ?? '');
  const calls = (message.tool_calls ?? []).map((call: Wire) => toolCall(call.id, call.function?.name, call.function?.arguments));
  const thinking = typeof message.reasoning_content === 'string' ? message.reasoning_content : undefined;
  const reasoning: Wire = {};
  if (message.reasoning_content !== undefined) reasoning.reasoning_content = message.reasoning_content;
  if (message.reasoning_details !== undefined) reasoning.reasoning_details = message.reasoning_details;
  const native = Object.keys(reasoning).length ? nativeContinuation(profile, text, calls, reasoning) : undefined;
  return {
    role: 'assistant', text, calls,
    ...(native ? { native } : {}), ...(thinking ? { thinking } : {}), ...(usage ? { usage } : {}),
  };
}

function responseThinking(item: Wire | undefined, field: 'content' | 'summary'): string | undefined {
  if (item?.type !== 'reasoning' || !Array.isArray(item[field])) return undefined;
  const partType = field === 'content' ? 'reasoning_text' : 'summary_text';
  return joinThinking(item[field].filter((part: Wire) => part?.type === partType).map((part: Wire) => part.text));
}

function fromResponses(
  profile: ModelProfile,
  output: Wire[],
  usage: TokenUsage | undefined,
  thinking = joinThinking(output.map((item) => responseThinking(item, 'content') ?? responseThinking(item, 'summary'))),
): Assistant {
  let text = '';
  const calls: ToolCall[] = [];
  for (const item of output) {
    if (item.type === 'message') {
      for (const part of item.content ?? []) {
        if (part.type === 'output_text') text += part.text ?? '';
        if (part.type === 'refusal') text += part.refusal ?? '';
      }
    }
    if (item.type === 'function_call') calls.push(toolCall(item.call_id, item.name, item.arguments));
  }
  const invalid = new Set(calls.filter(call => call.inputError).map(call => call.id));
  const native = output.map(item => item.type === 'function_call' && (item.arguments == null ||
    (typeof item.arguments === 'string' && !item.arguments.trim()) || invalid.has(item.call_id))
    ? {...item, arguments: '{}'} : item);
  return {
    role: 'assistant', text, calls, native: nativeContinuation(profile, text, calls, native),
    ...(thinking ? { thinking } : {}), ...(usage ? { usage } : {}),
  };
}

function isIncomplete(reason: unknown): boolean {
  return reason === 'length' || reason === 'max_tokens' || reason === 'content_filter';
}

async function* sse(response: Response): AsyncGenerator<{ event: string; data: string }> {
  if (!response.body) throw new GatewayError('Streaming response has no body', true);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let tail = '', event = '', data: string[] = [], afterCR = false;
  try {
    for (;;) {
      const {done, value} = await reader.read().catch(error => {
        throw new GatewayError(`Model stream interrupted: ${String(error)}`, true);
      });
      let chunk = decoder.decode(value, {stream: !done});
      if (!done && !chunk) continue;
      if (afterCR && chunk.startsWith('\n')) chunk = chunk.slice(1);
      afterCR = chunk.endsWith('\r');
      const lines = (tail + chunk).split(/\r\n|\r|\n/);
      tail = lines.pop() ?? '';
      if (done) lines.push(tail, '');
      for (const line of lines) {
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        else if (line.startsWith('event:')) event = line.slice(6).replace(/^ /, '');
        else if (!line) {
          if (data.length) yield {event, data: data.join('\n')};
          event = '';
          data = [];
        }
      }
      if (done) return;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseEvent(data: string): Wire {
  try {
    const event = JSON.parse(data);
    if (!event || typeof event !== 'object') throw new Error();
    return event;
  } catch {
    throw new GatewayError('Model returned invalid stream event JSON');
  }
}

function checkStreamEvent(event: Wire, eventName: string, status: number): void {
  if (eventName === 'error' || event.type === 'error' || event.error) throw streamError(event, status);
  if (event.type === 'response.failed') throw streamError({ error: event.response?.error ?? event.error ?? event.response }, status);
}

async function streamAnthropic(
  profile: ModelProfile, response: Response, emit: (text: string) => void, emitThinking: (text: string) => void,
): Promise<Assistant> {
  const blocks = new Map<number, Wire>();
  const json = new Map<number, string>();
  const counts: Record<string, unknown> = {};
  const emitPart = thinkingEmitter(emitThinking);
  let complete = false;
  let incomplete = false;
  for await (const item of sse(response)) {
    if (item.data === '[DONE]') { complete = true; break; }
    const event = parseEvent(item.data);
    checkStreamEvent(event, item.event, response.status);
    if (event.type === 'message_start') {
      updateAnthropicUsage(counts, event.message?.usage);
    } else if (event.type === 'content_block_start') {
      const block = { ...event.content_block };
      blocks.set(event.index, block);
      if (block.type === 'text' && typeof block.text === 'string' && block.text) emit(block.text);
      if (block.type === 'thinking') emitPart(event.index, block.thinking);
    } else if (event.type === 'content_block_delta') {
      const block = blocks.get(event.index);
      if (!block) throw new GatewayError('Model stream referenced an unknown content block');
      const delta = event.delta ?? {};
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        block.text = (block.text ?? '') + delta.text;
        emit(delta.text);
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        json.set(event.index, (json.get(event.index) ?? '') + delta.partial_json);
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        block.thinking = (block.thinking ?? '') + delta.thinking;
        emitPart(event.index, delta.thinking);
      } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
        block.signature = (block.signature ?? '') + delta.signature;
      }
    } else if (event.type === 'content_block_stop') {
      const block = blocks.get(event.index);
      if (block?.type === 'tool_use') block.input = json.get(event.index) ?? block.input ?? {};
    } else if (event.type === 'message_delta') {
      incomplete ||= isIncomplete(event.delta?.stop_reason);
      updateAnthropicUsage(counts, event.usage);
    } else if (event.type === 'message_stop') {
      complete = true;
      break;
    }
  }
  if (!complete) throw new GatewayError('Model stream ended before message_stop', true);
  const content = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value);
  return {...fromAnthropic(profile, content, readUsage(profile.protocol, counts)), ...(incomplete ? {incomplete: true} : {})};
}

async function streamChat(
  profile: ModelProfile, response: Response, emit: (text: string) => void, emitThinking: (text: string) => void,
): Promise<Assistant> {
  let text = '';
  let reasoning = '';
  let details: unknown;
  let usage: TokenUsage | undefined;
  let complete = false;
  let incomplete = false;
  const calls = new Map<number, Wire>();
  for await (const item of sse(response)) {
    if (item.data === '[DONE]') {
      complete = true;
      break;
    }
    const event = parseEvent(item.data);
    checkStreamEvent(event, item.event, response.status);
    const chunkUsage = readUsage(profile.protocol, event.usage);
    if (chunkUsage) usage = { ...usage, ...chunkUsage };
    const choice = event.choices?.find((candidate: Wire) => candidate.index === 0) ?? event.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) {
      incomplete ||= isIncomplete(choice.finish_reason);
      complete = true;
    }
    const delta = choice.delta ?? {};
    if (typeof delta.content === 'string') {
      text += delta.content;
      emit(delta.content);
    }
    if (typeof delta.refusal === 'string') {
      text += delta.refusal;
      emit(delta.refusal);
    }
    if (typeof delta.reasoning_content === 'string') {
      reasoning += delta.reasoning_content;
      emitThinking(delta.reasoning_content);
    }
    if (delta.reasoning_details !== undefined) details = delta.reasoning_details;
    for (const part of delta.tool_calls ?? []) {
      const call = calls.get(part.index) ?? { id: '', function: { name: '', arguments: '' } };
      if (part.id) call.id += part.id;
      if (part.function?.name) call.function.name += part.function.name;
      if (part.function?.arguments) call.function.arguments += part.function.arguments;
      calls.set(part.index, call);
    }
  }
  if (!complete) throw new GatewayError('Model stream ended before completion', true);
  const assistant = fromChat(profile, {
    content: text,
    tool_calls: [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value),
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(details !== undefined ? { reasoning_details: details } : {}),
  }, usage);
  return {...assistant, ...(incomplete ? {incomplete: true} : {})};
}

type ResponseThinkingParts = Map<number, Map<number, string>>;

function recordThinking(parts: ResponseThinkingParts, outputIndex: unknown, partIndex: unknown, text: unknown, append: boolean): void {
  if (typeof outputIndex !== 'number' || typeof partIndex !== 'number' || typeof text !== 'string') return;
  const item = parts.get(outputIndex) ?? new Map<number, string>();
  item.set(partIndex, append ? (item.get(partIndex) ?? '') + text : text);
  parts.set(outputIndex, item);
}

function streamedThinking(parts: Map<number, string> | undefined): string | undefined {
  if (!parts) return undefined;
  return joinThinking([...parts.entries()].sort(([a], [b]) => a - b).map(([, text]) => text));
}

async function streamResponses(
  profile: ModelProfile, response: Response, emit: (text: string) => void, emitThinking: (text: string) => void,
): Promise<Assistant> {
  const items = new Map<number, Wire>();
  const reasoningText: ResponseThinkingParts = new Map();
  const reasoningSummary: ResponseThinkingParts = new Map();
  const emitted = new Map<string, string>();
  const formats = new Map<number, 'content' | 'summary'>();
  const emitPart = thinkingEmitter(emitThinking);
  const publishThinking = (field: 'content' | 'summary', index: unknown, part: unknown, text: unknown, append: boolean) => {
    if (typeof index !== 'number' || typeof part !== 'number' || typeof text !== 'string' || !text) return;
    if (formats.has(index) && formats.get(index) !== field) return;
    formats.set(index, field);
    const key = `${index}:${field}:${part}`;
    const previous = emitted.get(key) ?? '';
    const fragment = append ? text : text.startsWith(previous) ? text.slice(previous.length) : '';
    if (!fragment) return;
    emitted.set(key, previous + fragment);
    emitPart(key, fragment);
  };
  const publishItem = (index: number, item: Wire | undefined) => {
    if (item?.type !== 'reasoning') return;
    const field = formats.get(index) ?? (responseThinking(item, 'content') ? 'content' : 'summary');
    const type = field === 'content' ? 'reasoning_text' : 'summary_text';
    if (!Array.isArray(item[field])) return;
    item[field].forEach((part: Wire, partIndex: number) => {
      if (part?.type === type) publishThinking(field, index, partIndex, part.text, false);
    });
  };
  let completed: Wire | undefined;
  let incomplete = false;
  let streamedText = '';
  for await (const item of sse(response)) {
    if (item.data === '[DONE]') { completed ??= {}; break; }
    const event = parseEvent(item.data);
    checkStreamEvent(event, item.event, response.status);
    if ((event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') && typeof event.delta === 'string') {
      streamedText += event.delta;
      emit(event.delta);
    } else if (event.type === 'response.reasoning_text.delta' || event.type === 'response.reasoning_text.done') {
      const append = event.type === 'response.reasoning_text.delta';
      const text = append ? event.delta : event.text;
      recordThinking(reasoningText, event.output_index, event.content_index, text, append);
      publishThinking('content', event.output_index, event.content_index, text, append);
    } else if (event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_summary_text.done') {
      const append = event.type === 'response.reasoning_summary_text.delta';
      const text = append ? event.delta : event.text;
      recordThinking(reasoningSummary, event.output_index, event.summary_index, text, append);
      publishThinking('summary', event.output_index, event.summary_index, text, append);
    } else if (event.type === 'response.reasoning_summary_part.done') {
      recordThinking(reasoningSummary, event.output_index, event.summary_index, event.part?.text, false);
      publishThinking('summary', event.output_index, event.summary_index, event.part?.text, false);
    } else if (event.type === 'response.output_item.done') {
      items.set(event.output_index, event.item);
      publishItem(event.output_index, event.item);
    } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      completed = event.response ?? {};
      incomplete = event.type === 'response.incomplete' || event.response?.status === 'incomplete';
      if (Array.isArray(event.response?.output)) {
        event.response.output.forEach((output: Wire, index: number) => publishItem(index, output));
      }
      break;
    }
  }
  if (!completed) throw new GatewayError('Model stream ended before response.completed', true);
  const output: Wire[] = completed.output ?? [];
  const indexes = [...new Set([...output.keys(), ...items.keys(), ...reasoningText.keys(), ...reasoningSummary.keys()])].sort((a, b) => a - b);
  const native = indexes.map((index) => output[index] ?? items.get(index)).filter(Boolean);
  // Use event text for display without adding it to the provider's replay payload.
  const thinking = joinThinking(indexes.map((index) =>
    responseThinking(output[index], 'content') ?? responseThinking(items.get(index), 'content')
    ?? streamedThinking(reasoningText.get(index))
    ?? responseThinking(output[index], 'summary') ?? responseThinking(items.get(index), 'summary')
    ?? streamedThinking(reasoningSummary.get(index)),
  ));
  const assistant = fromResponses(profile, native, readUsage(profile.protocol, completed.usage), thinking);
  if (!streamedText && assistant.text) emit(assistant.text);
  if (!assistant.text) assistant.text = streamedText;
  return {...assistant, ...(incomplete ? {incomplete: true} : {})};
}

export const readers = {
  anthropic_messages: {
    stream: streamAnthropic,
    json(profile: ModelProfile, value: Wire) {
      if (!Array.isArray(value.content)) throw new GatewayError('Model response has no content array');
      const message = fromAnthropic(profile, value.content, readUsage(profile.protocol, value.usage));
      if (isIncomplete(value.stop_reason)) message.incomplete = true;
      return message;
    },
  },
  openai_chat_completions: {
    stream: streamChat,
    json(profile: ModelProfile, value: Wire) {
      const choice = value.choices?.[0];
      if (!choice?.message) throw new GatewayError('Model response has no choice message');
      const message = fromChat(profile, choice.message, readUsage(profile.protocol, value.usage));
      if (isIncomplete(choice.finish_reason)) message.incomplete = true;
      return message;
    },
  },
  openai_responses: {
    stream: streamResponses,
    json(profile: ModelProfile, value: Wire, status: number) {
      if (value.status === 'failed') throw streamError({error: value.error}, status);
      if (!Array.isArray(value.output)) throw new GatewayError('Model response has no output array');
      const message = fromResponses(profile, value.output, readUsage(profile.protocol, value.usage));
      if (value.status === 'incomplete') message.incomplete = true;
      return message;
    },
  },
} satisfies Record<BuiltinProtocol, unknown>;

export async function readGeneration(
  profile: ModelProfile, response: Response, emit: (text: string) => void, emitThinking: (text: string) => void,
): Promise<Assistant> {
  if (response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
    return readers[profile.protocol as BuiltinProtocol].stream(profile, response, emit, emitThinking);
  }
  let value: Wire;
  try {
    value = await response.json() as Wire;
  } catch (error) {
    throw new GatewayError(`Invalid model response JSON: ${String(error)}`, !(error instanceof SyntaxError));
  }
  checkStreamEvent(value, '', response.status);
  const message = readers[profile.protocol as BuiltinProtocol].json(profile, value, response.status);
  if (message.thinking) emitThinking(message.thinking);
  if (message.text) emit(message.text);
  return message;
}
