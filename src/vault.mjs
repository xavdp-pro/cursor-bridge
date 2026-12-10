import fs from 'node:fs';
import net from 'node:net';

/**
 * Queries `funit-vault` over a local Unix Domain Socket (`vault.sock`) for a single secret key.
 * Never logs or returns secret values in error strings.
 */
export function queryVaultSecret(vaultSocketPath, key, { caller = 'bridge-cursor', timeoutMs = 2500 } = {}) {
  return new Promise((resolve) => {
    if (!vaultSocketPath || !fs.existsSync(vaultSocketPath)) {
      resolve({ ok: false, reason: 'vault_socket_missing' });
      return;
    }
    const sock = net.createConnection(vaultSocketPath);
    let buf = '';
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* closed */ }
      resolve(val);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: 'vault_timeout' }), timeoutMs);
    sock.on('error', () => finish({ ok: false, reason: 'vault_connect_error' }));
    sock.on('connect', () => {
      sock.write(`${JSON.stringify({ action: 'get', key, caller })}\n`);
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      try {
        const parsed = JSON.parse(buf.slice(0, nl).trim());
        if (parsed && parsed.status === 'ok' && typeof parsed.value === 'string' && parsed.value.trim()) {
          finish({ ok: true, value: parsed.value.trim() });
        } else {
          finish({ ok: false, reason: parsed?.code || 'not_found' });
        }
      } catch {
        finish({ ok: false, reason: 'invalid_vault_json' });
      }
    });
  });
}

/**
 * Resolves the active Cursor API key from `funit-vault` (`AI_BYOK_CURSOR_API_KEY` taking precedence
 * over `AI_MANAGED_CURSOR_API_KEY` and `CURSOR_API_KEY`) or process environment fallback.
 */
export async function resolveCursorCredential({ vaultSocket, baseEnv = process.env, caller = 'bridge-cursor' } = {}) {
  if (vaultSocket && fs.existsSync(vaultSocket)) {
    const byok = await queryVaultSecret(vaultSocket, 'AI_BYOK_CURSOR_API_KEY', { caller });
    if (byok.ok) return { apiKey: byok.value, source: 'byok', vaultKey: 'AI_BYOK_CURSOR_API_KEY' };

    for (const managedKey of ['AI_MANAGED_CURSOR_API_KEY', 'CURSOR_API_KEY']) {
      const m = await queryVaultSecret(vaultSocket, managedKey, { caller });
      if (m.ok) return { apiKey: m.value, source: 'managed', vaultKey: managedKey };
    }
  }

  const envByok = String(baseEnv.AI_BYOK_CURSOR_API_KEY || '').trim();
  if (envByok) return { apiKey: envByok, source: 'byok', vaultKey: null };

  const envManaged = String(baseEnv.AI_MANAGED_CURSOR_API_KEY || baseEnv.CURSOR_API_KEY || '').trim();
  if (envManaged) return { apiKey: envManaged, source: 'managed', vaultKey: null };

  return { apiKey: null, source: 'none', vaultKey: null };
}
