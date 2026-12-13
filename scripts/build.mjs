import { build } from 'esbuild';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {buildSamples, prepareSampleDirectory} from '../samples/build.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const from = path => new URL(`../${path}`, import.meta.url);
const shared = {absWorkingDir: root, bundle: true, logLevel: 'info'};
const run = promisify(execFile);
const androidOnly = process.argv.includes('--android-only');
const frontendOptions = {...shared, write: false, minify: true, jsx: 'automatic',
  platform: 'browser', target: 'es2022', format: 'esm', define: {'process.env.NODE_ENV': JSON.stringify('production')}};

if (!androidOnly) await mkdir(from('dist/desktop/builtin/'), {recursive: true});
await mkdir(from('dist/android/builtin/'), {recursive: true});
if (!androidOnly) {
  await copyFile(from('src/desktop/tools/command-session.cjs'), from('dist/desktop/command-session.cjs'));
  if (process.platform === 'win32') {
    const framework = join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET');
    const compiler = ['Framework64', 'Framework'].map(directory => join(framework, directory, 'v4.0.30319', 'csc.exe')).find(existsSync);
    if (!compiler) throw new Error('Windows desktop builds require the .NET Framework C# compiler.');
    await run(compiler, ['/nologo', '/optimize+', '/target:exe',
      '/out:' + fileURLToPath(from('dist/desktop/command-job.exe')), fileURLToPath(from('src/desktop/tools/command-job.cs'))]);
  }
}

const [samples, frontend] = await Promise.all([
  buildSamples(),
  build({...frontendOptions, entryPoints: ['src/frontend/entry.tsx'], outfile: `dist/${androidOnly ? 'android' : 'desktop'}/builtin/entry.js`}),
  ...(!androidOnly ? [
    build({...shared, entryPoints: ['src/desktop/server.ts'], outfile: 'dist/desktop/server.js',
      platform: 'node', target: 'node24', format: 'esm', packages: 'external', sourcemap: true}),
    build({...shared, entryPoints: ['src/desktop/web.ts'], outfile: 'dist/desktop/main.js',
      platform: 'browser', target: 'es2022', format: 'esm'}),
  ] : []),
  build({...shared, entryPoints: ['src/android/main.ts'], outfile: 'dist/android/main.js',
    platform: 'browser', target: 'es2022', format: 'esm'}),
  build({...shared, entryPoints: ['src/android/service.ts'], outfile: 'dist/android/service.js',
    platform: 'browser', target: 'es2022', format: 'esm'}),
]);

const script = frontend.outputFiles.find(file => file.path.endsWith('.js')).contents;
const style = [
  await readFile(from('src/web/markdown.css'), 'utf8'),
  frontend.outputFiles.find(file => file.path.endsWith('.css'))?.text ?? '',
  ...await Promise.all(['tokens', 'controls', 'motion', 'layout', 'pages', 'default'].map(name =>
    readFile(from('src/frontend/default/' + name + '.css'), 'utf8'))),
].join('\n');
await Promise.all((androidOnly ? ['android'] : ['desktop', 'android']).flatMap(app => [
  copyFile(from('src/web/k1.svg'), from(`dist/${app}/k1.svg`)),
  copyFile(from('src/web/index.html'), from(`dist/${app}/index.html`)),
  copyFile(from('src/frontend-host/host.css'), from(`dist/${app}/host.css`)),
  writeFile(from(`dist/${app}/builtin/entry.js`), script),
  writeFile(from(`dist/${app}/builtin/style.css`), style),
]));
await copyFile(from('src/android/runtime.html'), from('dist/android/runtime.html'));
await prepareSampleDirectory(fileURLToPath(from('dist/android/plugins/')));
await Promise.all(['_samples', ...samples].map(id => copyFile(from(`dist/plugins/${id}.json`), from(`dist/android/plugins/${id}.json`))));
