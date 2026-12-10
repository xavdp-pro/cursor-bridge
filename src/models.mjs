/**
 * Curated & dynamically-resolved Cursor CLI model catalog for SHAPER Helm (`v2.2.0`).
 *
 * Supports:
 *   - First-class `Composer 2.5` (`composer-2.5` / `composer-2.5-fast`) with `Fast Mode` toggle.
 *   - First-class `Grok 4.7` (`grok-4.7`) with `Fast Mode` toggle (`[fast=true]` / `[fast=false]` or
 *     server-advertised `-fast` slug from `cursor-agent --list-models`) and optional `effort`.
 *   - Live reconciliation against `cursor-agent --list-models` output once `CURSOR_API_KEY` is sealed.
 */

export const CURATED_MODEL_FAMILIES = [
  {
    id: 'composer-2.5',
    label: 'Composer 2.5',
    vendor: 'Cursor',
    supportsFast: true,
    defaultFast: false,
    efforts: ['full'],
    aliases: ['composer-2.5', 'composer-2.5-fast', 'composer-2', 'composer-2-fast'],
  },
  {
    id: 'grok-4.7',
    label: 'Grok 4.7',
    vendor: 'xAI',
    supportsFast: true,
    defaultFast: false,
    efforts: ['low', 'medium', 'high', 'xhigh'],
    aliases: ['grok-4.7', 'grok-4.7-fast', 'cursor-grok-4.7'],
  },
  {
    id: 'muse-wonder-1.0',
    label: 'Muse Wonder',
    vendor: 'Meta',
    supportsFast: false,
    defaultFast: false,
    efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    aliases: ['muse-wonder-1.0', 'muse-wonder'],
  },
  {
    id: 'auto',
    label: 'Cursor Auto',
    vendor: 'Cursor',
    supportsFast: false,
    defaultFast: false,
    efforts: ['full'],
    aliases: ['auto', 'default'],
  },
];

/** Extracts the base model family slug before `[...]` bracket parameters or `-fast` suffix. */
export function extractBaseModelFamily(rawModelId) {
  const raw = String(rawModelId || '').trim();
  if (!raw) return '';
  const noBracket = raw.replace(/\[.*\]$/, '');
  if (noBracket === 'composer-2.5-fast' || noBracket === 'composer-2' || noBracket === 'composer-2-fast') {
    return 'composer-2.5';
  }
  if (
    noBracket === 'grok-4.7-fast'
    || /^(?:cursor-)?grok-4\.7(?:-(?:low|medium|high|xhigh))?(?:-fast)?$/.test(noBracket)
  ) {
    return 'grok-4.7';
  }
  if (
    noBracket === 'muse-wonder'
    || /^muse-wonder-1\.0(?:-(?:minimal|low|medium|high|xhigh|max))?$/.test(noBracket)
  ) {
    return 'muse-wonder-1.0';
  }
  return noBracket;
}

/** Parses `cursor-agent --list-models` plain-text output into `[{ id, label }]`. */
export function parseListModelsOutput(stdout) {
  const lines = String(stdout || '')
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .split(/\r?\n/);
  const out = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^available models$/i.test(line) || /^tip:/i.test(line)) continue;
    // Format from cursor-agent: `<displayModelId> - <displayName> (current, default)`
    const cleaned = line.replace(/\s+\((?:current|default|current,\s*default|default,\s*current)\)\s*$/i, '');
    const m = cleaned.match(/^([A-Za-z0-9][A-Za-z0-9._:-]*)(?:\s+-\s+(.+))?$/);
    if (!m) continue;
    out.push({
      id: m[1],
      label: (m[2] || m[1]).trim(),
    });
  }
  return out;
}

/** Checks whether a requested model (or its base family) is permitted by `authorizedModels`. */
export function isModelAuthorized(requestedModel, authorizedModels = []) {
  if (!Array.isArray(authorizedModels) || authorizedModels.length === 0) return true;
  if (authorizedModels.includes('*')) return true;
  const raw = String(requestedModel || '').trim();
  const base = extractBaseModelFamily(raw);
  const noBracket = raw.replace(/\[.*\]$/, '');
  return authorizedModels.includes(raw)
    || authorizedModels.includes(noBracket)
    || authorizedModels.includes(base);
}

