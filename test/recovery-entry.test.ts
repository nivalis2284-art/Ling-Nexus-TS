import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { RunView, Snapshot } from '../src/core/types.js';

const entry = fileURLToPath(new URL('../dist/desktop/server.js', import.meta.url));
const exec = promisify(execFile);

async function waitFor<T>(get: () => T | undefined | Promise<T | undefined>, message: string): Promise<T> {
  const end = Date.now() + 12_000;
  while (Date.now() < end) {
    const value = await get();
    if (value !== undefined) return value;
    await delay(40);
  }
  throw new Error(message);
}

async function kill(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  child.kill(signal);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([exit, new Promise((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Desktop process did not exit')), 5_000);
    })]);
  } finally { clearTimeout(timeout); }
}

test('desktop recovery waits for verification of an interrupted file effect', {timeout: 25_000}, async () => {
  const home = await mkdtemp(join(tmpdir(), 'nexus-crash-'));
  const work = join(home, 'Work');
  const receipt = join(work, 'receipt.txt');
  const childPidFile = join(work, 'effect.pid');
  const children: ChildProcess[] = [];
  const windows = process.platform === 'win32';
  const command = windows ? 'Add-Content receipt.txt observed; Start-Sleep -Seconds 90'
    : 'echo $$ > effect.pid; printf "observed\n" >> receipt.txt; sleep 90';
  const fixture = createServer((request, reply) => {
    void (async () => {
      let data = '';
      for await (const chunk of request) data += chunk;
      const payload = JSON.parse(data) as {messages: {role: string}[]};
      const verified = payload.messages.some(message => message.role === 'tool');
      const message = verified ? {content: 'The prior call was interrupted.'} : {
        content: null, tool_calls: [{id: 'shell-once', type: 'function', function: {name: 'shell', arguments: JSON.stringify({command})}}],
      };
      reply.setHeader('content-type', 'application/json');
      reply.end(JSON.stringify({choices: [{message, finish_reason: verified ? 'stop' : 'tool_calls'}]}));
    })().catch(() => reply.writeHead(500).end());
  });
  try {
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    const modelAddress = fixture.address();
    assert(modelAddress && typeof modelAddress !== 'string');
    const launch = async () => {
      const child = spawn(process.execPath, [entry, '--home', home, '--port', '0'], {stdio: 'pipe', windowsHide: true});
      children.push(child);
      let stdout = '';
      child.stdout.on('data', chunk => {stdout += String(chunk);});
      child.stderr.resume();
      const match = await waitFor(() => /Nexus (http:\/\/127\.0\.0\.1:\d+)\/login\?token=(\S+)/.exec(stdout) ?? undefined,
        'Desktop server failed to start');
      return {
        child,
        async call<T>(action: string, input = {}) {
          const response = await fetch(`${match[1]}/api/call`, {
            method: 'POST', headers: {'content-type': 'application/json', authorization: `Bearer ${match[2]}`},
            body: JSON.stringify({action, input}), signal: AbortSignal.timeout(4_000),
          });
          const result = await response.json() as {result: T; error?: string};
          if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
          return result.result;
        },
      };
    };
    const first = await launch();
    await first.call('entity.create', {name: '灵'});
    await first.call('model.save', {profile: {id: 'fixture', model: 'fixture', protocol: 'openai_chat_completions',
      baseUrl: `http://127.0.0.1:${modelAddress.port}/v1`, contextWindow: 30_000, maxOutputTokens: 1_024, capabilities: {tools: true}}});
    await first.call('input', {text: 'Write an ordinary receipt and wait.'});
    const atStatus = (client: Awaited<ReturnType<typeof launch>>, status: RunView['status']) => waitFor(async () => {
      const run = (await client.call<Snapshot>('snapshot')).runs.find(item => item.id === 'main');
      return run?.status === status ? run : undefined;
    }, `Expected ${status}`);
    const awaiting = await atStatus(first, 'approval');
    assert.equal(awaiting.pending?.name, 'shell');
    await first.call('approval', {id: awaiting.pending?.id, allow: true});
    await waitFor(async () => {try { await access(receipt); return true; } catch { return undefined; }}, 'Side effect did not run');

    // Windows kills the spawned tree. Linux SIGKILL first simulates host loss while its detached child survives.
    if (windows) await exec('taskkill.exe', ['/PID', String(first.child.pid), '/T', '/F'], {windowsHide: true});
    else await kill(first.child, 'SIGKILL');
    const second = await launch();
    const paused = await atStatus(second, 'paused');
    assert.equal(paused.uncertainOutcome, true);
    assert.equal(paused.history.find(message => message.role === 'tool')!.results![0].outcome, 'unknown');
    await assert.rejects(second.call('run.control', {action: 'resume'}), /核验/);
    assert.equal((await readFile(receipt, 'utf8')).trim(), 'observed');
    await second.call('run.control', {action: 'resume', acknowledgeUnknown: true});
    const done = await atStatus(second, 'idle');
    assert.equal(done.history.at(-1)?.text, 'The prior call was interrupted.');
    assert.equal(done.history.filter(message => message.role === 'tool').length, 1);
    assert.match(done.history.find(message => message.role === 'tool')!.results![0].content, /中断/);
    assert.equal((await readFile(receipt, 'utf8')).trim(), 'observed');
  } finally {
    for (const child of children) await kill(child, 'SIGTERM');
    if (!windows) {
      const pid = Number((await readFile(childPidFile, 'utf8').catch(() => '')).trim());
      if (Number.isSafeInteger(pid) && pid > 1) {
        try { process.kill(-pid, 'SIGKILL'); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    }
    fixture.closeAllConnections();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
    await rm(home, {recursive: true, force: true});
  }
});
