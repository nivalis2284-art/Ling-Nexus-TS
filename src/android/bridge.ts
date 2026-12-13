type NativeMessage = {
  id: string;
  type: 'result' | 'error' | 'headers' | 'chunk' | 'end';
  value?: unknown;
  message?: string;
};

type NativePort = {
  postMessage(message: string): void;
  onmessage: ((event: {readonly data: string}) => void) | null;
};

declare global {
  interface Window {
    NexusBridge?: NativePort;
  }
}

type Pending = (message: NativeMessage) => void;
const pending = new Map<string, Pending>();
const getPending = pending.get.bind(pending);
const setPending = pending.set.bind(pending);
const hasPending = pending.has.bind(pending);
const deletePending = pending.delete.bind(pending);
const sessionId = crypto.randomUUID();
let nextId = 0;

function connect() {
  const port = window.NexusBridge;
  if (!port) throw new Error('Android host bridge is unavailable');
  if (!Reflect.deleteProperty(window, 'NexusBridge')) throw new Error('Android host bridge cannot be made private');
  const post = port.postMessage.bind(port);
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const describe = Object.getOwnPropertyDescriptor;
  const dataGetter = describe(MessageEvent.prototype, 'data')?.get;
  port.onmessage = event => {
    const property = describe(event, 'data');
    if (property && !Object.hasOwn(property, 'value')) return;
    const data: unknown = property ? property.value : dataGetter?.call(event);
    if (typeof data !== 'string') return;
    const message = parse(data) as NativeMessage;
    getPending(message.id)?.(message);
  };
  return (id: string, action: string, value?: unknown) => post(stringify({id, action, value}));
}

// The bundled host captures the port before loading any frontend pack.
const send = typeof window === 'undefined' ? undefined : connect();

export function abortError(): DOMException {
  return new DOMException('The operation was aborted', 'AbortError');
}

/** Start one host operation. The handler must dispose it after its final event. */
export function startNative(
  action: string,
  value: unknown,
  handler: Pending,
): { cancel(): void; dispose(): void } {
  if (!send) throw new Error('Android host bridge is unavailable');
  const id = `${sessionId}:${++nextId}`;
  setPending(id, handler);
  try { send(id, action, value); }
  catch (error) { deletePending(id); throw error; }
  return {
    cancel() {
      if (!hasPending(id)) return;
      deletePending(id);
      send(id, 'cancel');
    },
    dispose() { deletePending(id); },
  };
}

export function callNative<T>(action: string, value: unknown, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const operation = startNative(action, value, message => {
      if (message.type !== 'result' && message.type !== 'error') return;
      operation.dispose();
      signal?.removeEventListener('abort', abort);
      if (message.type === 'error') reject(new Error(message.message ?? 'Android host error'));
      else resolve(message.value as T);
    });
    const abort = () => {
      operation.cancel();
      reject(abortError());
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
