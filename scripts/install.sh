#!/usr/bin/env sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"

if [ -f package-lock.json ]; then
  npm ci --omit=dev
else
  npm install --omit=dev
fi

BIN_DIR="${INSTALL_BIN_DIR:-$HOME/.local/bin}"
mkdir -p "$BIN_DIR"
ln -sf "$ROOT/bin/cyclade-blood-mcp.mjs" "$BIN_DIR/cyclade-blood-mcp"
chmod +x "$ROOT/bin/cyclade-blood-mcp.mjs"

echo "Installed launcher: $BIN_DIR/cyclade-blood-mcp -> $ROOT/bin/cyclade-blood-mcp.mjs"
cat <<EOFMSG

Add this MCP server to your client config (JSON):
{
  "mcpServers": {
    "cyclade-blood": {
      "command": "$BIN_DIR/cyclade-blood-mcp"
    }
  }
}

If "cyclade" is not on your PATH (e.g. Cyclade installed from a git checkout), also set:
  "env": { "CYCLADE_CLI": "/path/to/cyclade/packages/mcp-server/cyclade-cli.mjs" }
EOFMSG
