import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {copyFile, cp, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {frontendNotices} from './frontend-notices.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = 'x86_64-pc-windows-msvc';
const nodeVersion = process.versions.node;
const [major, minor] = nodeVersion.split('.').map(Number);
const supportedNode = /^\d+\.\d+\.\d+$/.test(nodeVersion) && (major > 24 || (major === 24 && minor >= 14));
if (process.platform !== 'win32' || process.arch !== 'x64' || !supportedNode) {
  throw new Error('Windows installer builds require x64 Windows and x64 Node.js >= 24.14.0.');
}

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, {cwd, stdio: 'inherit'});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status}`);
}

const dist = join(root, 'dist');
const runtime = join(dist, 'windows-runtime');
run(process.execPath, ['scripts/build.mjs']);
const license = await readFile(join(dirname(process.execPath), 'LICENSE')).catch(async error => {
  if (error.code !== 'ENOENT') throw error;
  const response = await fetch(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`);
  if (!response.ok) throw new Error(`Cannot download the Node.js ${process.version} license: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
});
const staged = await mkdtemp(join(dist, 'windows-runtime-'));
try {
  await Promise.all(['package.json', 'package-lock.json'].map(name => copyFile(join(root, name), join(staged, name))));
  const npmCli = process.env.npm_execpath || join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const npmArgs = ['ci', '--omit=dev', '--no-audit', '--no-fund'];
  if (existsSync(npmCli)) run(process.execPath, [npmCli, ...npmArgs], staged);
  else run('cmd.exe', ['/d', '/c', 'npm.cmd', ...npmArgs], staged);
  await Promise.all([
    copyFile(process.execPath, join(staged, 'node.exe')),
    cp(join(dist, 'desktop'), join(staged, 'desktop'), {recursive: true}),
    cp(join(dist, 'plugins'), join(staged, 'plugins'), {recursive: true}),
    writeFile(join(staged, 'Frontend-LICENSES.txt'), await frontendNotices()),
    writeFile(join(staged, 'Node-LICENSE.txt'), license),
  ]);
  await rm(runtime, {recursive: true, force: true});
  await rename(staged, runtime);
} finally {
  await rm(staged, {recursive: true, force: true});
}

const cli = join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const cargo = spawnSync('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1'], {
  cwd: join(root, 'src-tauri'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
});
if (cargo.error) throw cargo.error;
if (cargo.status !== 0) throw new Error(`cargo metadata exited with status ${cargo.status}`);
const release = join(JSON.parse(cargo.stdout).target_directory, target, 'release');
// Tauri copies staged resources into release/ and leaves files removed from later builds behind.
await rm(join(release, 'runtime'), {recursive: true, force: true});
// Supply the resources during packaging so cargo test can run without staging Node or npm packages.
const config = JSON.stringify({bundle: {resources: {'../dist/windows-runtime/': 'runtime/'}}});
run(process.execPath, [cli, 'build', '--ci', '--target', target, '--bundles', 'nsis', '--config', config, '--', '--locked']);
console.log(`Windows installer: ${join(release, 'bundle', 'nsis')}`);
