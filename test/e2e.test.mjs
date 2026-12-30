import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'cyclade-blood-mcp.mjs');

function startFixtureServer() {
  const html = `<!doctype html><html><head><title>BloodBridge Fixture</title></head>
  <body style="font-family:sans-serif;padding:24px">
    <h1>Demo Form</h1>
    <label for="name">Your name</label>
    <input id="name" type="text" placeholder="Enter name" style="display:block;margin:10px 0;padding:6px" />
    <button id="btn" style="padding:10px 16px" onclick="document.getElementById('out').textContent='Hello, '+(document.getElementById('name').value||'nobody')">Show hint</button>
    <p id="out">Press the button</p>
    <a href="#next" id="lnk">Go to section</a>
  </body></html>`;
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function createMcpClient(extraArgs = []) {
  const child = spawn(process.execPath, [BIN, '--allow-localhost', ...extraArgs], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  });
  let buf = '';
  let nextId = 0;
  const pending = new Map();
  const stderrChunks = [];

  child.stderr.on('data', (d) => {
    stderrChunks.push(d.toString());
    if (stderrChunks.length > 40) stderrChunks.shift();
  });

  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    }
  });

  const send = (method, params = {}, timeoutMs = 45000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}\nStderr:\n${stderrChunks.join('')}`));
      }
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const notify = (method, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  };
  const callTool = (name, args = {}) => send('tools/call', { name, arguments: args });
  const textOf = (r) => (r?.result?.content || []).map((c) => c.text || '').join('\n');

  async function close() {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    await new Promise((r) => {
      const t = setTimeout(r, 4000);
      t.unref?.();
      child.once('exit', () => { clearTimeout(t); r(); });
    });
  }

  return { child, send, notify, callTool, textOf, close };
}

test('Cyclade drives Blood Browser: goto, observe, type and click over CDP bridge', { timeout: 120000 }, async (t) => {
  const srv = await startFixtureServer();
  const url = `http://127.0.0.1:${srv.address().port}/`;
  t.after(() => srv.close());

  const client = createMcpClient();
  t.after(() => client.close());

  const init = await client.send('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'cyclade-blood-e2e', version: '1.0' },
  });
  assert.ok(init.result?.serverInfo, 'MCP initialize returned serverInfo');
  client.notify('notifications/initialized');

  const tools = await client.send('tools/list');
  const names = new Set((tools.result?.tools || []).map((x) => x.name));
  for (const required of ['goto', 'observe', 'click', 'type']) {
    assert.ok(names.has(required), `tool "${required}" is exposed`);
  }

  const g = await client.callTool('goto', { url });
  assert.equal(g.result?.isError, false, client.textOf(g));
  assert.match(client.textOf(g), /Demo Form/);

  const o = await client.callTool('observe');
  const ot = client.textOf(o);
  assert.equal(o.result?.isError, false, ot);

  const inputLine = ot.split('\n').find((l) => /Enter name|Your name/.test(l) && /@\d+/.test(l));
  const btnLine = ot.split('\n').find((l) => /btn "Show hint"/.test(l));
  assert.ok(inputLine, `input handle found in:\n${ot}`);
  assert.ok(btnLine, `button handle found in:\n${ot}`);

  const inputId = inputLine.match(/@(\d+)/)[1];
  const btnId = btnLine.match(/@(\d+)/)[1];

  const typed = await client.callTool('type', { target: `@${inputId}`, text: 'Alice' });
  assert.equal(typed.result?.isError, false, client.textOf(typed));

  const clicked = await client.callTool('click', { target: `@${btnId}` });
  assert.equal(clicked.result?.isError, false, client.textOf(clicked));

  const after = await client.callTool('observe');
  assert.match(client.textOf(after), /Hello, Alice/, 'click handler ran in Blood Browser and DOM change is visible to Cyclade');
});
