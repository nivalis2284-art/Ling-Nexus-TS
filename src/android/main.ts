import { bootFrontend, showStartupError } from '../frontend-host/boot.js';
import { callNative } from './bridge.js';
import { androidChannel, serviceChannel } from './channel.js';

function syncSystemBars(): void {
  const media = matchMedia('(prefers-color-scheme: dark)');
  let last: boolean | undefined;
  const update = () => {
    const mode = document.documentElement.dataset.theme;
    const dark = mode === 'dark' || (mode === 'system' && media.matches);
    if (dark === last) return;
    last = dark;
    void callNative('activity.systemBars', {dark}).catch(() => {});
  };
  new MutationObserver(update).observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']});
  media.addEventListener('change', update);
  update();
}

async function main(): Promise<void> {
  document.documentElement.dataset.nativeInsets = 'true';
  syncSystemBars();
  await bootFrontend(androidChannel(serviceChannel()), 'android');
}

void main().catch(showStartupError);
