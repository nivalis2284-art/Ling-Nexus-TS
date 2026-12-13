import {buildRequest, checkInput, generationProtocols, validateProfile} from './requests.js';
import {readGeneration} from './stream.js';
import type {GenerateInput, Message, ModelProfile, Protocol, ToolCall, TokenUsage} from './types.js';

type Assistant = Extract<Message, {role: 'assistant'}>;
type Emit = (text: string) => void;
export type ProtocolHandler = (input: unknown, signal: AbortSignal) => Promise<unknown>;
type Custom = Extract<Protocol, `plugin:${string}`>;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function protocolResult(value: unknown, phase: 'encode' | 'decode') {
  if (!record(value)) throw new Error('协议输出须为对象');
  if (phase === 'encode') {
    if (!record(value.body) || Object.keys(value).some(key => key !== 'body')) throw new Error('协议只能返回 JSON 请求体 body');
    return {body: value.body};
  }
  const {text, thinking, calls = [], usage} = value;
  if (typeof text !== 'string' || (thinking !== undefined && typeof thinking !== 'string') ||
      !Array.isArray(calls) || (!text.trim() && !calls.length)) throw new Error('无效的模型回复');
  const ids = new Set<string>();
  const tools: ToolCall[] = calls.map(call => {
    if (!record(call) || typeof call.id !== 'string' || !call.id.trim() || ids.has(call.id)
        || typeof call.name !== 'string' || !call.name.trim() || !record(call.args)) throw new Error('无效的工具调用');
    ids.add(call.id);
    return {id: call.id, name: call.name, args: call.args};
  });
  const answer: Assistant = {role: 'assistant', text, calls: tools};
  if (thinking) answer.thinking = thinking;
  if (value.incomplete === true) answer.incomplete = true;
  if (usage !== undefined) {
    if (!record(usage)) throw new Error('无效的模型用量');
    const counts: TokenUsage = {};
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
      const count = usage[key];
      if (count === undefined) continue;
      if (!Number.isSafeInteger(count) || Number(count) < 0) throw new Error('无效的模型用量');
      counts[key] = Number(count);
    }
    answer.usage = counts;
  }
  return answer;
}

// All response paths (including fallback) cross the same boundary before reaching hooks or history.
export function credentialFilter(secrets: string[]) {
  const tokens = [...new Set(secrets.filter(Boolean).flatMap(secret => [secret, encodeURIComponent(secret)]))]
    .sort((a, b) => b.length - a.length);
  function clean(text: string) {
    for (const token of tokens) text = text.replaceAll(token, '[REDACTED]');
    return text;
  }
  function json(data: unknown) {
    return JSON.parse(JSON.stringify(data), (_key, value: unknown) => {
      if (typeof value === 'string') return clean(value);
      if (!record(value)) return value;
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [clean(name), item]));
    });
  }
  return {
    json,
    assistant(result: Assistant) {
      if (!tokens.length) return result;
      result.text = clean(result.text);
      if (result.thinking) result.thinking = clean(result.thinking);
      if (result.calls.length) result.calls = result.calls.map(call => {
        const id = clean(call.id), name = clean(call.name), args = json(call.args);
        if (id === call.id && name === call.name && JSON.stringify(args) === JSON.stringify(call.args)) return call;
        // Redaction must not turn a requested tool or target into a different executable operation.
        return {id, name, args, inputError: '工具请求包含模型凭据，已拒绝执行'};
      });
      if (result.native) {
        result.native.content = json(result.native.content);
        result.native.snapshot = JSON.stringify({text: result.text, calls: result.calls});
      }
      return result;
    },
    // Hold whole deltas until a possible credential prefix is resolved. Preserve clean chunk boundaries.
    stream(emit: (text: string) => void) {
      const pending: string[] = [];
      function drain(final: boolean) {
        const raw = pending.join('');
        const value = clean(raw);
        if (value !== raw) pending.splice(0, pending.length, value);
        let boundary = value.length;
        if (!final) for (const token of tokens) {
          for (let i = Math.max(0, value.length - token.length + 1); i < boundary; i++) {
            if (token.startsWith(value.slice(i))) { boundary = i; break; }
          }
        }
        while (pending.length && pending[0].length <= boundary) {
          const chunk = pending.shift()!;
          boundary -= chunk.length;
          emit(chunk);
        }
      }
      return {
        push(text: string) {
          if (!text) return;
          if (!tokens.length) return emit(text);
          pending.push(text);
          drain(false);
        },
        finish() { drain(true); },
      };
    },
  };
}

export class ModelProtocols {
  private readonly codecs = new Map<Custom, {handler: ProtocolHandler}>();
  constructor(private readonly lookup?: (name: Custom) => ProtocolHandler | undefined) {}

  register(name: Custom, handler: ProtocolHandler) {
    if (!/^plugin:[a-zA-Z][a-zA-Z0-9_.-]*$/.test(name) || this.codecs.has(name)) throw new Error('无效或重复的模型协议');
    const entry = {handler};
    this.codecs.set(name, entry);
    return () => { if (this.codecs.get(name) === entry) this.codecs.delete(name); };
  }

  names(): Protocol[] { return [...generationProtocols, ...this.codecs.keys()]; }

  async prepare(profile: ModelProfile, input: GenerateInput, filter: ReturnType<typeof credentialFilter>) {
    const builtin = (target: ModelProfile) => ({
      ...buildRequest(target, input),
      read: (response: Response, emit: Emit, think: Emit) => readGeneration(target, response, emit, think),
    });
    if (typeof profile.protocol !== 'string' || !profile.protocol.startsWith('plugin:')) return builtin(profile);
    validateProfile(profile);
    checkInput(profile, input);
    const name = profile.protocol as Custom;
    const registered = this.codecs.get(name);
    const codec = registered?.handler ?? this.lookup?.(name);
    const fallback = {...profile, protocol: 'openai_chat_completions' as const};
    const {model, maxOutputTokens, temperature, topP, effort} = profile;
    const {system, tools} = input;
    const messages = input.messages.map(message => {
      const {source, ...rest} = message;
      if (rest.role === 'assistant') delete rest.native;
      return rest;
    });
    const encoded = codec && await codec({phase: 'encode', model: filter.json(model), maxOutputTokens, temperature, topP,
      effort: effort && filter.json(effort), system: filter.json(system), messages: filter.json(messages),
      tools: filter.json(tools)}, input.signal ?? new AbortController().signal);
    // Keep the exact owner-selected URL even on fallback. Never replay an already sent request.
    if (!codec || encoded === null || (registered && this.codecs.get(name) !== registered)) return {...builtin(fallback), url: profile.baseUrl};
    const active = () => !registered || this.codecs.get(name) === registered;
    const {body} = protocolResult(encoded, 'encode') as {body: Record<string, unknown>};
    return {
      url: profile.baseUrl, headers: {'content-type': 'application/json'}, body,
      async read(response: Response, emit: Emit, think: Emit, signal: AbortSignal, readBody: () => Promise<string>) {
        if (response.headers.get('content-type')?.includes('text/event-stream')) return readGeneration(fallback, response, emit, think);
        const raw = await readBody();
        const data = JSON.parse(raw);
        signal.throwIfAborted();
        const decoded = active() ? await codec({phase: 'decode', model: filter.json(model), data: filter.json(data)}, signal) : null;
        signal.throwIfAborted();
        if (decoded === null || !active()) return readGeneration(fallback, new Response(raw), emit, think);
        const answer = protocolResult(decoded, 'decode') as Assistant;
        if (answer.thinking) think(answer.thinking);
        if (answer.text) emit(answer.text);
        return answer;
      },
    };
  }
}
