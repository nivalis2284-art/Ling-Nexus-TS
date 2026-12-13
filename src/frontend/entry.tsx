import { createRoot } from 'react-dom/client';
import { Workbench } from './default/Workbench.js';
import type { FrontendHost } from '../frontend-host/types.js';

export function mount(container: HTMLElement, host: FrontendHost): () => void {
  const root = createRoot(container);
  root.render(<Workbench host={host} />);
  return () => root.unmount();
}
