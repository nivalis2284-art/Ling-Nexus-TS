import type { Snapshot } from '../core/types.js';
import { callNative, startNative } from './bridge.js';
import { startRuntime } from './runtime.js';
import { updateChannel } from '../core/updates.js';
import { androidFetch } from './network.js';
import { serviceStatus } from './service-state.js';

type Command = {id: string; action: string; input?: unknown} | {events: boolean} | {cancel: string};

async function start(): Promise<void> {
  const nexus = await startRuntime();
  const channel = updateChannel(nexus.channel({id: 'android-app'}), 'android', androidFetch,
    (asset, signal) => callNative<string>('update.download', asset, signal));
  const requests = new Map<string, AbortController>();
  let closing: Promise<void> | undefined;
  let unsubscribe: (() => void) | undefined;
  let lastStatus: string | undefined;
  let statusSequence = 0;
  const snapshot = () => channel.call<Snapshot>('snapshot');
  const status = async () => {
    const sequence = ++statusSequence;
    const {runs, entity} = await snapshot();
    const current = {...serviceStatus(runs), entityName: entity?.name};
    if (sequence !== statusSequence) return;
    const key = JSON.stringify(current);
    if (key === lastStatus) return;
    lastStatus = key;
    try { await callNative('agent.status', current); }
    catch (error) {
      if (lastStatus === key) lastStatus = undefined;
      throw error;
    }
  };
  channel.subscribe(event => {
    if (event.type === 'state') void status().catch(() => {});
  });
  await status();
  startNative('agent.attach', {}, message => {
    if (message.type !== 'chunk') return;
    const command = message.value as Command;
    if ('events' in command) {
      if (command.events) {
        unsubscribe ??= channel.subscribe(event => void callNative('agent.event', event).catch(() => {}));
      } else {
        unsubscribe?.();
        unsubscribe = undefined;
      }
      return;
    }
    if ('cancel' in command) {
      requests.get(command.cancel)?.abort();
      return;
    }
    const controller = new AbortController();
    requests.set(command.id, controller);
    const reply = async (result: Record<string, unknown>) => {
      if (controller.signal.aborted) return;
      if (!closing) await status().catch(() => {});
      if (controller.signal.aborted) return;
      return callNative('agent.result', {id: command.id, ...result});
    };
    const result = command.action === 'agent.shutdown'
      ? (() => {
        const id = (command.input as {id?: string} | undefined)?.id;
        const pending = (command.input as {purpose?: string})?.purpose === 'update' ? nexus.closeForUpdate() : nexus.closeForRestore(id);
        closing = pending;
        void pending.catch(() => { if (closing === pending) closing = undefined; });
        return pending;
      })()
      : closing ? Promise.reject(new Error('后台 Agent 正在重新加载'))
      : channel.call(command.action, command.input, controller.signal);
    void result.then(
      value => reply({value}),
      error => reply({error: error instanceof Error ? error.message : String(error),
        status: typeof error?.status === 'number' ? error.status : undefined}),
    ).catch(() => {}).finally(() => requests.delete(command.id));
  });
}

void start().catch(error =>
  callNative('agent.failed', {message: error instanceof Error ? error.message : String(error)}).catch(() => {}));
