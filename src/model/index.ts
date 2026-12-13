import { basicToken, contextOverflow, GatewayError, redact, routeSecrets } from './errors.js';
import { endpoint, validateTimeout } from './requests.js';
import { credentialFilter, ModelProtocols } from './protocols.js';
export { ModelProtocols };
import type { EmbeddingProfile, GenerateInput, Message, ModelProfile, Protocol } from './types.js';

export type { EmbeddingProfile, GenerateInput, Message, ModelProfile, NativeContinuation, Protocol, TokenUsage, ToolCall, ToolDefinition } from './types.js';
export { GatewayError, redact } from './errors.js';
export { validateProfile } from './requests.js';

const timerLimit = 2_147_483_647;
const abortError = () => new DOMException('Model request aborted', 'AbortError');

function aborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

async function waitForRetry(milliseconds: number, signal?: AbortSignal): Promise<void> {
  for (let left = milliseconds; ; left -= timerLimit) {
    aborted(signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await abortable(new Promise(resolve => { timer = setTimeout(resolve, Math.min(left, timerLimit)); }), signal);
    } finally { clearTimeout(timer); }
    if (left <= timerLimit) return;
  }
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

async function checkedResponse(fetcher: typeof fetch, url: string, init: RequestInit, signal?: AbortSignal, activity?: () => void): Promise<Response> {
  let response = await modelResponse(fetcher, url, init, signal);
  if (activity) {
    activity();
    if (response.body) {
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, stream) {
          activity();
          stream.enqueue(chunk);
        },
      }), {signal});
      response = new Response(body, response);
    }
  }
  if (!response.ok) {
    let reason: string;
    try {
      reason = await abortable(response.text(), signal);
    } catch (error) {
      aborted(signal);
      reason = `Unable to read response body: ${String(error)}`;
    }
    const retryAfter = response.headers.get('retry-after');
    const retryAfterMs = retryAfter === null ? undefined : /^\d+(?:\.\d+)?$/.test(retryAfter.trim())
      ? Number(retryAfter) * 1_000 : Math.max(0, Date.parse(retryAfter) - Date.now());
    throw new GatewayError(`HTTP ${response.status} ${response.statusText}: ${reason}`,
      retryableStatus(response.status), retryAfterMs, contextOverflow(reason));
  }
  return response;
}

function authorization(protocol: Protocol, apiKey: string): Record<string, string> {
  if (!apiKey) return {};
  return protocol === 'anthropic_messages' ? {'x-api-key': apiKey} : {authorization: `Bearer ${apiKey}`};
}

const modelListTimeoutMs = 20_000;
const modelListBodyLimit = 4 * 1024 * 1024;
const modelRedirectLimit = 10;

async function abortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  let cancel!: () => void;
  const interruption = new Promise<never>((_, reject) => { cancel = () => reject(abortError()); });
  signal.addEventListener('abort', cancel, {once: true});
  if (signal.aborted) cancel();
  try { return await Promise.race([operation, interruption]); }
  finally { signal.removeEventListener('abort', cancel); }
}