/** Merges or replaces key=value overrides inside `model[k1=v1,k2=v2]` bracket syntax. */
function formatBracketModel(baseId, paramsObj) {
  const entries = Object.entries(paramsObj).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (!entries.length) return baseId;
  return `${baseId}[${entries.map(([k, v]) => `${k}=${v}`).join(',')}]`;
}

function parseExistingBracket(rawModel) {
  const m = String(rawModel || '').trim().match(/^([^[\]]+)\[([^\]]*)\]$/);
  if (!m) return { base: String(rawModel || '').trim(), params: {} };
  const params = {};
  for (const part of m[2].split(',')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      params[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
  }
  return { base: m[1].trim(), params };
}

/**
 * Resolves `{ model, fast, effort }` into the concrete `--model <slug>` accepted by `cursor-agent`.
 */
export function resolveCursorCliModel({
  model = 'composer-2.5',
  fast = undefined,
  effort = undefined,
  discoveredModels = [],
} = {}) {
  const raw = String(model || '').trim() || 'composer-2.5';
  const { base, params } = parseExistingBracket(raw);
  const discoveredIds = new Set((discoveredModels || []).map((d) => (typeof d === 'string' ? d : d.id)));
  const cleanEffort = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(effort || '').toLowerCase())
    ? String(effort).toLowerCase()
    : (params.effort || '');

  // 1. Composer 2.5 (`composer-2.5` / `composer-2.5-fast` confirmed native in cursor-agent 2026.12.01)
  if (base === 'composer-2.5' || base === 'composer-2.5-fast' || base === 'composer-2' || base === 'composer-2-fast') {
    const wantFast = typeof fast === 'boolean'
      ? fast
      : (base.endsWith('-fast') || params.fast === 'true');
    if (wantFast) {
      if (discoveredIds.size > 0 && !discoveredIds.has('composer-2.5-fast') && discoveredIds.has('composer-2.5')) {
        return formatBracketModel('composer-2.5', { ...params, fast: 'true' });
      }
      return 'composer-2.5-fast';
    }
    return 'composer-2.5';
  }

  // 2. Grok 4.7 (`grok-4.7-<effort>` / `grok-4.7-<effort>-fast` confirmed native in cursor-agent 2026.12.01)
  if (
    base === 'grok-4.7'
    || base === 'grok-4.7-fast'
    || /^(?:cursor-)?grok-4\.7(?:-(?:low|medium|high|xhigh))?(?:-fast)?$/.test(base)
  ) {
    const wantFast = typeof fast === 'boolean'
      ? fast
      : (base.endsWith('-fast') || params.fast === 'true');
    const grokEffort = ['low', 'medium', 'high', 'xhigh'].includes(cleanEffort) ? cleanEffort : 'high';

    if (discoveredIds.size > 0) {
      const candidates = wantFast
        ? [`grok-4.7-${grokEffort}-fast`, `cursor-grok-4.7-${grokEffort}-fast`, 'grok-4.7-fast']
        : [`grok-4.7-${grokEffort}`, `cursor-grok-4.7-${grokEffort}`, 'grok-4.7'];
      for (const cand of candidates) {
        if (discoveredIds.has(cand)) {
          if (cand === 'grok-4.7' && (wantFast || cleanEffort)) {
            return formatBracketModel('grok-4.7', {
              ...params,
              ...(cleanEffort ? { effort: cleanEffort } : {}),
              fast: wantFast ? 'true' : 'false',
            });
          }
          return cand;
        }
      }
      const anyGrok47 = [...discoveredIds].find((id) => /grok-4\.7/i.test(id) && (wantFast ? /fast/i.test(id) : !/fast/i.test(id)))
        || [...discoveredIds].find((id) => /grok-4\.7/i.test(id));
      if (anyGrok47) return anyGrok47;
    }

    return wantFast ? `grok-4.7-${grokEffort}-fast` : `grok-4.7-${grokEffort}`;
  }

  // 3. Meta Muse Wonder (`muse-wonder-1.0-<effort>` confirmed native in cursor-agent 2026.12.01)
  if (
    base === 'muse-wonder-1.0'
    || base === 'muse-wonder'
    || /^muse-wonder-1\.0-(?:minimal|low|medium|high|xhigh|max)$/.test(base)
  ) {
    const explicitMatch = base.match(/^muse-wonder-1\.0-(minimal|low|medium|high|xhigh|max)$/);
    const wonderEffort = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(cleanEffort)
      ? cleanEffort
      : (explicitMatch ? explicitMatch[1] : 'high');
    const slug = `muse-wonder-1.0-${wonderEffort}`;
    if (discoveredIds.size > 0 && !discoveredIds.has(slug) && discoveredIds.has('muse-wonder-1.0')) {
      return formatBracketModel('muse-wonder-1.0', { ...params, effort: wonderEffort });
    }
    return slug;
  }

  // 4. Generic parameterized models (`claude-opus-4-8`, `gpt-5`, etc.)
  const nextParams = { ...params };
  if (cleanEffort) nextParams.effort = cleanEffort;
  if (typeof fast === 'boolean' && base !== 'auto' && base !== 'default') {
    nextParams.fast = fast ? 'true' : 'false';
  }
  return formatBracketModel(base, nextParams);
}

