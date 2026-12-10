#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, ConfigError } from '../src/config.mjs';
import { CursorBridge } from '../src/bridge.mjs';
import { createServer, ensureToken, SERVICE, VERSION } from '../src/server.mjs';

let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`[${SERVICE}] cannot start: ${err.message}`);
    process.exit(78); // EX_CONFIG
  }
  throw err;
}

const token = ensureToken(config.tokenFile);
const bridge = new CursorBridge(config);
const server = createServer({ bridge, token });

const targetLabel = config.socketPath ? `unix://${config.socketPath}` : `http://${config.bind}:${config.port}`;

server.on('error', (err) => {
  console.error(`[${SERVICE}] listen on ${targetLabel} failed: ${err.message}`);
  process.exit(1);
});

async function onListening() {
  if (config.socketPath) {
    try { fs.chmodSync(config.socketPath, config.socketMode); } catch { /* best-effort */ }
  }
  console.log(`[${SERVICE}] ${VERSION} listening on ${targetLabel} (mode=${config.bridgeMode})`);
  console.log(`[${SERVICE}] model=${config.model} approval=${config.approval} sandbox=${config.sandbox || 'cli-default'} approve_mcps=${config.approveMcps} workspaces=${config.workspaceRoot}`);
  if (config.approval === 'force' && config.sandbox !== 'enabled') {
    console.warn(`[${SERVICE}] WARNING: approval=force without the CLI sandbox.`
      + ' Run this bridge only as a dedicated user or in a container.');
  }
  if (config.vaultSocket) {
    await bridge.reloadCredentials();
  }
  const r = await bridge.readiness({ force: true });
  if (r.ready) console.log(`[${SERVICE}] ready: cursor-agent ${r.cli_version} (source=${bridge.credentialSource})`);
  else console.warn(`[${SERVICE}] not ready: ${r.reasons.join('; ')}`);
}

if (config.socketPath) {
  fs.mkdirSync(path.dirname(config.socketPath), { recursive: true });
  fs.rmSync(config.socketPath, { force: true });
  server.listen(config.socketPath, onListening);
} else {
  server.listen(config.port, config.bind, onListening);
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close();
    server.closeAllConnections?.();
    if (config.socketPath) {
      try { fs.rmSync(config.socketPath, { force: true }); } catch { /* gone */ }
    }
    bridge.shutdown().then(() => process.exit(0));
    setTimeout(() => process.exit(0), config.killGraceMs + 3000).unref();
  });
}