async function modelListBody(response: Response, signal: AbortSignal): Promise<string> {
  if (Number(response.headers.get('content-length')) > modelListBodyLimit) {
    void response.body?.cancel().catch(() => {});
    throw new GatewayError('Model response exceeds 4 MiB');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = '';
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await abortable(reader.read(), signal);
      if (done) return body + decoder.decode();
      size += value.byteLength;
      if (size > modelListBodyLimit) throw new GatewayError('Model response exceeds 4 MiB');
      body += decoder.decode(value, {stream: true});
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function modelResponse(fetcher: typeof fetch, initialUrl: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  let url = new URL(initialUrl);
  const headers = new Headers(init.headers);
  if (url.username || url.password) {
    if (!headers.has('authorization')) {
      headers.set('authorization', 'Basic ' + basicToken(url));
    }
    url.username = '';
    url.password = '';
  }
  let {method = 'GET', body} = init;
  for (let redirects = 0; ; redirects++) {
    aborted(signal);
    let response: Response;
    try {
      const request = fetcher(url.toString(), {method, body, headers: new Headers(headers), redirect: 'manual', signal});
      response = await abortable(request, signal);
    } catch (error) {
      aborted(signal);
      if (error instanceof Error && error.name === 'AbortError') throw error;
      throw new GatewayError(`Model request failed: ${String(error)}`, true);
    }
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response;
    void response.body?.cancel().catch(() => {});
    if (redirects >= modelRedirectLimit) throw new GatewayError('Too many model redirects');
    let next: URL;
    try { next = new URL(location, url); } catch { throw new GatewayError('Invalid model redirect URL'); }
    if (!['http:', 'https:'].includes(next.protocol) || next.username || next.password) throw new GatewayError('Invalid model redirect URL');
    if (next.origin !== url.origin) {
      if (method === 'POST' && body !== undefined) throw new GatewayError('模型地址跳转到了其他站点，请直接配置目标地址');
      headers.delete('authorization');
      headers.delete('x-api-key');
    }
    if (method === 'POST' && [301, 302, 303].includes(response.status)) {
      method = 'GET';
      body = undefined;
      for (const name of ['content-encoding', 'content-language', 'content-location', 'content-type', 'content-length']) headers.delete(name);
    }
    url = next;
  }
}

function modelAttempt(timeoutMs = 0, signal?: AbortSignal) {
  const controller = new AbortController();
  const attemptSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (remaining: number) => {
    const interval = Math.min(remaining, timerLimit);
    timer = setTimeout(() => remaining > interval ? arm(remaining - interval) : controller.abort(), interval);
  };
  const activity = () => {
    aborted(attemptSignal);
    clearTimeout(timer);
    if (timeoutMs) arm(timeoutMs);
  };
  activity();
  return {
    signal: attemptSignal,
    activity,
    timedOut: () => controller.signal.aborted,
    close: () => clearTimeout(timer),
  };
}

function retryDelay(failure: GatewayError, attempt: number): number {
  const provider = failure.retryAfterMs;
  return Math.max(1_000 * 2 ** attempt, provider !== undefined && Number.isFinite(provider) ? provider : 0);
}

export class ModelGateway {
  private readonly fetcher: typeof fetch;

  constructor(fetcher?: typeof fetch, readonly protocols = new ModelProtocols()) {
    this.fetcher = fetcher ?? globalThis.fetch.bind(globalThis);
  }

  async generate(
    profile: ModelProfile,
    apiKey: string,
    input: GenerateInput,
  ): Promise<Extract<Message, { role: 'assistant' }>> {
    aborted(input.signal);
    const secrets = routeSecrets(profile.baseUrl, apiKey);
    const filter = credentialFilter(secrets);
    let request;
    try { request = await abortable(this.protocols.prepare(profile, input, filter), input.signal); }
    catch (error) {
      aborted(input.signal);
      if (typeof profile.protocol !== 'string' || !profile.protocol.startsWith('plugin:')) throw error;
      throw new GatewayError(redact(String(error), secrets));
    }
    const headers: Record<string, string> = {...request.headers as Record<string, string>, ...authorization(profile.protocol, apiKey)};
    const init: RequestInit = { method: 'POST', headers, body: JSON.stringify(request.body) };
    for (let attempt = 0; ; attempt++) {
      aborted(input.signal);
      if (attempt > 0) await input.beforeRetry?.();
      const diagnosticUrl = new URL(request.url);
      diagnosticUrl.username = diagnosticUrl.password = diagnosticUrl.search = '';
      const finish = Promise.resolve().then(() => input.onAttempt?.({
        url: diagnosticUrl.toString(), body: request.body, attempt: attempt + 1,
      })).catch(() => undefined);
      const settle = (status: 'completed' | 'failed' | 'cancelled', error?: string) => {
        void finish.then(callback => callback?.(status, error)).catch(() => {});
      };
      const deadline = modelAttempt(profile.timeoutMs, input.signal);
      let answer = '';
      let thinking = '';
      const emit = filter.stream(text => {
        aborted(deadline.signal);
        answer += text;
        input.onDelta?.(text);
      });
      const emitThinking = filter.stream(text => {
        aborted(deadline.signal);
        thinking += text;
        input.onThinkingDelta?.(text);
      });
      try {
        const response = await checkedResponse(this.fetcher, request.url, init, deadline.signal, deadline.activity);
        const result = await abortable(request.read(response, emit.push, emitThinking.push, deadline.signal, () => modelListBody(response, deadline.signal)), deadline.signal);
        aborted(deadline.signal);
        emit.finish();
        emitThinking.finish();
        aborted(deadline.signal);
        // Cover non-streaming replies, aggregated tool arguments, native replay and plugin hooks too.
        const safe = filter.assistant(result);
        settle('completed');
        return safe;
      } catch (error) {
        if (input.signal?.aborted || (!deadline.timedOut() && error instanceof Error && error.name === 'AbortError')) {
          settle('cancelled');
          aborted(input.signal);
          throw error;
        }
        const failure = deadline.timedOut() ? new GatewayError('模型请求超时', true)
          : error instanceof GatewayError ? error : new GatewayError(String(error));
        const message = redact(failure.message, secrets);
        settle('failed', message);
        const delay = retryDelay(failure, attempt);
        const retry = failure.retryable && !failure.contextOverflow && attempt < 3 && !answer &&
          (!thinking || !input.onThinkingDelta || !!input.onReset);
        if (!retry && (answer || thinking)) return {role: 'assistant', text: answer, calls: [],
          ...(thinking ? {thinking} : {}), incomplete: true};
        if (!retry) {
          throw new GatewayError(message, failure.retryable, failure.retryAfterMs, failure.contextOverflow);
        }
        deadline.close();
        if (thinking && input.onThinkingDelta) input.onReset?.();
        input.onRetry?.(Date.now() + delay);
        try { await waitForRetry(delay, input.signal); } finally { input.onRetry?.(undefined); }
      } finally { deadline.close(); }
    }
  }

  async fetchModels(
    connection: Pick<ModelProfile, 'protocol' | 'baseUrl'>,
    apiKey: string,
    signal?: AbortSignal,
    options: {firstPageOnly?: boolean; timeoutMs?: number} = {},
  ): Promise<string[]> {
    const url = new URL(endpoint(connection.baseUrl, connection.protocol === 'anthropic_messages' ? 'messages' : 'models'));
    if (connection.protocol === 'anthropic_messages') url.pathname = url.pathname.replace(/messages$/, 'models');
    const headers = {...authorization(connection.protocol, apiKey),
      ...(connection.protocol === 'anthropic_messages' ? {'anthropic-version': '2023-06-01'} : {})};
    const secrets = routeSecrets(connection.baseUrl, apiKey);
    const models = new Set<string>();
    const cursors = new Set<string>();
    const deadline = modelAttempt(options.timeoutMs ?? modelListTimeoutMs, signal);
    try {
      for (let page = 0; ; page++) {
        let value: {data?: unknown; has_more?: unknown; last_id?: unknown} | undefined;
        for (let attempt = 0; ; attempt++) {
          try {
            const response = await modelResponse(this.fetcher, url.toString(), {headers}, deadline.signal);
            const body = await modelListBody(response, deadline.signal);
            if (!response.ok) throw new GatewayError(`HTTP ${response.status} ${response.statusText}: ${body}`, retryableStatus(response.status));
            value = JSON.parse(body) as typeof value;
            if (!value || !Array.isArray(value.data) || !value.data.every(item =>
              item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim())) {
              throw new GatewayError('Model list response does not contain model IDs');
            }
            break;
          } catch (error) {
            aborted(deadline.signal);
            if (error instanceof Error && error.name === 'AbortError') throw error;
            const failure = error instanceof GatewayError ? error : new GatewayError(String(error));
            if (!failure.retryable || attempt >= 2) throw new GatewayError(redact(failure.message, secrets), failure.retryable);
            await waitForRetry(150 * 2 ** attempt, deadline.signal);
          }
        }
        for (const item of value.data as {id: string}[]) models.add(item.id);
        if (options.firstPageOnly || connection.protocol !== 'anthropic_messages' || value.has_more !== true) break;
        if (typeof value.last_id !== 'string' || !value.last_id || cursors.has(value.last_id)) break;
        cursors.add(value.last_id);
        url.searchParams.set('after_id', value.last_id);
        if ((page + 1) % 100 === 0) await waitForRetry(0, deadline.signal);
      }
      return [...models];
    } catch (error) {
      aborted(signal);
      if (deadline.timedOut() && !signal?.aborted) {
        if (models.size) return [...models];
        throw new GatewayError(`Model list request timed out after ${(options.timeoutMs ?? modelListTimeoutMs) / 1000} seconds`);
      }
      throw error;
    } finally { deadline.close(); }
  }

  async embed(profile: EmbeddingProfile, apiKey: string, text: string, signal?: AbortSignal): Promise<number[]> {
    if (!profile.id?.trim() || !profile.model?.trim()) throw new Error('Embedding profile requires an id and model');
    validateTimeout(profile.timeoutMs);
    let url: string;
    try { url = endpoint(profile.baseUrl, 'embeddings'); }
    catch { throw new Error('Embedding baseUrl must be an HTTP or HTTPS URL'); }
    const secrets = routeSecrets(profile.baseUrl, apiKey);
    const init: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model: profile.model, input: text }),
    };
    for (let attempt = 0; ; attempt++) {
      const deadline = modelAttempt(profile.timeoutMs, signal);
      try {
        const response = await checkedResponse(this.fetcher, url, init, deadline.signal, deadline.activity);
        let value: { data?: { embedding?: unknown }[] };
        try { value = await abortable(response.json(), deadline.signal) as typeof value; }
        catch (error) { throw new GatewayError(`Invalid embedding response JSON: ${String(error)}`, !(error instanceof SyntaxError)); }
        const vector = value.data?.[0]?.embedding;
        if (!Array.isArray(vector) || !vector.length || !vector.every((item) => typeof item === 'number' && Number.isFinite(item))) {
          throw new GatewayError('Embedding response does not contain a numeric vector');
        }
        return vector as number[];
      } catch (error) {
        aborted(signal);
        if (!deadline.timedOut() && error instanceof Error && error.name === 'AbortError') throw error;
        const failure = deadline.timedOut() ? new GatewayError('向量模型请求超时', true)
          : error instanceof GatewayError ? error : new GatewayError(String(error));
        const delay = retryDelay(failure, attempt);
        if (!failure.retryable || attempt >= 3) throw new GatewayError(redact(failure.message, secrets), failure.retryable);
        deadline.close();
        await waitForRetry(delay, signal);
      } finally {
        deadline.close();
      }
    }
  }
}
