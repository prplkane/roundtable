// The version is written once, in package.json. The board footer, diagnostics and the Codex
// app-server handshake read it from here, so a release bumps one field and no copy goes stale.
import { readFileSync } from 'node:fs';

const readVersion = () => JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export const VERSION = readVersion();

// Read again only on a mismatch. A long-lived host can keep an old module graph
// after a global upgrade, even when the board already runs the installed version.
export function clientReloadHint() {
  try {
    const installed = readVersion();
    if (installed && installed !== VERSION) return `This Roundtable connection loaded ${VERSION}. Version ${installed} is now installed. Reconnect the Roundtable MCP server in your host or open a new Codex chat, then retry.`;
  } catch { /* The package may be mid-install. Keep the normal version check. */ }
  return '';
}
