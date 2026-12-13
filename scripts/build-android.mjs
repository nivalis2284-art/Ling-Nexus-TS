import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const android = join(root, 'android');
const windows = process.platform === 'win32';
const javaCommand = process.env.JAVA_HOME
  ? join(process.env.JAVA_HOME, 'bin', windows ? 'java.exe' : 'java')
  : 'java';
const java = spawnSync(javaCommand, ['-version'], { encoding: 'utf8' });
const version = /version "(\d+)/.exec(`${java.stderr ?? ''}\n${java.stdout ?? ''}`)?.[1];
if (!version || Number(version) < 17 || Number(version) > 23) {
  throw new Error('Android build requires JDK 17–23. Set JAVA_HOME and PATH to JDK 17.');
}

const defaultSdk = windows
  ? join(process.env.LOCALAPPDATA ?? '', 'Android', 'Sdk')
  : join(process.env.HOME ?? '', 'Android', 'Sdk');
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || defaultSdk;
if (!existsSync(join(sdk, 'platforms', 'android-35', 'android.jar')) ||
    !existsSync(join(sdk, 'build-tools', '35.0.0'))) {
  throw new Error('Android SDK API 35 and build-tools 35.0.0 are required. Set ANDROID_HOME to the SDK.');
}
const env = { ...process.env, ANDROID_HOME: sdk };

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(command + ' exited with code ' + (result.status ?? 1));
}

function npm(args) {
  if (windows) run('cmd.exe', ['/d', '/c', 'npm.cmd', ...args]);
  else run('npm', args);
}

if (!existsSync(join(root, 'node_modules'))) npm(['ci']);
run(process.execPath, ['scripts/build.mjs', '--android-only']);
const debugApk = join('app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
if (!windows) {
  run('sh', ['./gradlew', 'assembleDebug'], android);
} else if (/^[\x00-\x7F]*$/.test(android)) {
  run('cmd.exe', ['/d', '/c', 'gradlew.bat', 'assembleDebug'], android);
} else {
  // Android Gradle Plugin cannot build reliably from non-ASCII paths on Windows.
  if (!/^[\x00-\x7F]*$/.test(tmpdir())) throw new Error('Set TEMP to an ASCII path for the Android build.');
  const stage = mkdtempSync(join(tmpdir(), 'nexus-android-build-'));
  const project = join(stage, 'android');
  try {
    mkdirSync(join(project, 'app'), {recursive: true});
    for (const file of ['build.gradle', 'settings.gradle', 'gradle.properties', 'gradlew.bat', 'gradle', 'app/build.gradle', 'app/src']) {
      cpSync(join(android, file), join(project, file), {recursive: true});
    }
    copyFileSync(join(root, 'package.json'), join(stage, 'package.json'));
    cpSync(join(root, 'dist', 'android'), join(stage, 'dist', 'android'), {recursive: true});
    run('cmd.exe', ['/d', '/c', 'gradlew.bat', '--no-daemon', 'assembleDebug'], project);
    mkdirSync(dirname(join(android, debugApk)), {recursive: true});
    copyFileSync(join(project, debugApk), join(android, debugApk));
  } finally {
    rmSync(stage, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
  }
}
console.log('APK: ' + join(android, debugApk));
