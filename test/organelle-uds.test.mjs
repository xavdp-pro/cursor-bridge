import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CursorBridge } from '../src/bridge.mjs';
import { loadConfig } from '../src/config.mjs';
import { createServer } from '../src/server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fake-cursor-agent.mjs');

function udsHttp(socketPath, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request({
      socketPath,
      path: urlPath,
      method,
      headers: payload
        ? { 'content-type': 'application/json', 'content-length': payload.length }
        : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : {} });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('UDS organelle mode: Vault BYOK credential reload, authorized models gate, and headless restrictions', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-uds-organelle-'));
  const vaultSock = path.join(dir, 'vault.sock');
  const bridgeSock = path.join(dir, 'bridge-cursor.sock');
  const vaultSecrets = new Map();

  // Start real UDS Vault responder implementing funit-vault JSON-line get protocol
  const vaultServer = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl).trim());
      if (req.action === 'get' && vaultSecrets.has(req.key)) {
        conn.end(`${JSON.stringify({ status: 'ok', key: req.key, value: vaultSecrets.get(req.key) })}\n`);
      } else {
        conn.end(`${JSON.stringify({ status: 'error', code: 'SECRET_NOT_FOUND' })}\n`);
      }
    });
  });
  await new Promise((r) => vaultServer.listen(vaultSock, r));

  const env = {
    ...process.env,
    FAKE_REQUIRE_API_KEY: '1',
    CURSOR_AGENT_BIN: FAKE,
    CURSOR_BRIDGE_SOCKET: bridgeSock,
    VAULT_SOCKET: vaultSock,
    BRIDGE_MODE: 'headless',
    CURSOR_MODEL: 'gpt-5-codex',
    CURSOR_AUTHORIZED_MODELS: 'gpt-5-codex,claude-4.5-sonnet',
    CURSOR_BRIDGE_HOME: path.join(dir, 'home'),
    CURSOR_BRIDGE_WORKSPACE_ROOT: path.join(dir, 'ws'),
    CURSOR_BRIDGE_KILL_GRACE_MS: '300',
  };
  delete env.CURSOR_API_KEY;

  const config = loadConfig(env);
  assert.equal(config.approveMcps, false, 'headless mode must default approveMcps to false');
  assert.equal(config.bridgeMode, 'headless');

  const bridge = new CursorBridge(config, { env });
  const server = createServer({ bridge, token: 'unused-on-trusted-uds' });
  await new Promise((r) => server.listen(bridgeSock, r));

  t.after(async () => {
    server.close();
    vaultServer.close();
    await bridge.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Before key is in Vault, ready === false and credential_source === 'none'
  const st0 = await udsHttp(bridgeSock, 'GET', '/api/status');
  assert.equal(st0.status, 200);
  assert.equal(st0.body.transport, 'uds');
  assert.equal(st0.body.ready, false);
  assert.equal(st0.body.credential_source, 'none');
  assert.equal(st0.body.capabilities.bindWorkspace, false);

  // 2. Headless mode blocks /api/fs/list and /api/conversations/workspace
  const fsDenied = await udsHttp(bridgeSock, 'GET', '/api/fs/list');
  assert.equal(fsDenied.status, 403);
  assert.equal(fsDenied.body.code, 'HEADLESS_MODE_FORBIDDEN');

  const wsDenied = await udsHttp(bridgeSock, 'POST', '/api/conversations/workspace', {
    conversation: 'vox-call-1',
    workspace: dir,
  });
  assert.equal(wsDenied.status, 403);
  assert.equal(wsDenied.body.code, 'HEADLESS_MODE_FORBIDDEN');

  // 3. Seal BYOK key in Vault and trigger POST /api/credentials/reload
  const secretVal = 'cur_byok_live_secret_99887766';
  vaultSecrets.set('AI_BYOK_CURSOR_API_KEY', secretVal);
  const rel = await udsHttp(bridgeSock, 'POST', '/api/credentials/reload', {});
  assert.equal(rel.status, 200);
  assert.equal(rel.body.ready, true);
  assert.equal(rel.body.credential_source, 'byok');
  assert.equal(JSON.stringify(rel.body).includes(secretVal), false, 'Secret plaintext must never leak in response');

  // 4. Models catalog reflects authorized models & BYOK source
  const models = await udsHttp(bridgeSock, 'GET', '/api/models');
  assert.equal(models.status, 200);
  assert.equal(models.body.ready, true);
  assert.deepEqual(models.body.models.map((m) => m.id), ['gpt-5-codex', 'claude-4.5-sonnet']);

  // 5. Unauthorized model is rejected with 403 MODEL_NOT_AUTHORIZED
  const badModel = await udsHttp(bridgeSock, 'POST', '/api/inject', {
    conversation: 'vox-call-1',
    message: 'scenario:plain',
    model: 'unauthorized-model',
  });
  assert.equal(badModel.status, 403);
  assert.equal(badModel.body.code, 'MODEL_NOT_AUTHORIZED');
});
