const isFiniteNum = (x) => typeof x === 'number' && Number.isFinite(x);

const CODEX_KEY_MAP = {
  session: '5h',
  '5h': '5h',
  weekly: 'Weekly',
  spark_session: 'Spark (5h)',
  'spark (5h)': 'Spark (5h)',
  spark_weekly: 'Spark (Weekly)',
  'spark (weekly)': 'Spark (Weekly)',
  review_session: 'Review (5h)',
  'review (5h)': 'Review (5h)',
  review_weekly: 'Review (Weekly)',
  'review (weekly)': 'Review (Weekly)',
};

const AGY_CANONICAL_KEYS = new Set([
  'gemini_session',
  'gemini_weekly',
  'gemini_argon_session',
  'gemini_argon_weekly',
  'claude_gpt_session',
  'claude_gpt_weekly',
]);

export function remainingPercent(q, provider = null) {
  if (!q || typeof q !== 'object') return null;
  if (q.unlimited === true || q.isCreditBalance === true) return null;

  let value = null;
  if (isFiniteNum(q.remainingPercent)) {
    value = q.remainingPercent;
  } else if (isFiniteNum(q.remainingPercentage)) {
    value = q.remainingPercentage;
  } else if (isFiniteNum(q.percentage)) {
    value = q.percentageIsUsed === true ? 100 - q.percentage : q.percentage;
  } else if (isFiniteNum(q.used) && isFiniteNum(q.total) && q.used >= 0 && q.total > 0) {
    value = ((q.total - q.used) / q.total) * 100;
  } else if (provider === 'codex' && isFiniteNum(q.remaining)) {
    value = q.remaining;
  }

  return value === null ? null : Math.round(Math.max(0, Math.min(100, value)));
}

function normalizeQuotaKey(provider, rawKey) {
  const trimmed = String(rawKey ?? '').trim();
  if (!trimmed) return '';
  if (provider === 'codex') {
    const mapped = CODEX_KEY_MAP[trimmed.toLowerCase()];
    if (mapped) return mapped;
  }
  return trimmed;
}

export function normalizeQuotaEntry(connection, raw, sampledAt = Date.now(), rawMapKey = null) {
  if (!raw || typeof raw !== 'object') return null;
  const provider = connection.provider;
  const candidateKey =
    provider === 'codex'
      ? (raw.modelKey ?? rawMapKey ?? raw.name ?? raw.quotaType ?? '')
      : (raw.modelKey ?? rawMapKey ?? raw.name ?? raw.quotaType ?? '');
  const modelKey = normalizeQuotaKey(provider, candidateKey);
  if (!modelKey) return null;

  const pct = remainingPercent(raw, provider);
  const unlimited = raw.unlimited === true;
  const hasNumericValue =
    provider !== 'codex' && isFiniteNum(raw.remaining) && typeof raw.unit === 'string' && raw.unit.length > 0;
  const supported = pct !== null || unlimited || raw.isCreditBalance === true || hasNumericValue;

  const label =
    provider === 'codex'
      ? modelKey
      : String(raw.displayName ?? raw.label ?? raw.name ?? modelKey).trim() || modelKey;

  return {
    connectionId: connection.id,
    provider,
    key: modelKey,
    modelKey,
    label,
    remainingPercent: pct,
    remainingValue: hasNumericValue ? raw.remaining : null,
    unit: typeof raw.unit === 'string' ? raw.unit : null,
    resetAt: raw.resetAt ?? raw.resetsAt ?? raw.expiresAt ?? null,
    recurring: typeof raw.recurring === 'boolean' ? raw.recurring : Boolean(raw.resetAt ?? raw.resetsAt),
    unlimited,
    isCreditBalance: raw.isCreditBalance === true,
    unsupported: !supported,
    sampledAt,
  };
}

function classifyAgyKey(modelKey) {
  const lower = String(modelKey ?? '').toLowerCase();
  if (AGY_CANONICAL_KEYS.has(lower)) return 'canonical';
  if (lower.includes('image') || lower.includes('imagen')) return 'image';
  if (lower.includes('argon')) return 'argon';
  if (lower.includes('gemini')) return 'gemini';
  if (lower.includes('claude') || lower.includes('gpt')) return 'claude';
  return 'other';
}

