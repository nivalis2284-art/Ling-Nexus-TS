import {RequestError} from './input.js';
import type {Channel, ChannelEvent} from './types.js';

export interface ChannelAdapter {
  id: string;
  /** Trusted transport verifies the sender and extracts owner text. Credentials stay here. */
  authenticate(envelope: unknown, signal: AbortSignal): Promise<{text: string; requestId?: string} | null>;
  start(receive: (envelope: unknown) => Promise<void>, signal: AbortSignal): void | Promise<void>;
  event?(event: ChannelEvent): void;
  stop?(): void | Promise<void>;
}

export class ChannelAdapters {
  private closed = false;
  private readonly active = new Map<string, () => Promise<void>>();

  constructor(private readonly channel: (id: string) => Channel,
    private readonly adapt: (id: string, text: string, signal: AbortSignal) => Promise<string>) {}

  ids() { return [...this.active.keys()]; }

  async register(adapter: ChannelAdapter) {
    if (this.closed) throw new Error('渠道管理器已关闭');
    const id = adapter.id;
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_.-]{0,63}$/i.test(id) || this.active.has(id)) throw new Error('渠道标识无效或重复');
    const channel = this.channel('adapter:' + id);
    const controller = new AbortController();
    const {signal} = controller;
    let unsubscribe: (() => void) | undefined;
    let session = 0;
    const revoke = () => {
      session++;
      unsubscribe?.();
      unsubscribe = undefined;
    };
    const dispose = async () => {
      if (signal.aborted) return;
      controller.abort();
      revoke();
      try { await adapter.stop?.(); } finally { this.active.delete(id); }
    };
    this.active.set(id, dispose);
    try {
      await adapter.start(async envelope => {
        signal.throwIfAborted();
        // A new envelope can represent a different sender. Suspend outbound events until verified.
        revoke();
        const attempt = session;
        const verified = await adapter.authenticate(envelope, signal);
        signal.throwIfAborted();
        if (!verified || typeof verified.text !== 'string' || !verified.text.trim() ||
            (verified.requestId !== undefined && typeof verified.requestId !== 'string')) {
          throw new RequestError('渠道身份验证未通过', 403);
        }
        const {text: original, requestId} = verified;
        const text = await this.adapt(id, original, signal);
        signal.throwIfAborted();
        if (adapter.event && attempt === session) {
          const detach = channel.subscribe(event => {
            if (attempt === session && !signal.aborted && (!event.runId || event.runId === 'main')) adapter.event!({...event});
          });
          if (attempt !== session || signal.aborted) detach();
          else unsubscribe = detach;
        }
        try { await channel.call('input', {text, requestId}, signal); }
        catch (error) {
          if (attempt === session) revoke();
          throw error;
        }
      }, signal);
      signal.throwIfAborted();
      return dispose;
    } catch (error) {
      await dispose();
      throw error;
    }
  }

  async close() {
    this.closed = true;
    await Promise.allSettled([...this.active.values()].map(stop => stop()));
  }
}
