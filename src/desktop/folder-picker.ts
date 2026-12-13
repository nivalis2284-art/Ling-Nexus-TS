import { spawn } from 'node:child_process';
import { object, string } from '../core/input.js';
import type { Channel } from '../core/types.js';

export interface FolderPickerResult {
  path: string | null;
}

interface Command {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

type RunCommand = (command: Command) => Promise<CommandResult>;

interface PickerOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  run?: RunCommand;
}

const windowsScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
if (-not [Environment]::UserInteractive) { throw 'No interactive desktop' }
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择项目文件夹'
$dialog.SelectedPath = $env:NEXUS_FOLDER_PICKER_INITIAL
$dialog.ShowNewFolderButton = $false
try {
  if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Out.Write($dialog.SelectedPath)
  }
} finally { $dialog.Dispose() }
`;

const unavailable = '无法打开系统文件夹选择窗口，请在设置中手动输入文件夹的绝对路径。';

function runCommand(command: Command): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command.file, command.args, {env: command.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({code, stdout, stderr}));
  });
}

function commands(initial: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Command[] {
  if (platform === 'win32') return [{
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(windowsScript, 'utf16le').toString('base64')],
    env: {...env, NEXUS_FOLDER_PICKER_INITIAL: initial},
  }];
  if (platform !== 'linux' || (!env.DISPLAY && !env.WAYLAND_DISPLAY)) return [];
  const zenity: Command = {
    file: 'zenity',
    args: ['--file-selection', '--directory', '--title=选择项目文件夹', ...(initial ? [`--filename=${initial.replace(/\/*$/, '/')}`] : [])],
    env,
  };
  const kdialog: Command = {
    file: 'kdialog', args: ['--getexistingdirectory', initial, '--title', '选择项目文件夹'], env,
  };
  return /kde|plasma/i.test(`${env.XDG_CURRENT_DESKTOP ?? ''} ${env.DESKTOP_SESSION ?? ''}`)
    ? [kdialog, zenity] : [zenity, kdialog];
}

export async function pickFolder(initial = '', options: PickerOptions = {}): Promise<FolderPickerResult> {
  const platform = options.platform ?? process.platform;
  const candidates = commands(initial, platform, options.env ?? process.env);
  const run = options.run ?? runCommand;
  for (const command of candidates) {
    let result: CommandResult;
    try {
      result = await run(command);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new Error(unavailable);
    }
    // GTK can emit warnings even on cancel, but a display connection error is a failure.
    if (result.code === 1 && platform === 'linux' && !/cannot open display|could not open display|unable to open display|cannot connect to (?:the )?(?:x server|display)|could not connect to display|no protocol specified/i.test(result.stderr)) {
      return {path: null};
    }
    if (result.code !== 0) throw new Error(unavailable);
    const path = platform === 'linux' ? result.stdout.replace(/\r?\n$/, '') : result.stdout;
    return {path: path || null};
  }
  throw new Error(platform === 'linux' ? `${unavailable} Linux 桌面可安装 zenity 或 kdialog。` : unavailable);
}

export function desktopChannel(
  channel: Channel, picker: (initial: string) => Promise<FolderPickerResult> = pickFolder,
): Channel {
  return {
    subscribe: listener => channel.subscribe(listener),
    async call<T>(action: string, input?: unknown, signal?: AbortSignal): Promise<T> {
      if (action !== 'desktop.folder.pick') return channel.call<T>(action, input, signal);
      signal?.throwIfAborted();
      const args = object(input ?? {});
      return await picker(args.initial === undefined ? '' : string(args.initial, '初始目录')) as T;
    },
  };
}
