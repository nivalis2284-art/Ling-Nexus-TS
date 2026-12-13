import type { RunView } from '../core/types.js';

type ServiceRun = Pick<RunView, 'id' | 'status' | 'activeTool'>;

export function serviceStatus(runs: readonly ServiceRun[]) {
  const running = runs.find(run => run.status === 'running');
  return {
    active: !!running || runs.some(run => run.status === 'queued'),
    activeTool: running?.activeTool,
    decision: runs.some(run => run.status === 'approval' || run.status === 'question'),
  };
}
