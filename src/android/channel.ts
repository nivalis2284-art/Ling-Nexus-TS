import type { Channel, ChannelEvent } from '../core/types.js';
import { callNative, startNative } from './bridge.js';

interface RestoreResult {
  cancelled: boolean;
  restored?: number;
}

export function serviceChannel(): Channel {
  return {
    subscribe(listener) {
      const operation = startNative('activity.agent.events', {}, message => {
        if (message.type === 'chunk') listener(message.value as ChannelEvent);
      });
      return () => operation.cancel();
    },
    async call<T = unknown>(action: string, input?: unknown, signal?: AbortSignal) {
      const response = await callNative<{value?: T; error?: string; status?: number}>('activity.agent.call', {action, input}, signal);
      if (typeof response.error === 'string') throw Object.assign(new Error(response.error), {status: response.status});
      return response.value as T;
    },
  };
}

export function androidChannel(channel: Channel): Channel {
  let restoring = false;

  async function restore(input: unknown, signal?: AbortSignal): Promise<RestoreResult> {
    if (restoring) throw new Error('正在恢复本地备份');
    restoring = true;
    try {
      if (!await callNative<boolean>('storage.restore.select', {}, signal)) return {cancelled: true};
      signal?.throwIfAborted();
      return await callNative<RestoreResult>('storage.restore.commit', input ?? {});
    } finally {
      restoring = false;
    }
  }

  return {
    subscribe: listener => channel.subscribe(listener),
    call: <T = unknown>(action: string, input?: unknown, signal?: AbortSignal): Promise<T> => {
      if (action === 'update.install') return callNative<T>('update.install', input);
      if (action === 'data.restore') return restore(input, signal) as Promise<T>;
      if (action === 'data.export') return callNative<T>('storage.export', input ?? {}, signal);
      if (action === 'attachment.export') return callNative<T>('attachment.export', input, signal);
      if (action === 'frontend.list' || action === 'frontend.import' || action === 'frontend.select'
        || action === 'frontend.remove') {
        return callNative<T>(action, input ?? {}, signal);
      }
      return channel.call<T>(action, input, signal);
    },
  };
}
