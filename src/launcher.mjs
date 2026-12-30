import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { startCdpProxy } = require('./proxy.js');

function log(msg) {
  process.stderr.write(`[cyclade-blood] ${msg}\n`);
}

function isExecutable(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
}

function which(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const d of dirs) {
    if (!d) continue;
    const p = path.join(d, name);
    if (isExecutable(p)) return p;
  }
  return null;
}

export function resolveBloodBinary() {
  if (process.env.BLOOD_BROWSER_BIN) return process.env.BLOOD_BROWSER_BIN;
  const onPath = which('blood-browser');
  if (onPath) return onPath;
  const local = path.join(os.homedir(), '.local', 'bin', 'blood-browser');
  if (isExecutable(local)) return local;
  throw new Error('blood-browser binary not found. Install it (https://github.com/context-dot-dev/blood-browser) or set BLOOD_BROWSER_BIN.');
}

export function resolveCycladeCommand(cdpUrl, userArgs) {
  const mcpArgs = ['mcp', '--cdp-endpoint', cdpUrl, ...userArgs];
  if (process.env.CYCLADE_CLI) {
    return { cmd: process.execPath, args: [process.env.CYCLADE_CLI, ...mcpArgs] };
  }
  const cycladeBin = process.env.CYCLADE_BIN || which('cyclade');
  if (cycladeBin) return { cmd: cycladeBin, args: mcpArgs };
  throw new Error(
    'Cyclade CLI not found. Set CYCLADE_CLI=/path/to/cyclade-cli.mjs (from a cyclade checkout) ' +
    'or install @cyclade/mcp globally (npm i -g @cyclade/mcp) so "cyclade" is on PATH.'
  );
}

function launchBlood(bloodBin, extraEnv) {
  return new Promise((resolve, reject) => {
    const args = ['serve', '--cdp', '--port', '0', '--shared', '--window-size=1280,800'];
    if (process.env.BLOOD_EXTRA_ARGS) args.push(...process.env.BLOOD_EXTRA_ARGS.split(' ').filter(Boolean));
    args.push('about:blank');
    const child = spawn(bloodBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BLOOD_BROWSER_NO_UPDATE_NOTIFIER: '1', ...extraEnv },
    });
    let buf = '';
    let settled = false;
    const onData = (chunk) => {
      const s = chunk.toString('utf8');
      buf += s;
      if (buf.length > 16384) buf = buf.slice(-16384);
      const m = buf.match(/DevTools listening on ws:\/\/(?:127\.0\.0\.1|localhost):(\d+)\//);
      if (m && !settled) {
        settled = true;
        resolve({ child, port: Number(m[1]) });
      }
    };
    child.stdout.on('data', (c) => {
      const s = c.toString('utf8');
      if (!s.includes('DevTools listening on')) process.stderr.write(`[blood-browser] ${s}`);
      onData(c);
    });
    child.stderr.on('data', (c) => {
      const s = c.toString('utf8');
      if (!s.includes('DevTools listening on')) process.stderr.write(`[blood-browser] ${s}`);
      onData(c);
    });
    child.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
    child.on('exit', (code) => {
      if (!settled) { settled = true; reject(new Error(`blood-browser exited before DevTools ready (code ${code})`)); }
      else log(`blood-browser exited (code ${code})`);
    });
    setTimeout(() => {
      if (!settled) { settled = true; reject(new Error('Timed out waiting for blood-browser DevTools endpoint')); }
    }, 15000).unref();
  });
}

export async function main() {
  const userArgs = process.argv.slice(2);
  const bloodBin = resolveBloodBinary();
  const { child: blood, port: bloodPort } = await launchBlood(bloodBin);
  log(`blood-browser CDP on 127.0.0.1:${bloodPort}`);

  const proxy = await startCdpProxy({ upstreamPort: bloodPort });
  log(`CDP compatibility proxy on ${proxy.url}`);

  let cycladeSpec;
  try {
    cycladeSpec = resolveCycladeCommand(proxy.url, userArgs);
  } catch (err) {
    try { blood.kill('SIGTERM'); } catch { /* ignore */ }
    await proxy.close();
    throw err;
  }

  log(`starting Cyclade MCP attached via ${proxy.url}`);
  const cyclade = spawn(cycladeSpec.cmd, cycladeSpec.args, {
    stdio: 'inherit',
    env: process.env,
  });

  let stopping = false;
  const cleanup = async (exitCode) => {
    if (stopping) return;
    stopping = true;
    try { if (cyclade.exitCode === null && cyclade.signalCode === null) cyclade.kill('SIGTERM'); } catch { /* ignore */ }
    try { if (blood.exitCode === null && blood.signalCode === null) blood.kill('SIGTERM'); } catch { /* ignore */ }
    const killTimer = setTimeout(() => {
      try { if (blood.exitCode === null && blood.signalCode === null) blood.kill('SIGKILL'); } catch { /* ignore */ }
      try { if (cyclade.exitCode === null && cyclade.signalCode === null) cyclade.kill('SIGKILL'); } catch { /* ignore */ }
    }, 2500);
    killTimer.unref?.();
    try { await proxy.close(); } catch { /* ignore */ }
    clearTimeout(killTimer);
    process.exit(exitCode);
  };

  process.on('SIGINT', () => { void cleanup(130); });
  process.on('SIGTERM', () => { void cleanup(143); });
  process.on('SIGHUP', () => { void cleanup(129); });
  process.stdin.on('end', () => { void cleanup(0); });
  process.stdin.on('close', () => { void cleanup(0); });

  cyclade.on('exit', (code) => { void cleanup(code ?? 0); });
  cyclade.on('error', (err) => { log(`cyclade spawn error: ${err.message}`); void cleanup(1); });
  blood.on('exit', (code) => {
    if (!stopping) {
      log(`blood-browser died unexpectedly (code ${code}), stopping Cyclade`);
      void cleanup(code || 1);
    }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('launcher.mjs');
if (isMain) {
  main().catch((e) => {
    log(`fatal: ${(e && e.stack) || e}`);
    process.exit(1);
  });
}
