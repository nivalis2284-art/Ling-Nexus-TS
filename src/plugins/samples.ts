import type {PluginPackage} from './types.js';

// Exact shipped artifacts only. A user-authored package with the same id/version
// must never be replaced, nor can an arbitrary sample obtain unattended approval.
export async function bundledCorrection(previous: PluginPackage, next: PluginPackage) {
  if (previous.manifest.id !== next.manifest.id || previous.source === next.source) return false;
  const digest = async (pack: PluginPackage) => {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(pack)));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
  };
  const old = await digest(previous);
  if (!['6db11ea08b59d5b5098a4067549ee80bfbc522d0a10a06e02096faf8c5ac84a7',
        '676cce7341dec36e8d66c551437517a13080746d075a65837804150e3c28b89d'].includes(old)) return false;
  if (await digest(next) !== 'b63a966c309cb610a34431a9ad64e2c8631a5caa211ae7225d4bbf8d765694be') return false;
  // An existing installation has only approved the previous optional capabilities.
  return {...next, manifest: {...next.manifest, optionalCapabilities: previous.manifest.optionalCapabilities}};
}

export async function loadSamples(read: (file: string) => Promise<unknown>): Promise<unknown[]> {
  const ids = await read('_samples.json');
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && /^[A-Za-z][A-Za-z0-9_.-]*$/.test(id))
      || new Set(ids).size !== ids.length) throw new Error('内置插件清单无效');
  return Promise.all(ids.map(id => read(id + '.json')));
}
