const {execFileSync, spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {existsSync, readdirSync, readFileSync} = require('node:fs');

const proc = process.platform === 'linux' && existsSync('/proc/self/stat');

const procStat = pid => {
  try {
    const value = readFileSync('/proc/' + pid + '/stat', 'utf8');
    return value.slice(value.lastIndexOf(')') + 2).split(' ');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH' || error.code === 'EACCES') return undefined;
    throw error;
  }
};

function ps(args) {
  try {
    return execFileSync('/bin/ps', args, {
      encoding: 'utf8', timeout: 2_000, detached: true, env: {...process.env, LC_ALL: 'C'},
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (error) {
    if (error.status === 1 && !error.stdout?.length) return '';
    throw error;
  }
}

function identity(pid) {
  if (proc) {
    const fields = procStat(pid);
    return fields?.[2] === String(pid) ? fields[19] : undefined;
  }
  const entry = /^(\d+)\s+(.+)$/.exec(ps(['-p', String(pid), '-o', 'pgid=', '-o', 'lstart=']));
  if (entry?.[1] === String(pid)) return createHash('sha256').update(entry[2]).digest('hex');
}

function members(group) {
  if (!proc) return ps(['-ax', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat=']).split('\n').some(line => {
    const [pid, pgid, status] = line.trim().split(/\s+/);
    return pid !== group && pgid === group && !/^[ZX]/.test(status);
  });
  return readdirSync('/proc').some(pid => {
    if (pid === group || !/^\d+$/.test(pid)) return false;
    const fields = procStat(pid);
    return fields?.[2] === group && fields[0] !== 'Z' && fields[0] !== 'X';
  });
}

const [action, value, startTime] = process.argv.slice(2);
if (action === 'recover') {
  if (identity(value) === startTime) {
    try { process.kill(-Number(value), 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
    const until = Date.now() + 5_000;
    const wait = () => {
      if (!members(value)) return;
      if (Date.now() >= until) throw new Error('Command group cleanup timed out');
      setTimeout(wait, 25);
    };
    wait();
  }
} else {
  let stopping = false;
  let childStarted = false;
  let killTimer;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (!childStarted) process.exit(0);
    // Allow descendants to exit before killing the remaining process group.
    process.on('SIGTERM', () => {});
    try { process.kill(-process.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    killTimer = setTimeout(() => { try { process.kill(-process.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }, 1500);
  };
  process.stdin.on('end', stop);
  process.stdin.on('error', stop);
  process.stdin.once('data', data => {
    if (data[0] !== 1) { stop(); return; }
    childStarted = true;
    const child = spawn(process.env.SHELL || '/bin/sh', ['-c', value], {stdio: ['ignore', 'inherit', 'inherit']});
    child.on('error', error => {
      console.error(error.message);
      process.exit(125);
    });
    child.on('exit', (code, signal) => {
      const settle = () => {
        if (members(String(process.pid))) { setTimeout(settle, stopping ? 25 : 100); return; }
        if (stopping) {
          clearTimeout(killTimer);
          process.exit(code ?? 0);
        }
        if (signal) process.kill(process.pid, signal);
        else process.exit(code ?? 1);
      };
      settle();
    });
  });
  process.stdin.resume();
  const own = identity(process.pid);
  if (!own) throw new Error('Could not identify the command process group');
  process.stdout.write('NEXUS_COMMAND_READY ' + own + '\n');
}
