'use strict';

const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const { makeSnapshotExpression } = require('./dom-snapshot');

const SYNTHETIC_BID_LIMIT = 0x1000_0000; // Blood Browser native ids start at 0x1000_0001
const MAX_WS_PAYLOAD = 256 * 1024 * 1024;

function isSyntheticBid(v) {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 && v < SYNTHETIC_BID_LIMIT;
}

async function startCdpProxy({ upstreamPort, upstreamHost = '127.0.0.1' }) {
  const upstreamHttp = `http://${upstreamHost}:${upstreamPort}`;
  const upstreamWsAuthority = `${upstreamHost}:${upstreamPort}`;
  let mainFrameId = '';

  function rewriteWsUrl(wsUrl, listenPort) {
    try {
      const u = new URL(wsUrl);
      u.host = `127.0.0.1:${listenPort}`;
      return u.toString();
    } catch {
      return wsUrl;
    }
  }

  async function fetchUpstreamJson(pathname, method = 'GET') {
    const res = await fetch(upstreamHttp + pathname, { method });
    const text = await res.text();
    try { return { status: res.status, json: JSON.parse(text) }; } catch { return { status: res.status, text }; }
  }

  let listenPort = 0;

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const p = u.pathname;
      if (p === '/json/version') {
        const r = await fetchUpstreamJson('/json/version');
        if (r.json && typeof r.json === 'object') {
          const body = { ...r.json };
          if (body.webSocketDebuggerUrl) body.webSocketDebuggerUrl = rewriteWsUrl(body.webSocketDebuggerUrl, listenPort);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
          return;
        }
      } else if (p === '/json/list' || p === '/json') {
        let r = await fetchUpstreamJson('/json/list');
        let list = Array.isArray(r.json) ? r.json : [];
        if (!list.some((t) => t && t.type === 'page')) {
          await fetchUpstreamJson('/json/new?about:blank', 'PUT').catch(() => null);
          r = await fetchUpstreamJson('/json/list');
          list = Array.isArray(r.json) ? r.json : [];
        }
        const mapped = list.map((t) => {
          if (!t || typeof t !== 'object') return t;
          const o = { ...t };
          if (o.webSocketDebuggerUrl) o.webSocketDebuggerUrl = rewriteWsUrl(o.webSocketDebuggerUrl, listenPort);
          if (o.devtoolsFrontendUrl) delete o.devtoolsFrontendUrl;
          return o;
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(mapped));
        return;
      } else if (p === '/json/new' || p.startsWith('/json/close/') || p.startsWith('/json/activate/')) {
        const r = await fetch(upstreamHttp + p + u.search, { method: req.method });
        const text = await r.text();
        let body = text;
        try {
          const j = JSON.parse(text);
          if (j && j.webSocketDebuggerUrl) j.webSocketDebuggerUrl = rewriteWsUrl(j.webSocketDebuggerUrl, listenPort);
          body = JSON.stringify(j);
        } catch { /* plain text */ }
        res.writeHead(r.status, { 'Content-Type': 'application/json' });
        res.end(body);
        return;
      }

      // Fallback: proxy to upstream (or minimal HTTP endpoint root).
      const up = await fetch(upstreamHttp + req.url, { method: req.method });
      const buf = Buffer.from(await up.arrayBuffer());
      const headers = {};
      up.headers.forEach((v, k) => { if (k.toLowerCase() !== 'content-length') headers[k] = v; });
      res.writeHead(up.status, headers);
      res.end(buf);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String((e && e.message) || e) }));
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD, perMessageDeflate: false });

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (clientWs) => {
      handleTunnel(clientWs, req).catch(() => {
        try { clientWs.close(); } catch { /* ignore */ }
      });
    });
  });

  async function handleTunnel(clientWs, req) {
    const path = req.url || '/';
    const upstreamWsUrl = `ws://${upstreamWsAuthority}${path.startsWith('/') ? path : '/' + path}`;
    const upstream = new WebSocket(upstreamWsUrl, { maxPayload: MAX_WS_PAYLOAD, perMessageDeflate: false });

    let upstreamOpen = false;
    let closed = false;
    let nextInternalId = 900_000_000;
    const pendingInternal = new Map();
    const releaseAfter = new Map();
    const outQueue = [];

    const closeBoth = () => {
      if (closed) return;
      closed = true;
      for (const [, p] of pendingInternal) {
        clearTimeout(p.timer);
        p.reject(new Error('CDP tunnel closed'));
      }
      pendingInternal.clear();
      try { if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.close(); } catch { /* ignore */ }
      try { if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) clientWs.close(); } catch { /* ignore */ }
    };

    const sendToClient = (objOrStr) => {
      if (closed || clientWs.readyState !== WebSocket.OPEN) return;
      try { clientWs.send(typeof objOrStr === 'string' ? objOrStr : JSON.stringify(objOrStr)); } catch { /* ignore */ }
    };
    const sendToUpstream = (objOrStr) => {
      const raw = typeof objOrStr === 'string' ? objOrStr : JSON.stringify(objOrStr);
      if (upstreamOpen && upstream.readyState === WebSocket.OPEN) {
        try { upstream.send(raw); } catch { /* ignore */ }
      } else {
        outQueue.push(raw);
      }
    };

    const sendInternal = (method, params = {}, sessionId, timeoutMs = 15000) => new Promise((resolve, reject) => {
      const id = ++nextInternalId;
      const timer = setTimeout(() => {
        pendingInternal.delete(id);
        reject(new Error(`${method} internal timeout`));
      }, timeoutMs);
      timer.unref?.();
      pendingInternal.set(id, { resolve, reject, timer });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      sendToUpstream(msg);
    });

    clientWs.on('close', closeBoth);
    clientWs.on('error', closeBoth);
    upstream.on('close', closeBoth);
    upstream.on('error', closeBoth);

    upstream.on('open', () => {
      upstreamOpen = true;
      for (const raw of outQueue.splice(0)) {
        try { upstream.send(raw); } catch { closeBoth(); break; }
      }
    });

    upstream.on('message', (data) => {
      const raw = data.toString();
      let m;
      try { m = JSON.parse(raw); } catch { sendToClient(raw); return; }

      if (m && m.id !== undefined && pendingInternal.has(m.id)) {
        const p = pendingInternal.get(m.id);
        pendingInternal.delete(m.id);
        clearTimeout(p.timer);
        if (m.error) p.reject(new Error(m.error.message || 'CDP error'));
        else p.resolve(m.result);
        return;
      }

      if (m && m.method === 'Page.frameNavigated' && m.params && m.params.frame) {
        if (!m.params.frame.parentId) mainFrameId = m.params.frame.id || mainFrameId;
      }

      // If we attached a temporary objectId to a client command, release it after response.
      if (m && m.id !== undefined) {
        const key = (m.sessionId || '') + ':' + m.id;
        const tmpObj = releaseAfter.get(key);
        if (tmpObj) {
          releaseAfter.delete(key);
          if (!m.result || !m.result.object || m.result.object.objectId !== tmpObj) {
            sendInternal('Runtime.releaseObject', { objectId: tmpObj }, m.sessionId).catch(() => {});
          }
        }
      }
      sendToClient(raw);
    });

    clientWs.on('message', async (data) => {
      if (closed) return;
      const raw = data.toString();
      let msg;
      try { msg = JSON.parse(raw); } catch { sendToUpstream(raw); return; }
      if (!msg || typeof msg.method !== 'string') { sendToUpstream(raw); return; }

      const sid = msg.sessionId || undefined;
      const withSid = (obj) => (sid ? { ...obj, sessionId: sid } : obj);

      try {
        if (msg.method === 'DOMSnapshot.captureSnapshot') {
          const expr = makeSnapshotExpression(msg.params && msg.params.computedStyles);
          const evalParams = { expression: expr, returnByValue: true, awaitPromise: false };
          if (msg.params && msg.params.contextId) evalParams.contextId = msg.params.contextId;
          const res = await sendInternal('Runtime.evaluate', evalParams, sid, 20000);
          const value = res && res.result && res.result.value;
          if (!value || !Array.isArray(value.documents) || !value.documents[0]) {
            const msgText = (res && res.exceptionDetails && (res.exceptionDetails.exception?.description || res.exceptionDetails.text)) || 'DOMSnapshot capture failed';
            sendToClient(withSid({ id: msg.id, error: { code: -32000, message: String(msgText).slice(0, 300) } }));
            return;
          }
          if (mainFrameId && Array.isArray(value.strings)) {
            let idx = value.strings.indexOf(mainFrameId);
            if (idx < 0) { idx = value.strings.length; value.strings.push(mainFrameId); }
            value.documents[0].frameId = idx;
          }
          sendToClient(withSid({ id: msg.id, result: value }));
          return;
        }

        if (msg.method === 'Network.searchInResponseBody') {
          sendToClient(withSid({ id: msg.id, result: { result: [] } }));
          return;
        }

        if (msg.params && isSyntheticBid(msg.params.backendNodeId)) {
          const bid = msg.params.backendNodeId;
          const r = await sendInternal('Runtime.evaluate', {
            expression: `(globalThis.__cydFind ? globalThis.__cydFind(${bid}) : null)`,
            returnByValue: false,
          }, sid, 8000);
          const objectId = r && r.result && r.result.objectId;
          if (!objectId || (r && r.exceptionDetails)) {
            sendToClient(withSid({ id: msg.id, error: { code: -32000, message: 'Could not find node with given id' } }));
            return;
          }
          const nextParams = { ...msg.params, objectId };
          delete nextParams.backendNodeId;
          const key = (sid || '') + ':' + msg.id;
          releaseAfter.set(key, objectId);
          const fwd = { id: msg.id, method: msg.method, params: nextParams };
          if (sid) fwd.sessionId = sid;
          sendToUpstream(fwd);
          return;
        }

        sendToUpstream(raw);
      } catch (e) {
        sendToClient(withSid({ id: msg.id, error: { code: -32000, message: String((e && e.message) || e) } }));
      }
    });
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  listenPort = server.address().port;

  return {
    port: listenPort,
    url: `http://127.0.0.1:${listenPort}`,
    close: () => new Promise((resolve) => {
      for (const ws of wss.clients) { try { ws.terminate(); } catch { /* ignore */ } }
      wss.close(() => {});
      server.close(() => resolve());
      server.closeAllConnections?.();
      resolve();
    }),
  };
}

module.exports = { startCdpProxy };
