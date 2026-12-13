import { build } from 'esbuild';
import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = resolve(root, 'dist/plugins');

export async function prepareSampleDirectory(outputDir) {
  await mkdir(outputDir, {recursive: true});
  for (const file of await readdir(outputDir, {withFileTypes: true})) {
    if (file.isFile() && file.name.endsWith('.json')) await unlink(resolve(outputDir, file.name));
  }
}

export async function buildSamples(directory = resolve(root, 'samples'), outputDir = output) {
  await prepareSampleDirectory(outputDir);

  const samples = [];
  const entries = (await readdir(directory, {withFileTypes: true}))
    .filter(file => file.isFile() && file.name.endsWith('.ts') && !file.name.endsWith('.d.ts'))
    .map(file => file.name).sort();

  for (const entry of entries) {
    const options = { entryPoints: [resolve(directory, entry)], bundle: true, platform: 'browser', target: 'es2022', write: false, logLevel: 'silent' };
    const [module, guest] = await Promise.all([
      build({ ...options, format: 'esm' }),
      build({ ...options, format: 'iife', globalName: 'NexusSample' }),
    ]);
    const encoded = Buffer.from(module.outputFiles[0].contents).toString('base64');
    const { manifest, handlers } = await import(`data:text/javascript;base64,${encoded}`);
    if (!manifest && !handlers) continue;
    const name = manifest?.id;
    if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]*$/.test(name) || !handlers) throw new Error(`Invalid sample: ${entry}`);
    if (samples.some(id => id.toLowerCase() === name.toLowerCase())) throw new Error(`Duplicate sample: ${name}`);
    samples.push(name);
    const source = `${guest.outputFiles[0].text}\nglobalThis.nexusPlugin = NexusSample.handlers;\n`;
    await writeFile(resolve(outputDir, `${name}.json`), `${JSON.stringify({ manifest, source })}\n`, 'utf8');
  }
  await writeFile(resolve(outputDir, '_samples.json'), JSON.stringify(samples) + '\n', 'utf8');
  return samples;
}

if (import.meta.main) await buildSamples();