/** Builds the public `/api/models` catalog combining authorized families + live discovered models. */
export function buildModelsCatalog({
  authorizedModels = [],
  defaultModel = 'composer-2.5',
  credentialSource = 'none',
  ready = false,
  discoveredModels = [],
  service = 'cursor-bridge',
} = {}) {
  const out = [];
  const seen = new Set();

  for (const fam of CURATED_MODEL_FAMILIES) {
    if (authorizedModels.length && !isModelAuthorized(fam.id, authorizedModels)) continue;
    seen.add(fam.id);
    out.push({
      id: fam.id,
      bridge: service,
      label: `Cursor · ${fam.label}`,
      short_label: fam.label,
      vendor: fam.vendor,
      supports_fast: fam.supportsFast,
      default_fast: fam.defaultFast,
      efforts: fam.efforts,
      default: extractBaseModelFamily(defaultModel) === fam.id,
      credential_source: credentialSource,
      ready,
      resolved_normal: resolveCursorCliModel({ model: fam.id, fast: false, discoveredModels }),
      resolved_fast: fam.supportsFast
        ? resolveCursorCliModel({ model: fam.id, fast: true, discoveredModels })
        : null,
    });
  }

  for (const rawId of authorizedModels) {
    const base = extractBaseModelFamily(rawId);
    if (!base || seen.has(base) || seen.has(rawId)) continue;
    seen.add(rawId);
    out.push({
      id: rawId,
      bridge: service,
      label: `Cursor · ${rawId}`,
      short_label: rawId,
      supports_fast: rawId !== 'auto' && rawId !== 'default',
      default_fast: false,
      efforts: ['full'],
      default: defaultModel === rawId,
      credential_source: credentialSource,
      ready,
    });
  }

  for (const disc of discoveredModels) {
    const base = extractBaseModelFamily(disc.id);
    if (!disc.id || seen.has(disc.id) || seen.has(base)) continue;
    if (authorizedModels.length && !authorizedModels.includes('*') && !isModelAuthorized(disc.id, authorizedModels)) {
      continue;
    }
    seen.add(disc.id);
    out.push({
      id: disc.id,
      bridge: service,
      label: `Cursor · ${disc.label || disc.id}`,
      short_label: disc.label || disc.id,
      supports_fast: true,
      default_fast: false,
      efforts: ['full'],
      default: defaultModel === disc.id,
      credential_source: credentialSource,
      ready,
      discovered: true,
    });
  }

  return out;
}