function minRemainingEntry(entries) {
  let best = null;
  for (const entry of entries) {
    if (entry.remainingPercent === null) continue;
    if (!best || entry.remainingPercent < best.remainingPercent) {
      best = entry;
    }
  }
  return best;
}

function normalizeAntigravityObject(connection, quotasObj, sampledAt) {
  const allEntries = [];
  for (const [mapKey, raw] of Object.entries(quotasObj)) {
    const normalized = normalizeQuotaEntry(connection, raw, sampledAt, mapKey);
    if (normalized) allEntries.push(normalized);
  }

  const canonical = new Map();
  const geminiRaw = [];
  const argonRaw = [];
  const claudeRaw = [];
  const imageRaw = [];
  const otherRaw = [];

  for (const entry of allEntries) {
    const kind = classifyAgyKey(entry.modelKey);
    if (kind === 'canonical') {
      const canonKey = entry.modelKey.toLowerCase();
      if (!canonical.has(canonKey)) canonical.set(canonKey, entry);
    } else if (kind === 'image') {
      imageRaw.push(entry);
    } else if (kind === 'argon') {
      argonRaw.push(entry);
    } else if (kind === 'gemini') {
      geminiRaw.push(entry);
    } else if (kind === 'claude') {
      claudeRaw.push(entry);
    } else {
      otherRaw.push(entry);
    }
  }

  const geminiSession = canonical.get('gemini_session') ?? null;
  const geminiWeekly = canonical.get('gemini_weekly') ?? null;
  const argonSession = canonical.get('gemini_argon_session') ?? null;
  const argonWeekly = canonical.get('gemini_argon_weekly') ?? null;
  const claudeSession = canonical.get('claude_gpt_session') ?? null;
  const claudeWeekly = canonical.get('claude_gpt_weekly') ?? null;

  const rows = [];
  const seen = new Set();
  const pushRow = (row) => {
    if (!row || seen.has(row.modelKey)) return;
    seen.add(row.modelKey);
    rows.push(row);
  };

  for (const key of [
    'gemini_session',
    'gemini_weekly',
    'gemini_argon_session',
    'gemini_argon_weekly',
    'claude_gpt_session',
    'claude_gpt_weekly',
  ]) {
    if (canonical.has(key)) pushRow(canonical.get(key));
  }

  let shownGeminiSession = geminiSession;
  if (!geminiSession && geminiRaw.length > 0) {
    const minGemini = minRemainingEntry(geminiRaw);
    const omit =
      minGemini
      && minGemini.remainingPercent === 0
      && geminiWeekly
      && minGemini.resetAt
      && minGemini.resetAt === geminiWeekly.resetAt;
    if (minGemini && !omit) {
      shownGeminiSession = {
        ...minGemini,
        key: 'gemini_session',
        modelKey: 'gemini_session',
        label: 'Gemini',
      };
      pushRow(shownGeminiSession);
    }
  }

  if (!argonSession && !argonWeekly && argonRaw.length > 0) {
    const minArgon = minRemainingEntry(argonRaw);
    const sameAsGeminiSession =
      minArgon
      && shownGeminiSession
      && minArgon.remainingPercent === shownGeminiSession.remainingPercent
      && minArgon.resetAt === shownGeminiSession.resetAt;
    const sameAsGeminiWeekly =
      minArgon
      && geminiWeekly
      && minArgon.remainingPercent === geminiWeekly.remainingPercent
      && minArgon.resetAt === geminiWeekly.resetAt;
    if (minArgon && !sameAsGeminiSession && !sameAsGeminiWeekly) {
      pushRow({
        ...minArgon,
        key: 'gemini_argon_session',
        modelKey: 'gemini_argon_session',
        label: 'Gemini Argon',
      });
    }
  }

  if (!claudeSession && claudeRaw.length > 0) {
    const minClaude = minRemainingEntry(claudeRaw);
    const omit =
      minClaude
      && minClaude.remainingPercent === 0
      && claudeWeekly
      && minClaude.resetAt
      && minClaude.resetAt === claudeWeekly.resetAt;
    if (minClaude && !omit) {
      pushRow({
        ...minClaude,
        key: 'claude_gpt_session',
        modelKey: 'claude_gpt_session',
        label: 'Claude / GPT',
      });
    }
  }

  for (const img of imageRaw) pushRow(img);

  if (!claudeSession && !claudeWeekly) {
    for (const other of otherRaw) pushRow(other);
  }

  return { rows, unsupported: rows.length === 0 && allEntries.length > 0 };
}

