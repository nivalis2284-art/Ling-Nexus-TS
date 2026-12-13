import type { Storage } from './storage.js';

// Extension installation records use plugin:<id>. Keep secret values outside that prefix.
export const pluginCredentialKey = (ref: string) => 'plugin-secret:' + ref;
export const isModelSetting = (key: string) => /^(provider|model|embedding):/.test(key);
export const isSharedEntry = (key: string) => isModelSetting(key)
  || /^(frontend|project):/.test(key) || key === 'projects.initialized' || key === 'desktop:mcp' || key === 'desktop:frontend';

export function entityCredentials(store: Storage): Pick<Storage, 'get' | 'set'> {
  return {
    get: key => store.get(pluginCredentialKey(key)),
    set: entries => store.set(entries.map(([key, value]) => [pluginCredentialKey(key), value])),
  };
}

export async function* storagePages(store: Storage, prefix = '', size = 16) {
  let before: string | undefined;
  while (true) {
    const page = await store.list(prefix, size, before);
    if (page.length === 0) return;
    yield page;
    if (page.length < size) return;
    before = page[0][0];
  }
}
