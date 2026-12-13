import {credentialParameter} from './errors.js';
import type { BuiltinProtocol, GenerateInput, Message, ModelProfile, NativeContinuation, ToolCall } from './types.js';

export const builtinProtocols = {
  openai_chat_completions: {title: 'OpenAI Chat Completions', suffix: 'chat/completions', build: chatRequest},
  openai_responses: {title: 'OpenAI Responses', suffix: 'responses', build: responsesRequest},
  anthropic_messages: {title: 'Anthropic Messages', suffix: 'messages', build: anthropicRequest},
};
export const generationProtocols = Object.keys(builtinProtocols) as BuiltinProtocol[];

export function validateTimeout(timeoutMs: number | undefined): void {
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)) {
    throw new Error('timeoutMs must be a non-negative integer');
  }
}

export function validateProfile(profile: ModelProfile): void {
  if (typeof profile.id !== 'string' || !profile.id.trim() || typeof profile.model !== 'string' || !profile.model.trim()) {
    throw new Error('Model profile requires an id and model');
  }
  if (typeof profile.protocol !== 'string' || (!Object.hasOwn(builtinProtocols, profile.protocol)
      && !/^plugin:[a-zA-Z][a-zA-Z0-9_.-]*$/.test(profile.protocol))) throw new Error('Unsupported model protocol');
  validateTimeout(profile.timeoutMs);
  try {
    const url = new URL(profile.baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
  } catch {
    throw new Error('Model baseUrl must be an HTTP or HTTPS URL');
  }
  if (!Number.isSafeInteger(profile.contextWindow) || profile.contextWindow <= 0 ||
      !Number.isSafeInteger(profile.maxOutputTokens) || profile.maxOutputTokens <= 0 ||
      profile.maxOutputTokens >= profile.contextWindow) {
    throw new Error('Model token limits must be positive integers, and output must fit the context window');
  }
  const capabilities = profile.capabilities;
  if (capabilities !== undefined && (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities))) {
    throw new Error('Model capabilities must be an object');
  }
  for (const name of ['tools', 'images', 'promptCache', 'temperature', 'topP'] as const) {
    if (capabilities?.[name] !== undefined && typeof capabilities[name] !== 'boolean') throw new Error(`Model capability ${name} must be boolean`);
  }
  if (capabilities?.effort !== undefined && (!Array.isArray(capabilities.effort)
      || !capabilities.effort.every(value => typeof value === 'string' && value.trim()))) {
    throw new Error('Model effort capability must be a list of strings');
  }
  if (profile.promptCache !== undefined && typeof profile.promptCache !== 'boolean') throw new Error('promptCache must be boolean');
  const maxTemperature = profile.protocol === 'anthropic_messages' ? 1 : 2;
  if (profile.temperature !== undefined &&
      (!Number.isFinite(profile.temperature) || profile.temperature < 0 || profile.temperature > maxTemperature)) {
    throw new Error(`temperature must be between 0 and ${maxTemperature}`);
  }
  if (profile.topP !== undefined && (!Number.isFinite(profile.topP) || profile.topP < 0 || profile.topP > 1)) {
    throw new Error('topP must be between 0 and 1');
  }
  if (profile.temperature !== undefined && profile.capabilities?.temperature === false) {
    throw new Error('Model does not support temperature');
  }
  if (profile.topP !== undefined && profile.capabilities?.topP === false) {
    throw new Error('Model does not support topP');
  }
  if (profile.promptCache && profile.capabilities?.promptCache === false) {
    throw new Error('Model does not support prompt caching');
  }
  if (profile.promptCacheTtl !== undefined) {
    const lifetimes = profile.protocol === 'anthropic_messages' ? ['5m', '1h'] : ['in_memory', '24h'];
    if (!profile.promptCache || !lifetimes.includes(profile.promptCacheTtl)) {
      throw new Error('Prompt cache lifetime does not match the selected protocol or caching is disabled');
    }
  }
  if (profile.promptCacheKey !== undefined && (!profile.promptCache || profile.protocol === 'anthropic_messages'
      || typeof profile.promptCacheKey !== 'string' || !profile.promptCacheKey.trim() || profile.promptCacheKey.length > 128)) {
    throw new Error('The cache key requires OpenAI prompt caching and must fit in 128 characters');
  }
  if (profile.anthropicThinking !== undefined && (profile.protocol !== 'anthropic_messages'
      || !['adaptive', 'disabled'].includes(profile.anthropicThinking))) {
    throw new Error('Invalid Anthropic thinking mode');
  }
  if (profile.effort !== undefined && (typeof profile.effort !== 'string' || !profile.effort.trim() ||
      (profile.capabilities?.effort && !profile.capabilities.effort.includes(profile.effort)))) {
    throw new Error('Model does not support the requested effort');
  }
}