export function normalizeProviderPayload(connection, payload, sampledAt = Date.now()) {
  if (!payload || typeof payload !== 'object') {
    return { rows: [], unsupported: true };
  }

  const provider = connection.provider;

  if (payload.quotas && typeof payload.quotas === 'object' && !Array.isArray(payload.quotas)) {
    if (provider === 'antigravity' || provider === 'agy') {
      return normalizeAntigravityObject(connection, payload.quotas, sampledAt);
    }
    const rows = [];
    const seenKeys = new Set();
    let entryCount = 0;
    for (const [mapKey, raw] of Object.entries(payload.quotas)) {
      if (!raw || typeof raw !== 'object') continue;
      entryCount += 1;
      const normalized = normalizeQuotaEntry(connection, raw, sampledAt, mapKey);
      if (!normalized || seenKeys.has(normalized.modelKey)) continue;
      seenKeys.add(normalized.modelKey);
      rows.push(normalized);
    }
    return { rows, unsupported: rows.length === 0 && entryCount > 0 };
  }

  let rawEntries = null;
  if (Array.isArray(payload.quotas)) {
    rawEntries = payload.quotas;
  } else if (Array.isArray(payload)) {
    rawEntries = payload;
  } else if (provider === 'codex' && (payload.session || payload.weekly)) {
    rawEntries = [];
    if (payload.session && typeof payload.session === 'object') {
      rawEntries.push({ ...payload.session, modelKey: '5h', name: '5h' });
    }
    if (payload.weekly && typeof payload.weekly === 'object') {
      rawEntries.push({ ...payload.weekly, modelKey: 'Weekly', name: 'Weekly' });
    }
  } else if (payload.buckets && Array.isArray(payload.buckets)) {
    rawEntries = payload.buckets;
  }

  if (!Array.isArray(rawEntries)) {
    return { rows: [], unsupported: true };
  }

  const rows = [];
  const seenKeys = new Set();
  for (const item of rawEntries) {
    const normalized = normalizeQuotaEntry(connection, item, sampledAt);
    if (!normalized) continue;
    if (seenKeys.has(normalized.modelKey)) continue;
    seenKeys.add(normalized.modelKey);
    rows.push(normalized);
  }

  return { rows, unsupported: rows.length === 0 && rawEntries.length > 0 };
}

export function visibleRows(connections = [], rows = [], visibility = {}) {
  const active = new Map(
    (connections ?? [])
      .filter((c) => c && c.isActive === true && typeof c.id === 'string')
      .map((c) => [c.id, c.provider]),
  );

  return (rows ?? []).filter((r) => {
    if (!r || !active.has(r.connectionId)) return false;
    if (active.get(r.connectionId) !== r.provider) return false;
    const compareKey = typeof r.modelKey === 'string' && r.modelKey.length > 0 ? r.modelKey : r.key;
    if (typeof compareKey !== 'string' || compareKey.length === 0) return false;
    const hidden = visibility?.[r.provider]?.hidden;
    if (Array.isArray(hidden) && hidden.includes(compareKey)) return false;
    return true;
  });
}

export function quotaTone(percent) {
  if (percent === null || percent === undefined) return 'unknown';
  if (percent <= 0) return 'exhausted';
  if (percent < 30) return 'low';
  if (percent <= 70) return 'warning';
  return 'normal';
}

export function formatRelativeDuration(targetIso, now = Date.now()) {
  if (!targetIso) return null;
  const ms = typeof targetIso === 'number' ? targetIso : Date.parse(targetIso);
  if (!Number.isFinite(ms)) return null;
  const diff = Math.max(0, ms - now);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return '<1m';
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`.replace(' 0m', '');
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`.replace(' 0h', '');
}

export function formatUpdatedAge(fetchedAt, now = Date.now()) {
  if (!isFiniteNum(fetchedAt)) return 'Never';
  const secs = Math.max(0, Math.floor((now - fetchedAt) / 1000));
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}
