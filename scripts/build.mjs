import { build } from 'esbuild';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {zipSync} from 'fflate';
import {buildSamples, prepareSampleDirectory} from '../samples/build.mjs';
import {frontendNotices} from './frontend-notices.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const from = path => new URL(`../${path}`, import.meta.url);
const shared = {absWorkingDir: root, bundle: true, logLevel: 'info'};
const run = promisify(execFile);
const require = createRequire(import.meta.url);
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
const sampleFrontends = [
  {dir: 'lingyu', zip: 'nexus-lingyu.zip', extraCss: 'palette.css'},
  {dir: 'desk', zip: 'nexus-desk.zip', extraCss: 'desk.css'},
  {dir: 'stage', zip: 'nexus-stage.zip', extraCss: 'stage.css'},
  {dir: 'device', zip: 'nexus-device.zip', extraCss: 'device.css'},
];

const [samples, frontend, sampleBuilds] = await Promise.all([
  buildSamples(),
  build({...frontendOptions, entryPoints: ['src/frontend/entry.tsx'], outfile: `dist/${androidOnly ? 'android' : 'desktop'}/builtin/entry.js`}),
  !androidOnly
    ? Promise.all(sampleFrontends.map(pack =>
      build({...frontendOptions, entryPoints: [`samples/frontends/${pack.dir}/entry.tsx`], outfile: `dist/frontends/${pack.dir}/entry.js`})))
    : Promise.resolve([]),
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
  run(process.execPath, [
    join(dirname(require.resolve('@tailwindcss/cli/package.json')), 'dist', 'index.mjs'),
    '-i', 'src/frontend/tailwind.css', '-o', 'dist/frontend-utilities.css', '--minify',
  ], {cwd: root}),
]);

const script = frontend.outputFiles.find(file => file.path.endsWith('.js')).contents;
const commonStyles = [
  await readFile(from('dist/frontend-utilities.css'), 'utf8'),
  await readFile(from('src/web/style.css'), 'utf8'),
  await readFile(from('src/web/markdown.css'), 'utf8'),
];
const styles = bundle => [...commonStyles, bundle.outputFiles.find(file => file.path.endsWith('.css'))?.text ?? ''].join('\n');
const style = styles(frontend);
await Promise.all((androidOnly ? ['android'] : ['desktop', 'android']).flatMap(app => [
  copyFile(from('src/web/index.html'), from(`dist/${app}/index.html`)),
  copyFile(from('src/frontend-host/host.css'), from(`dist/${app}/host.css`)),
  writeFile(from(`dist/${app}/builtin/entry.js`), script),
  writeFile(from(`dist/${app}/builtin/style.css`), style),
]));
await copyFile(from('src/android/runtime.html'), from('dist/android/runtime.html'));
await prepareSampleDirectory(fileURLToPath(from('dist/android/plugins/')));
await Promise.all(['_samples', ...samples].map(id => copyFile(from(`dist/plugins/${id}.json`), from(`dist/android/plugins/${id}.json`))));
if (!androidOnly) {
  await mkdir(from('dist/frontends/'), {recursive: true});
  const [licenseFile, thirdPartyNotices] = await Promise.all([
    readFile(from('LICENSE')),
    frontendNotices().then(text => Buffer.from(text)),
  ]);
  await Promise.all(sampleFrontends.map(async (pack, idx) => {
    const sample = path => from(`samples/frontends/${pack.dir}/${path}`);
    const built = sampleBuilds[idx];
    const files = {
      'manifest.json': await readFile(sample('manifest.json')),
      'entry.js': built.outputFiles.find(file => file.path.endsWith('.js')).contents,
      'style.css': Buffer.from(styles(built)),
      [pack.extraCss]: await readFile(sample(pack.extraCss)),
      'LICENSE.txt': licenseFile,
      'Third-party-LICENSES.txt': thirdPartyNotices,
    };
    await writeFile(from(`dist/frontends/${pack.zip}`), zipSync(files, {level: 6}));
  }));
}
