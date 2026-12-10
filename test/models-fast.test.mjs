import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CursorBridge } from '../src/bridge.mjs';
import { loadConfig } from '../src/config.mjs';
import {
  buildModelsCatalog,
  isModelAuthorized,
  parseListModelsOutput,
  resolveCursorCliModel,
} from '../src/models.mjs';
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

test('models.mjs: resolves Composer 2.5 and Grok 4.7 with Fast Mode toggle & --list-models output', () => {
  // 1. Composer 2.5 normal vs fast
  assert.equal(resolveCursorCliModel({ model: 'composer-2.5', fast: false }), 'composer-2.5');
  assert.equal(resolveCursorCliModel({ model: 'composer-2.5', fast: true }), 'composer-2.5-fast');
  assert.equal(resolveCursorCliModel({ model: 'composer-2.5-fast', fast: false }), 'composer-2.5');

  // 2. Grok 4.7 & Muse Wonder normal vs fast & effort (real cursor-agent 2026.12.01 slugs)
  assert.equal(resolveCursorCliModel({ model: 'grok-4.7', fast: false }), 'grok-4.7-high');
  assert.equal(resolveCursorCliModel({ model: 'grok-4.7', fast: true }), 'grok-4.7-high-fast');
  assert.equal(
    resolveCursorCliModel({ model: 'grok-4.7', fast: true, effort: 'medium' }),
    'grok-4.7-medium-fast',
  );
  assert.equal(resolveCursorCliModel({ model: 'muse-wonder-1.0' }), 'muse-wonder-1.0-high');
  assert.equal(resolveCursorCliModel({ model: 'muse-wonder-1.0', effort: 'max' }), 'muse-wonder-1.0-max');

  const sampleList = [
    'Available models',
    '',
    'composer-2.5 - Composer 2.5 (current, default)',
    'composer-2.5-fast - Composer 2.5 Fast',
    'cursor-grok-4.7-medium - Grok 4.7 Medium',
    'cursor-grok-4.7-medium-fast - Grok 4.7 Medium Fast',
    'muse-wonder-1.0-high - Muse Wonder High',
    '',
    'Tip: use --model <id> to switch.',
  ].join('\n');
  const parsed = parseListModelsOutput(sampleList);
  assert.equal(parsed.length, 5);
  assert.equal(
    resolveCursorCliModel({ model: 'grok-4.7', fast: true, effort: 'medium', discoveredModels: parsed }),
    'cursor-grok-4.7-medium-fast',
  );
  assert.equal(
    resolveCursorCliModel({ model: 'grok-4.7', fast: false, effort: 'medium', discoveredModels: parsed }),
    'cursor-grok-4.7-medium',
  );

  // 3. Base family authorization covers both fast=false and fast=true variants + Muse Wonder
  const authList = ['composer-2.5', 'grok-4.7', 'muse-wonder-1.0', 'auto'];
  assert.equal(isModelAuthorized('composer-2.5', authList), true);
  assert.equal(isModelAuthorized('composer-2.5-fast', authList), true);
  assert.equal(isModelAuthorized('grok-4.7-high-fast', authList), true);
  assert.equal(isModelAuthorized('muse-wonder-1.0-high', authList), true);
  assert.equal(isModelAuthorized('unauthorized-x', authList), false);

  const cat = buildModelsCatalog({ authorizedModels: authList, defaultModel: 'composer-2.5', ready: true });
  assert.deepEqual(cat.map((m) => m.id), ['composer-2.5', 'grok-4.7', 'muse-wonder-1.0', 'auto']);
  assert.equal(cat[0].supports_fast, true);
  assert.equal(cat[1].supports_fast, true);
  assert.equal(cat[2].supports_fast, false);
});

test('UDS interactive organelle: injects Composer 2.5 & Grok 4.7 with fast=true/false into cursor-agent argv', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-fast-test-'));
  const bridgeSock = path.join(dir, 'bridge-cursor.sock');
  const argvLog = path.join(dir, 'argv.jsonl');

  const env = {
    ...process.env,
    CURSOR_API_KEY: 'cur_test_fast_key_123456',
    FAKE_ARGV_LOG: argvLog,
    CURSOR_AGENT_BIN: FAKE,
    CURSOR_BRIDGE_SOCKET: bridgeSock,
    BRIDGE_MODE: 'interactive',
    CURSOR_MODEL: 'composer-2.5',
    CURSOR_AUTHORIZED_MODELS: 'composer-2.5,grok-4.7,auto',
    CURSOR_BRIDGE_HOME: path.join(dir, 'home'),
    CURSOR_BRIDGE_WORKSPACE_ROOT: path.join(dir, 'ws'),
    CURSOR_BRIDGE_KILL_GRACE_MS: '200',
  };

  const config = loadConfig(env);
  const bridge = new CursorBridge(config, { env });
  const server = createServer({ bridge, token: 'unused' });
  await new Promise((r) => server.listen(bridgeSock, r));

  t.after(async () => {
    server.close();
    await bridge.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const modRes = await udsHttp(bridgeSock, 'GET', '/api/models');
  assert.equal(modRes.status, 200);
  assert.deepEqual(modRes.body.models.map((m) => m.id), ['composer-2.5', 'grok-4.7', 'auto']);

  // Turn 1: Composer 2.5 with fast=true -> `--model composer-2.5-fast`
  const r1 = await udsHttp(bridgeSock, 'POST', '/api/inject', {
    conversation: 'wiki-vibe-1',
    message: 'scenario:plain Add wiki header',
    model: 'composer-2.5',
    fast: true,
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.model, 'composer-2.5-fast');
  assert.equal(r1.body.fast, true);
  await new Promise((r) => setTimeout(r, 150));

  // Turn 2: Grok 4.7 with fast=false -> `--model grok-4.7-high`
  const r2 = await udsHttp(bridgeSock, 'POST', '/api/inject', {
    conversation: 'wiki-vibe-2',
    message: 'scenario:plain Refactor wiki sidebar',
    model: 'grok-4.7',
    fast: false,
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.model, 'grok-4.7-high');
  assert.equal(r2.body.fast, false);
  await new Promise((r) => setTimeout(r, 150));

  const loggedArgs = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(loggedArgs.length, 2);
  const m1Idx = loggedArgs[0].indexOf('--model');
  assert.equal(loggedArgs[0][m1Idx + 1], 'composer-2.5-fast');
  const m2Idx = loggedArgs[1].indexOf('--model');
  assert.equal(loggedArgs[1][m2Idx + 1], 'grok-4.7-high');
});
