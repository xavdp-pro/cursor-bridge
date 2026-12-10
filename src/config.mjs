import os from 'node:os';
import path from 'node:path';

export const APPROVAL_MODES = ['config', 'force'];
export const SANDBOX_MODES = ['', 'enabled', 'disabled'];
export const BRIDGE_MODES = ['interactive', 'headless'];

function expandHome(p) {
  if (!p) return p;
  return p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

function intEnv(env, name, fallback) {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new ConfigError(`${name} must be a non-negative integer, got "${raw}"`);
  return n;
}

function boolEnv(env, name, whenEmpty = false) {
  const raw = (env[name] ?? '').trim();
  if (raw === '') return whenEmpty;
  if (raw === '0' || raw === 'false') return false;
  if (raw === '1' || raw === 'true') return true;
  throw new ConfigError(`${name} must be 1 or 0, got "${raw}"`);
}

export class ConfigError extends Error {}

// The prompt is passed as one argv element; Linux refuses a single argument
// longer than MAX_ARG_STRLEN (131072 bytes, terminating NUL included) with E2BIG.
export const PROMPT_BYTES_CEILING = 131_071;

/**
 * Reads the whole configuration from the environment. Anything missing or
 * malformed is refused here, with the name of the variable to fix, rather
 * than discovered later in the middle of a run.
 */
export function loadConfig(env = process.env) {
  const home = path.resolve(expandHome(env.CURSOR_BRIDGE_HOME || '~/.config/cursor-bridge'));
  const workspaceRoot = path.resolve(expandHome(env.CURSOR_BRIDGE_WORKSPACE_ROOT || '~/cursor-bridge-ws'));
  const allowedRoots = (env.CURSOR_BRIDGE_ALLOWED_ROOTS || '')
    .split(':')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => path.resolve(expandHome(p)));

  const approval = (env.CURSOR_BRIDGE_APPROVAL || 'config').trim();
  if (!APPROVAL_MODES.includes(approval)) {
    throw new ConfigError(`CURSOR_BRIDGE_APPROVAL must be one of ${APPROVAL_MODES.join(', ')}, got "${approval}"`);
  }
  const sandbox = (env.CURSOR_BRIDGE_SANDBOX || '').trim();
  if (!SANDBOX_MODES.includes(sandbox)) {
    throw new ConfigError(`CURSOR_BRIDGE_SANDBOX must be empty, enabled or disabled, got "${sandbox}"`);
  }

  // Operator decision: the helm-v2 web interface drives this bridge with
  // nobody in front of the CLI, so `force` runs without the CLI sandbox and
  // MCP servers start without approval. This is how the bridge must run for
  // helm-v2 web; anything stricter leaves tool and MCP prompts unanswered and
  // the web chat cannot work. The cost is stated at startup (a warning) and in
  // the README: whoever can send a message runs commands as this OS user, so
  // run the bridge as a dedicated user or in a container holding nothing else.
  // Kept for backward compatibility with deployments that set it; no longer
  // required.
  const allowUnsandboxedForce = boolEnv(env, 'CURSOR_BRIDGE_ALLOW_UNSANDBOXED_FORCE');

  const maxPromptBytes = intEnv(env, 'CURSOR_BRIDGE_MAX_PROMPT_BYTES', 100_000);
  if (maxPromptBytes > PROMPT_BYTES_CEILING) {
    throw new ConfigError(`CURSOR_BRIDGE_MAX_PROMPT_BYTES must be at most ${PROMPT_BYTES_CEILING}: `
      + `the prompt is one command-line argument and Linux refuses longer ones, got "${maxPromptBytes}"`);
  }

  const socketPathRaw = (env.CURSOR_BRIDGE_SOCKET || env.BRIDGE_SOCKET || '').trim();
  const socketPath = socketPathRaw ? path.resolve(expandHome(socketPathRaw)) : null;
  const socketModeRaw = (env.CURSOR_BRIDGE_SOCKET_MODE || '0660').trim().replace(/^0o/i, '');
  const socketMode = Number.parseInt(socketModeRaw, 8);
  if (!Number.isInteger(socketMode) || socketMode <= 0 || socketMode > 0o666) {
    throw new ConfigError(`CURSOR_BRIDGE_SOCKET_MODE must be an octal mode between 0600 and 0666, got "${env.CURSOR_BRIDGE_SOCKET_MODE}"`);
  }

  const bridgeMode = (env.BRIDGE_MODE || env.CURSOR_BRIDGE_MODE || 'interactive').trim();
  if (!BRIDGE_MODES.includes(bridgeMode)) {
    throw new ConfigError(`BRIDGE_MODE must be one of ${BRIDGE_MODES.join(', ')}, got "${bridgeMode}"`);
  }

  // No default model on legacy TCP deployments unless running as a UDS organelle.
  const model = (env.CURSOR_MODEL || (socketPath ? 'composer-2.5' : '')).trim();
  if (!model) {
    throw new ConfigError('CURSOR_MODEL is not set. Pick one from `cursor-agent models` on this host and set it.');
  }

  const authorizedModelsRaw = (env.CURSOR_AUTHORIZED_MODELS || env.BRIDGE_AUTHORIZED_MODELS || '').trim();
  const defaultOrganelleModels = socketPath ? ['composer-2.5', 'grok-4.7', 'muse-wonder-1.0', 'auto'] : [model];
  const authorizedModels = authorizedModelsRaw
    ? [...new Set(authorizedModelsRaw.split(',').map((m) => m.trim()).filter(Boolean))]
    : [...new Set([model, ...defaultOrganelleModels])];
  if (!authorizedModels.includes(model)) authorizedModels.unshift(model);

  const vaultSocketRaw = (env.VAULT_SOCKET || '').trim();
  const vaultSocket = vaultSocketRaw ? path.resolve(expandHome(vaultSocketRaw)) : null;

  return {
    port: intEnv(env, 'CURSOR_BRIDGE_PORT', 4310),
    bind: (env.CURSOR_BRIDGE_BIND || '127.0.0.1').trim(),
    socketPath,
    socketMode,
    bridgeMode,
    vaultSocket,
    udsTrustPeer: boolEnv(env, 'CURSOR_BRIDGE_UDS_TRUST_PEER', Boolean(socketPath)),
    authorizedModels,
    enforceAuthorizedModels: Boolean(authorizedModelsRaw),
    home,
    tokenFile: path.resolve(expandHome(env.CURSOR_BRIDGE_TOKEN_FILE || path.join(home, 'token'))),
    sessionsFile: path.join(home, 'sessions.json'),
    agentBin: (env.CURSOR_AGENT_BIN || 'cursor-agent').trim(),
    model,
    workspaceRoot,
    allowedRoots: allowedRoots.length ? allowedRoots : [workspaceRoot],
    approval,
    sandbox,
    allowUnsandboxedForce,
    // In headless mode (domain cells like VOX/CRM), MCP auto-approval defaults to false unless explicitly enabled.
    approveMcps: boolEnv(env, 'CURSOR_BRIDGE_APPROVE_MCPS', bridgeMode !== 'headless'),
    runTimeoutMs: intEnv(env, 'CURSOR_BRIDGE_RUN_TIMEOUT_MS', 30 * 60 * 1000),
    maxPromptBytes,
    maxUploadBytes: intEnv(env, 'CURSOR_BRIDGE_MAX_UPLOAD_BYTES', 8 * 1024 * 1024),
    killGraceMs: intEnv(env, 'CURSOR_BRIDGE_KILL_GRACE_MS', 5000),
    readinessTtlMs: intEnv(env, 'CURSOR_BRIDGE_READINESS_TTL_MS', 60_000),
  };
}
