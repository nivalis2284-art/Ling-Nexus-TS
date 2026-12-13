import { bootFrontend, showStartupError } from '../frontend-host/boot.js';
import type { Channel, ChannelEvent } from '../core/types.js';

const channel: Channel = {
  async call<T>(action: string, input?: unknown, signal?: AbortSignal): Promise<T> {
    const backup = action === 'data.restore' ? input as {id?: string; data?: unknown} | undefined : undefined;
    const response = backup?.data instanceof File
      ? await fetch('/api/entity-backup?id=' + encodeURIComponent(backup.id ?? ''), {
        method: 'POST', headers: {'content-type': 'application/x-ndjson'}, body: backup.data, signal,
      })
      : await fetch('/api/call', {
        method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({action, input}), signal,
      });
    const data = await response.json() as {result?: T; error?: string};
    if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
    return data.result as T;
  },
  subscribe(listener) {
    const source = new EventSource('/api/events');
    source.onmessage = ({data}: MessageEvent<string>) => listener(JSON.parse(data) as ChannelEvent);
    source.onerror = () => {
      // An old cookie cannot reconnect after a service restart. A snapshot request surfaces 401.
      listener({type: 'state', epoch: '', seq: -1});
    };
    return () => source.close();
  },
};

void bootFrontend(channel, 'desktop').catch(showStartupError);
