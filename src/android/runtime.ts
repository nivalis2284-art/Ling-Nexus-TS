import { loadSamples } from '../plugins/samples.js';
import { EntityHost } from '../core/entities.js';
import { Nexus } from '../core/nexus.js';
import { androidFetch, androidReadWeb } from './network.js';
import { callNative } from './bridge.js';
import { AndroidStorage } from './storage.js';

export async function startRuntime(): Promise<EntityHost> {
  const samples = await loadSamples(async name => {
    const response = await fetch(new URL(`./plugins/${name}`, location.href));
    if (!response.ok) throw new Error(`无法读取内置插件 ${name}：HTTP ${response.status}`);
    return response.json() as Promise<unknown>;
  });
  const shared = new AndroidStorage('shared');
  const secrets = new AndroidStorage('shared-secrets');
  const databaseName = (id: string) => `entity_${id}` as const;
  const openStore = async (id: string) => ({
    store: new AndroidStorage(databaseName(id)),
    close: () => callNative<void>('storage.close', {database: databaseName(id)}),
  });
  const entities = new EntityHost({
    platform: 'android', shared, secrets, openStore,
    async open(entity) {
      const {store, close} = await openStore(entity.id);
      const nexus = new Nexus({platform: 'android', entity, shared, store, secrets,
        fetcher: androidFetch, readWeb: androidReadWeb, samples, autoInstallSamples: true});
      return {nexus, store, close};
    },
    remove: id => callNative('storage.remove', {database: databaseName(id)}),
    finishMigration: () => callNative('storage.remove', {database: 'state'}),
    async legacy() {
      if (!await callNative<boolean>('storage.legacy.exists', {})) return undefined;
      return {
        store: new AndroidStorage('state'), secrets: new AndroidStorage('secrets'),
        close() {},
      };
    },
  });
  await entities.start();
  return entities;
}
