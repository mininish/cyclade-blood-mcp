# cyclade-blood-mcp

Run **[Cyclade](https://github.com/cyclade-ai/cyclade)**'s AI-native browser engine — **Cyclade-1D perception**, **Retina** physics extraction, **Optical Anti-IPI**, **Commit Gate**, and zero-token **`.webmcp`** replay — on top of **[Blood Browser](https://github.com/context-dot-dev/blood-browser)**, the tiny (~26 MB) browser written from scratch without Chromium.

One MCP server. One browser engine. No Chromium required.

```text
AI client (Claude Code / Codex / Cursor / Agent Zero Lite / ...)
        │  MCP over stdio
        ▼
Cyclade MCP server (cyclade mcp --cdp-endpoint <bridge>)
        │  CDP over WebSocket + HTTP /json/*
        ▼
cyclade-blood CDP bridge  (this repo: src/proxy.js + src/dom-snapshot.js)
        │  CDP over WebSocket + HTTP /json/*
        ▼
Blood Browser (blood-browser serve --cdp --port 0)
```

## Why a bridge is needed

Both projects already speak MCP and CDP, so in principle `cyclade mcp --cdp-endpoint http://127.0.0.1:9222` can attach to `blood-browser serve --cdp`. In practice, Cyclade's Retina perception depends on Chromium's `DOMSnapshot.captureSnapshot`, which Blood Browser does not implement — Cyclade's main capture path fails immediately without it.

`cyclade-blood-mcp` closes that gap without modifying or forking either upstream project:

1. **`DOMSnapshot.captureSnapshot` emulation** (`src/dom-snapshot.js`):
   - Runs a fast in-page collector in Blood Browser via CDP `Runtime.evaluate` and produces the Chrome `DOMSnapshot` shape Cyclade expects: interned `strings` table, `documents` (including same-origin `<iframe>` child documents and `contentDocumentIndex`), flattened open Shadow DOM with `shadowRootType`, pseudo-elements (`::before` / `::after`) with generated text, computed `styles` (exact property order of `KERNEL_COMPUTED_STYLES`), document-space `bounds`, live `inputValue` / `textValue` / `inputChecked` / `optionSelected`, `isClickable`, and document-level scroll/viewport fields.
2. **Synthetic `backendNodeId` → real `objectId` mapping** (`src/proxy.js`):
   - Every captured node gets a synthetic `backendNodeId` below `0x1000_0000`. Blood Browser's native `backendNodeId` values start at `0x1000_0001` (`doc * 0x1000_0000 + ix + 1`), so the two namespaces never collide.
   - Whenever Cyclade sends a node-targeted command (`DOM.resolveNode`, `DOM.getContentQuads`, `DOM.focus`, `DOM.scrollIntoViewIfNeeded`, `DOM.getBoxModel`, `Runtime.callFunctionOn`, …) with a synthetic `backendNodeId`, the bridge resolves it back to the live DOM node inside Blood Browser, forwards the command with Blood Browser's real `objectId`, and cleans up temporary handles after the response.
3. **Discovery & lifecycle conveniences**:
   - Rewrites `/json/version`, `/json/list`, and `/json/new` `webSocketDebuggerUrl`s to point at the bridge.
   - Auto-creates an `about:blank` page target if `/json/list` is empty on attach, so `CycladeBrowser.connectPage` always finds a page.
   - Returns an empty result for `Network.searchInResponseBody` (an optional React scheduler hint probe in Cyclade that already tolerates missing bodies).
   - Everything else — navigation, screenshots, input, network, runtime, targets — passes through unmodified. Cyclade's **Commit Gate** and **Anti-SSRF** stay fully active.

## Requirements

- **Node.js >= 20** (`npm` for installing `ws`).
- **Blood Browser** binary:
  ```sh
  curl -fsSL https://raw.githubusercontent.com/context-dot-dev/blood-browser/main/install.sh | sh
  ```
  (or install `@context-dot-dev/blood-browser` / put `blood-browser` on `PATH`).
- **Cyclade CLI** + downloaded Cyclade-1 ONNX model:
  - Either install globally: `npm i -g @cyclade/mcp && cyclade pull`
  - Or clone [cyclade-ai/cyclade](https://github.com/cyclade-ai/cyclade) (`pnpm install && pnpm build`, or use its prebuilt `packages/mcp-server/cyclade-cli.mjs`) and set `CYCLADE_CLI=/path/to/cyclade/packages/mcp-server/cyclade-cli.mjs`. Make sure the model is pulled (`node /path/to/cyclade-cli.mjs pull`).

## Quickstart

```sh
git clone https://github.com/mininish/cyclade-blood-mcp.git
cd cyclade-blood-mcp
./scripts/install.sh        # installs ws, links ~/.local/bin/cyclade-blood-mcp
```

Then add the server to your MCP client.

**Generic MCP client (`mcpServers` — Claude Desktop, Cursor, etc.):**
```json
{
  "mcpServers": {
    "cyclade-blood": {
      "command": "/home/YOU/.local/bin/cyclade-blood-mcp",
      "args": []
    }
  }
}
```

**Claude Code:**
```sh
claude mcp add cyclade-blood -- ~/.local/bin/cyclade-blood-mcp
```

**Codex (`~/.codex/config.toml`):**
```toml
[mcp_servers.cyclade-blood]
command = "/home/YOU/.local/bin/cyclade-blood-mcp"
args = []
```

**Agent Zero Lite (`config.json`):**
```json
{
  "mcp": {
    "servers": {
      "cyclade-blood": {
        "command": "/home/YOU/.local/bin/cyclade-blood-mcp",
        "args": []
      }
    }
  }
}
```
After editing A0 Lite's `config.json`, run `$A0LITE reload` (or restart A0 Lite) to pick up the new server.

If `cyclade` is not on `PATH`, add an `env` block to the server entry:
```json
"env": {
  "CYCLADE_CLI": "/path/to/cyclade/packages/mcp-server/cyclade-cli.mjs",
  "BLOOD_BROWSER_BIN": "/home/YOU/.local/bin/blood-browser"
}
```

All CLI arguments after the executable are forwarded directly to `cyclade mcp`, e.g.:
```sh
cyclade-blood-mcp --allow-private-origins 198.18.0.0/15
cyclade-blood-mcp --allow-localhost --locale en-US
```

## Environment variables

| Variable | Purpose |
| --- | --- |
| `BLOOD_BROWSER_BIN` | Path to the `blood-browser` binary (default: `blood-browser` on `PATH`, else `~/.local/bin/blood-browser`). |
| `CYCLADE_CLI` | Path to Cyclade's `cyclade-cli.mjs` (runs `node $CYCLADE_CLI mcp ...`). Highest priority. |
| `CYCLADE_BIN` | Path to the `cyclade` executable (default: `cyclade` on `PATH`). |
| `BLOOD_EXTRA_ARGS` | Extra space-separated flags appended to `blood-browser serve --cdp` (e.g. `--proxy-server=http://127.0.0.1:7890`). |

> **Using an HTTP/SOCKS proxy?** Configure both sides — Cyclade's `--proxy` controls Cyclade's own network checks, while Blood Browser only proxies page traffic when given `--proxy-server`:
> ```json
> {
>   "command": "/path/to/cyclade-blood-mcp",
>   "args": ["--proxy", "http://127.0.0.1:23931"],
>   "env": { "BLOOD_EXTRA_ARGS": "--proxy-server=http://127.0.0.1:23931" }
> }
> ```

> **VPN fake-IP DNS (e.g. Amnezia `198.18.0.0/15`) and Anti-SSRF:** Cyclade classifies `198.18.0.0/15` as intranet. Navigating `about:blank -> target` works when `target` matches `--allow-private-origins 198.18.0.0/15`, but navigating from an already-open *public-IP* page straight to such a target is refused as a `public-to-private intranet pivot` (by design). Start from a fresh tab (`about:blank`) instead of weakening Anti-SSRF. Also note Blood Browser's open User-Agent gets HTTP 403 on bot-protected sites like Reddit — use a full Chromium or anti-detect browser there.

Every MCP server process spawns its **own private Blood Browser** on an ephemeral loopback port (`--port 0`) and an **ephemeral CDP bridge port**, so multiple sessions can run side by side without port collisions or shared state. When the MCP client disconnects (stdin EOF / SIGTERM), the bridge tears down Cyclade and Blood Browser.

## Testing

With `CYCLADE_CLI` (or `cyclade` on `PATH`) and `blood-browser` available:

```sh
npm test
```

The end-to-end test starts a local fixture HTTP server and drives the real MCP stdio server through `initialize` → `tools/list` → `goto` → `observe` → `type` → `click` → `observe`, verifying that a click handler executed inside Blood Browser is seen by Cyclade.

## Limitations & security notes

- **Blood Browser is not Chromium.** It uses its own JS/CSS engine, is still early software, and:
  - does **not** play audio/video (including Reddit `v.redd.it` embeds),
  - does **not** hide its User-Agent (`blood-browser` is visible — bot-protected sites may block it, and it is not an anti-fingerprint browser),
  - can misrender very heavy or non-standard web apps. For strict Chromium rendering, use Cyclade on Chrome/Chromium; for anti-detection, use an anti-detect browser.
- **Security posture:** Cyclade's Commit Gate and Anti-SSRF run normally on top of Blood Browser. Keep Commit Gate enabled (do not pass `--allow-commit` by default) — when a tool returns `COMMIT_GATE_BLOCKED`, ask the user instead of bypassing it. Blood Browser itself hasn't had a full security audit; don't load untrusted hostile pages on machines holding sensitive secrets.
- Cross-origin iframes rendered by Blood Browser inside the same process are captured when reachable via `contentDocument`; OOPIF session targets depend on Blood Browser's CDP target exposure. Very large pages cap snapshot collection at 24k nodes.

## Credits & license

Bridge code is **MIT** licensed (see `LICENSE`). It is an independent integration layer and contains no code from Cyclade or Blood Browser:

- **[Cyclade](https://github.com/cyclade-ai/cyclade)** by Cyclade AI — Apache-2.0.
- **[Blood Browser](https://github.com/context-dot-dev/blood-browser)** by Context.dev — MIT.
- WebSocket transport uses [`ws`](https://github.com/websockets/ws) (MIT), installed from npm via `package.json`.