export function route(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.username = '';
  url.password = '';
  url.hash = '';
  for (const key of new Set(url.searchParams.keys())) {
    if (credentialParameter.test(key)) url.searchParams.delete(key);
  }
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.toString();
}

export function endpoint(baseUrl: string, suffix: string): string {
  const url = new URL(baseUrl);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Model URL must be HTTP or HTTPS');
  let path = url.pathname.replace(/\/+$/, '') || '/v1';
  const existing = path.match(/\/(?:chat\/completions|responses|messages|embeddings|models)$/);
  if (existing) path = path.slice(0, -existing[0].length);
  else if (suffix === 'messages' && !/\/v\d+$/.test(path)) path += '/v1';
  path += `/${suffix}`;
  url.pathname = path;
  url.hash = '';
  return url.toString();
}

function snapshot(text: string, calls: ToolCall[]): string {
  return JSON.stringify({ text, calls });
}

export function nativeContinuation(profile: ModelProfile, text: string, calls: ToolCall[], content: unknown): NativeContinuation {
  return { protocol: profile.protocol, model: profile.model, route: route(profile.baseUrl), snapshot: snapshot(text, calls), content };
}

function nativeFor(profile: ModelProfile, message: Extract<Message, { role: 'assistant' }>): unknown {
  const native = message.native;
  if (native?.protocol !== profile.protocol || native.model !== profile.model ||
      native.route !== route(profile.baseUrl) || native.snapshot !== snapshot(message.text, message.calls)) return undefined;
  return native.content;
}

export function checkInput(profile: ModelProfile, input: GenerateInput): void {
  if (input.tools.length && profile.capabilities?.tools === false) throw new Error('Model does not support tools');
  for (const message of input.messages) {
    if (message.role !== 'user') continue;
    for (const attachment of message.attachments ?? []) {
      if (!attachment.mediaType.startsWith('image/')) throw new Error(`Unsupported model attachment type: ${attachment.mediaType}`);
      if (profile.capabilities?.images === false) throw new Error('Model does not support images');
    }
  }
}

function dataUrl(attachment: { mediaType: string; data: string }): string {
  return `data:${attachment.mediaType};base64,${attachment.data}`;
}

type WireObject = Record<string, unknown>;

function anthropicMessages(profile: ModelProfile, messages: Message[]): WireObject[] {
  const result: { role: 'user' | 'assistant'; content: WireObject[] }[] = [];
  for (const message of messages) {
    let role: 'user' | 'assistant';
    let content: WireObject[];
    if (message.role === 'user') {
      role = 'user';
      content = [];
      if (message.text) content.push({ type: 'text', text: message.text });
      for (const attachment of message.attachments ?? []) {
        content.push({ type: 'image', source: { type: 'base64', media_type: attachment.mediaType, data: attachment.data } });
      }
    } else if (message.role === 'tool') {
      role = 'user';
      content = message.results.map((item) => ({
        type: 'tool_result', tool_use_id: item.id, content: item.content, ...(item.error ? { is_error: true } : {}),
      }));
    } else {
      role = 'assistant';
      const native = nativeFor(profile, message);
      content = Array.isArray(native) && native.length ? native as WireObject[] : [
        ...(message.text ? [{ type: 'text', text: message.text }] : []),
        ...message.calls.map((call) => ({ type: 'tool_use', id: call.id, name: call.name, input: call.args })),
      ];
      if (!content.length) continue;
    }
    if (!content.length) throw new Error(`Empty ${message.role} message cannot be sent to Anthropic`);
    const previous = result.at(-1);
    if (previous?.role === role) {
      if (message.role === 'tool') {
        const firstNonResult = previous.content.findIndex((block) => block.type !== 'tool_result');
        previous.content.splice(firstNonResult < 0 ? previous.content.length : firstNonResult, 0, ...content);
      } else {
        previous.content.push(...content);
      }
    } else result.push({ role, content: [...content] });
  }
  return result;
}

function chatMessages(profile: ModelProfile, input: GenerateInput): WireObject[] {
  const result: WireObject[] = [...input.system.static, ...input.system.dynamic].map((text) => ({ role: 'system', content: text }));
  for (const message of input.messages) {
    if (message.role === 'user') {
      const content = message.attachments?.length
        ? [{ type: 'text', text: message.text }, ...message.attachments.map((item) => ({ type: 'image_url', image_url: { url: dataUrl(item) } }))]
        : message.text;
      result.push({ role: 'user', content });
    } else if (message.role === 'tool') {
      for (const item of message.results) result.push({
        role: 'tool', tool_call_id: item.id, content: toolResultText(item),
      });
    } else {
      const wire: WireObject = { role: 'assistant', content: message.text || null };
      if (message.calls.length) wire.tool_calls = message.calls.map((call) => ({
        id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) },
      }));
      const native = nativeFor(profile, message);
      if (native && typeof native === 'object' && !Array.isArray(native)) Object.assign(wire, native);
      result.push(wire);
    }
  }
  return result;
}

