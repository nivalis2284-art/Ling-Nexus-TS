export async function loadSamples(read: (file: string) => Promise<unknown>): Promise<unknown[]> {
  const ids = await read('_samples.json');
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && /^[A-Za-z][A-Za-z0-9_.-]*$/.test(id))
      || new Set(ids).size !== ids.length) throw new Error('内置插件清单无效');
  return Promise.all(ids.map(id => read(id + '.json')));
}
