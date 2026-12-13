import { abortError, callNative, startNative } from './bridge.js';

type ResponseHead = {
  status: number;
  statusText: string;
  url: string;
  headers: [string, string][];
};

function encode(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function decode(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Model requests use the native network stack and deliver response bytes as they arrive. */
export const androidFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  if (request.signal.aborted) throw abortError();
  const body = request.body === null ? null : encode(new Uint8Array(await request.arrayBuffer()));
  if (request.signal.aborted) throw abortError();

  return new Promise<Response>((resolve, reject) => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let headersReceived = false;
    let settled = false;
    const cleanup = () => {
      operation.dispose();
      request.signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      if (settled) return;
      settled = true;
      operation.cancel();
      request.signal.removeEventListener('abort', abort);
      if (headersReceived) controller?.error(abortError());
      else reject(abortError());
    };
    const stream = new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
      cancel() {
        if (settled) return;
        settled = true;
        operation.cancel();
        request.signal.removeEventListener('abort', abort);
      },
    });
    const operation = startNative('network.fetch', {
      url: request.url,
      method: request.method,
      redirect: request.redirect,
      headers: Array.from(request.headers.entries()),
      body,
    }, message => {
      if (settled) return;
      if (message.type === 'headers') {
        const head = message.value as ResponseHead;
        try {
          const noBody = head.status === 204 || head.status === 205 || head.status === 304;
          const response = new Response(noBody ? null : stream, {
            status: head.status,
            statusText: head.statusText,
            headers: head.headers,
          });
          Object.defineProperty(response, 'url', { value: head.url });
          headersReceived = true;
          resolve(response);
        } catch (error) {
          settled = true;
          operation.cancel();
          request.signal.removeEventListener('abort', abort);
          reject(error);
        }
      } else if (message.type === 'chunk') {
        controller?.enqueue(decode(message.value as string));
      } else if (message.type === 'end') {
        settled = true;
        cleanup();
        controller?.close();
      } else if (message.type === 'error') {
        settled = true;
        cleanup();
        const error = new TypeError(message.message ?? 'Android network error');
        if (headersReceived) controller?.error(error);
        else reject(error);
      }
    });
    request.signal.addEventListener('abort', abort, { once: true });
    if (request.signal.aborted) abort();
  });
};

/** Web reads use the native network stack and the device proxy. */
export function androidReadWeb(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
  post?: {json: string},
  options?: import('../core/plugin-network.js').WebOptions,
): Promise<{ url: string; status: number; contentType: string; body: string }> {
  return callNative('network.readWeb', {url, headers, ...(post ? {json: post.json} : {}), ...options}, signal);
}