function toolResultText(item: Extract<Message, {role: 'tool'}>['results'][number]): string {
  if (item.outcome === 'unknown') return `[Tool outcome unknown]\n${item.content}`;
  return item.error ? `[Tool error]\n${item.content}` : item.content;
}

function responsesMessages(profile: ModelProfile, input: GenerateInput): WireObject[] {
  const result: WireObject[] = [...input.system.static, ...input.system.dynamic].map((text) => ({ role: 'system', content: text }));
  for (const message of input.messages) {
    if (message.role === 'user') {
      const content = message.attachments?.length
        ? [{ type: 'input_text', text: message.text }, ...message.attachments.map((item) => ({ type: 'input_image', image_url: dataUrl(item) }))]
        : message.text;
      result.push({ role: 'user', content });
    } else if (message.role === 'tool') {
      for (const item of message.results) result.push({
        type: 'function_call_output', call_id: item.id, output: toolResultText(item),
      });
    } else {
      const native = nativeFor(profile, message);
      if (Array.isArray(native)) {
        result.push(...native as WireObject[]);
      } else {
        if (message.text) result.push({ role: 'assistant', content: [{ type: 'output_text', text: message.text }] });
        result.push(...message.calls.map((call) => ({
          type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.args),
        })));
      }
    }
  }
  return result;
}

export function buildRequest(profile: ModelProfile, input: GenerateInput): { url: string; body: WireObject; headers: WireObject } {
  validateProfile(profile);
  checkInput(profile, input);
  if (!Object.hasOwn(builtinProtocols, profile.protocol)) throw new Error('Custom protocol requires ModelGateway');
  const codec = builtinProtocols[profile.protocol as BuiltinProtocol];
  return {url: endpoint(profile.baseUrl, codec.suffix), ...codec.build(profile, input)};
}

function common(profile: ModelProfile) {
  const body: WireObject = { model: profile.model, stream: true };
  const headers: WireObject = { 'content-type': 'application/json' };
  if (profile.temperature !== undefined) body.temperature = profile.temperature;
  if (profile.topP !== undefined) body.top_p = profile.topP;

  return {body, headers};
}

function anthropicRequest(profile: ModelProfile, input: GenerateInput) {
  const {body, headers} = common(profile);
  body.max_tokens = profile.maxOutputTokens;
  if (profile.effort !== undefined) body.output_config = { effort: profile.effort };
  if (profile.anthropicThinking !== undefined) body.thinking = { type: profile.anthropicThinking };
  const system = [...input.system.static, ...input.system.dynamic].map((text) => ({ type: 'text', text } as WireObject));
  const tools = input.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema } as WireObject));
  if (profile.promptCache) {
    const lastStatic = input.system.static.length - 1;
    const cache = {type: 'ephemeral', ...(profile.promptCacheTtl ? {ttl: profile.promptCacheTtl} : {})};
    if (lastStatic >= 0) system[lastStatic].cache_control = cache;
    else if (tools.length) tools[tools.length - 1].cache_control = cache;
  }
  if (system.length) body.system = system;
  if (tools.length) body.tools = tools;
  body.messages = anthropicMessages(profile, input.messages);
  headers['anthropic-version'] = '2023-06-01';
  return {body, headers};
}

function openAI(profile: ModelProfile) {
  const {body, headers} = common(profile);
  if (profile.promptCache) {
    body.prompt_cache_key = profile.promptCacheKey ?? `nexus:${profile.id}`.slice(0, 128);
    if (profile.promptCacheTtl) body.prompt_cache_retention = profile.promptCacheTtl;
  }
  return {body, headers};
}

function chatRequest(profile: ModelProfile, input: GenerateInput) {
  const {body, headers} = openAI(profile);
  body.max_completion_tokens = profile.maxOutputTokens;
  body.stream_options = { include_usage: true };
  if (profile.effort !== undefined) body.reasoning_effort = profile.effort;
  body.messages = chatMessages(profile, input);
  if (input.tools.length) body.tools = input.tools.map((tool) => ({
    type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }));
  return {body, headers};
}

function responsesRequest(profile: ModelProfile, input: GenerateInput) {
  const {body, headers} = openAI(profile);
  body.max_output_tokens = profile.maxOutputTokens;
  body.store = false;
  if (profile.effort !== undefined) {
    body.reasoning = { effort: profile.effort };
    body.include = ['reasoning.encrypted_content'];
  }
  body.input = responsesMessages(profile, input);
  if (input.tools.length) body.tools = input.tools.map((tool) => ({
    type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema,
  }));
  return {body, headers};
}
