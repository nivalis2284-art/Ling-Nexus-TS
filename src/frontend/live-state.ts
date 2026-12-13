import { useCallback, useEffect, useRef, useState } from 'react';
import type { Channel, ChannelEvent, Snapshot } from '../core/types.js';

export function useLiveState(channel: Channel) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState('');
  const request = useRef<() => Promise<void>>(async () => {});
  const reload = useCallback(() => request.current(), []);

  useEffect(() => {
    let snapshot: Snapshot | undefined;
    let pending: Promise<void> | undefined;
    let reread = false;
    let disposed = false;
    let buffered: ChannelEvent[] = [];
    let frame = 0;

    function publish() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!disposed) setSnapshot(snapshot);
      });
    }

    function apply(event: ChannelEvent): boolean {
      if (!snapshot || event.epoch !== snapshot.epoch) return false;
      if (event.seq <= snapshot.seq) return true;
      if (event.type === 'state' || event.seq !== snapshot.seq + 1) return false;
      const index = snapshot.runs.findIndex(run => run.id === event.runId);
      if (index === -1) return false;
      const runs = [...snapshot.runs];
      const run = {...runs[index]};
      if (event.type === 'reset') {
        run.thinkingStream = undefined;
        run.stream = undefined;
      } else if (event.type === 'thinking') {
        run.thinkingStream = (run.thinkingStream ?? '') + (event.text ?? '');
      } else if (event.type === 'delta') {
        run.stream = (run.stream ?? '') + (event.text ?? '');
      }
      runs[index] = run;
      snapshot = {...snapshot, seq: event.seq, runs};
      return true;
    }

    function refresh(): Promise<void> {
      if (disposed) return Promise.resolve();
      if (pending) {
        reread = true;
        return pending;
      }
      pending = Promise.resolve().then(async () => {
        try {
          do {
            reread = false;
            try {
              snapshot = await channel.call<Snapshot>('snapshot');
              if (disposed) return;
              const events = buffered;
              buffered = [];
              for (const event of events) {
                if (!apply(event)) {
                  reread = true;
                  break;
                }
              }
              setError('');
              publish();
            } catch (error) {
              buffered = [];
              if (!disposed) setError(error instanceof Error ? error.message : String(error));
            }
          } while (reread && !disposed);
        } finally {
          pending = undefined;
        }
      });
      return pending;
    }

    request.current = refresh;
    const unsubscribe = channel.subscribe(event => {
      if (pending) buffered.push(event);
      else if (apply(event)) publish();
      else void refresh();
    });
    void refresh();
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      unsubscribe();
    };
  }, [channel]);

  return {snapshot, error, reload};
}
