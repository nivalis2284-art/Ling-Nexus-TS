import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Compass, Gem} from 'lucide-react';
import {Workbench} from '../../../src/frontend/workbench.js';
import type {FrontendHost} from '../../../src/frontend-host/types.js';

const paletteKey = 'nexus:lingyu:palette';
type Palette = 'jade' | 'star';

function savedPalette(): Palette {
  try { return localStorage.getItem(paletteKey) === 'star' ? 'star' : 'jade'; }
  catch { return 'jade'; }
}

export function mount(container: HTMLElement, host: FrontendHost): () => void {
  const documentRoot = document.documentElement;
  const initial = savedPalette();
  documentRoot.dataset.lingyu = initial;
  const root = createRoot(container);
  function Skin() {
    const [palette, setPalette] = useState(initial);
    function select(value: Palette) {
      documentRoot.dataset.lingyu = value;
      setPalette(value);
      try { localStorage.setItem(paletteKey, value); } catch { /* The current palette stays active. */ }
    }
    return <Workbench host={host} appearance={{
      name: palette === 'jade' ? '灵玉' : '星枢',
      emblem: palette === 'jade' ? <Gem size={20} /> : <Compass size={20} />,
      controls: <div className="lingyu-choice" role="group" aria-label="工作台配色">
        <button type="button" aria-pressed={palette === 'jade'} onClick={() => select('jade')}>灵玉</button>
        <button type="button" aria-pressed={palette === 'star'} onClick={() => select('star')}>星枢</button>
      </div>,
    }} />;
  }
  root.render(<Skin />);
  return () => {
    root.unmount();
    delete documentRoot.dataset.lingyu;
  };
}
