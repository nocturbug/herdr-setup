import { normalizeProviderPayload, visibleRows } from './model.js';
import { normalizeApiPath, normalizeBaseUrl, validateApiToken } from './config.js';

const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const DEFAULT_USAGE_INTERVAL_MS = 60_000;
const CLAUDE_USAGE_INTERVAL_MS = 600_000;
const MAX_USAGE_CONCURRENCY = 2;

const SETTINGS_PATH = '/api/settings';
const PROVIDERS_PATH_RE = /^\/api\/providers\/client\?page=\d+&pageSize=\d+&accountStatus=active&sort=priority$/;
const USAGE_PATH_RE = /^\/api\/usage\/[A-Za-z0-9._~%-]+$/;

function minUsageIntervalMs(provider) {
  const key = String(provider ?? '').toLowerCase();
  return key === 'claude' || key === 'anthropic' ? CLAUDE_USAGE_INTERVAL_MS : DEFAULT_USAGE_INTERVAL_MS;
}

function validateVisibility(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Missing or invalid 9Router quotaVisibility metadata');
  }
  const clean = {};
  for (const [provider, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid quotaVisibility entry for ${provider}`);
    }
    if (entry.hidden !== undefined && !Array.isArray(entry.hidden)) {
      throw new Error(`Invalid quotaVisibility.hidden list for ${provider}`);
    }
    const hidden = (entry.hidden ?? []).map((k) => {
      if (typeof k !== 'string') {
        throw new Error(`Invalid quotaVisibility key for ${provider}`);
      }
      return k.trim();
    }).filter((k) => k.length > 0);
    clean[provider] = { hidden };
  }
  return clean;
}

export function assertSafeApiPath(path) {
  if (typeof path !== 'string' || path.includes('..') || /([?&])force=/i.test(path)) {
    throw new Error(`Prohibited router API path: ${String(path)}`);
  }
  if (path === SETTINGS_PATH || PROVIDERS_PATH_RE.test(path)) {
    return;
  }
  if (USAGE_PATH_RE.test(path)) {
    const id = path.slice('/api/usage/'.length);
    if (id === '.' || id === '..' || /%(?:2e|2f|5c)/i.test(id)) {
      throw new Error(`Prohibited usage connection id path: ${path}`);
    }
    return;
  }
  throw new Error(`Disallowed router API path: ${path}`);
}

async function fetchActiveConnections(get) {
  const seen = new Set();
  const connections = [];
  let page = 1;
  let totalPages = 1;

  while (page <= totalPages) {
    if (page > MAX_PAGES) throw new Error('Exceeded maximum 9Router provider pagination limit');
    const path = `/api/providers/client?page=${page}&pageSize=${PAGE_SIZE}&accountStatus=active&sort=priority`;
    assertSafeApiPath(path);
    const data = await get(path);
    if (!data || typeof data !== 'object' || !Array.isArray(data.connections)) {
      throw new Error('Invalid 9Router providers response shape');
    }

    const pg = data.pagination;
    if (pg && typeof pg === 'object') {
      if (typeof pg.page === 'number' && pg.page !== page) {
        throw new Error(`Inconsistent pagination page: expected ${page}, got ${pg.page}`);
      }
      if (typeof pg.totalPages === 'number' && Number.isFinite(pg.totalPages) && pg.totalPages >= 1) {
        totalPages = pg.totalPages;
      }
    }

    if (data.connections.length === 0 && page < totalPages) {
      throw new Error(`Truncated provider pagination at page ${page} of ${totalPages}`);
    }

    for (const c of data.connections) {
      if (!c || typeof c.id !== 'string' || c.id.length === 0) continue;
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      const isActive = c.isActive === undefined ? true : c.isActive === true;
      if (!isActive) continue;
      connections.push({
        id: c.id,
        provider: String(c.provider ?? '').trim(),
        label: String(c.name ?? c.label ?? c.id).trim() || c.id,
        isActive: true,
      });
    }

    page += 1;
  }

  return connections;
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function isAuthError(err) {
  return err?.status === 401 || err?.status === 403 || /\b(401|403)\b/.test(String(err?.message ?? ''));
}

export async function readQuota(get, previous = null, now = Date.now()) {
  if (typeof get !== 'function') throw new Error('get transport function is required');

  const [connections, settingsRes] = await Promise.all([
    fetchActiveConnections(get),
    (async () => {
      assertSafeApiPath(SETTINGS_PATH);
      return get(SETTINGS_PATH);
    })(),
  ]);

  if (!settingsRes || typeof settingsRes !== 'object' || Array.isArray(settingsRes)) {
    throw new Error('Invalid 9Router settings response shape');
  }
  const visibility = validateVisibility(settingsRes.quotaVisibility);

  const prevSamples = previous?.samples ?? {};
  const nextSamples = {};
  const allRows = [];
  const unsupportedConnections = [];
  const staleConnections = [];

  await mapWithConcurrency(connections, MAX_USAGE_CONCURRENCY, async (conn) => {
    const cached = prevSamples[conn.id];
    const interval = minUsageIntervalMs(conn.provider);
    if (cached && typeof cached.sampledAt === 'number' && now - cached.sampledAt < interval) {
      nextSamples[conn.id] = cached;
      allRows.push(...cached.rows);
      if (cached.unsupported) unsupportedConnections.push(conn.id);
      return;
    }

    const usagePath = `/api/usage/${encodeURIComponent(conn.id)}`;
    assertSafeApiPath(usagePath);
    try {
      const payload = await get(usagePath);
      const { rows, unsupported } = normalizeProviderPayload(conn, payload, now);
      nextSamples[conn.id] = { rows, unsupported, sampledAt: now };
      allRows.push(...rows);
      if (unsupported) unsupportedConnections.push(conn.id);
    } catch (err) {
      if (isAuthError(err)) throw err;
      if (cached) {
        const staleRows = cached.rows.map((r) => ({ ...r, stale: true }));
        nextSamples[conn.id] = { ...cached, rows: staleRows, stale: true };
        allRows.push(...staleRows);
        staleConnections.push(conn.id);
      } else {
        staleConnections.push(conn.id);
      }
    }
  });

  const rows = visibleRows(connections, allRows, visibility);
  return {
    connections,
    rows,
    visibility,
    samples: nextSamples,
    unsupportedConnections,
    staleConnections,
    fetchedAt: now,
  };
}

export function validateBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null;
  return parsed.origin;
}

export function throwForStatus(status) {
  if (status >= 300 && status < 400) {
    const err = new Error(`HTTP ${status} Redirect rejected`);
    err.status = status;
    throw err;
  }
  if (status === 401 || status === 403) {
    const err = new Error(`HTTP ${status} Requires authorized quota endpoint`);
    err.status = status;
    throw err;
  }
  if (status === 429) {
    const err = new Error('HTTP 429 Rate limited');
    err.status = 429;
    throw err;
  }
  if (status < 200 || status >= 300) {
    const err = new Error(`HTTP ${status}`);
    err.status = status;
    throw err;
  }
}

export function createRouterGet({ baseUrl, apiPath = '/api', apiToken, exec, fetchFn, timeoutMs = 8000 }) {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const cleanApiPath = normalizeApiPath(apiPath);
  const token = validateApiToken(apiToken, cleanBase);

  if (token !== null) {
    const activeFetch = fetchFn ?? globalThis.fetch;
    if (typeof activeFetch !== 'function') {
      throw new Error('Native fetch transport is required for authenticated HTTPS quota reads');
    }

    return async (logicalPath) => {
      assertSafeApiPath(logicalPath);
      const url = `${cleanBase}${cleanApiPath}${logicalPath.slice('/api'.length)}`;
      const expected = new URL(url);

      const res = await activeFetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      if (!res || typeof res.status !== 'number') {
        throw new Error('Invalid HTTP response');
      }
      if (res.url) {
        let finalUrl;
        try {
          finalUrl = new URL(res.url);
        } catch {
          throw new Error('Invalid final response URL');
        }
        if (finalUrl.origin !== expected.origin || finalUrl.pathname !== expected.pathname) {
          throw new Error('Rejected unexpected redirect URL');
        }
      }
      throwForStatus(res.status);
      return res.json();
    };
  }

  if (typeof exec !== 'function') {
    throw new Error('Bounded curl transport (exec) is required');
  }

  return async (logicalPath) => {
    assertSafeApiPath(logicalPath);
    const url = `${cleanBase}${cleanApiPath}${logicalPath.slice('/api'.length)}`;
    const args = [
      '-q',
      '-sS',
      '-X', 'GET',
      '--proto', '=http,https',
      '--max-redirs', '0',
      '--connect-timeout', '4',
      '--max-time', String(Math.max(1, Math.ceil(timeoutMs / 1000))),
      '-H', 'Accept: application/json',
      '-w', '\n%{http_code}',
      url,
    ];

    const res = await exec('curl', args, { timeout: timeoutMs + 2000 });
    if (res.code !== 0) {
      throw new Error(res.stderr?.trim() || `curl failed with exit ${res.code}`);
    }
    const splitAt = res.stdout.lastIndexOf('\n');
    const body = splitAt >= 0 ? res.stdout.slice(0, splitAt) : '';
    const statusStr = (splitAt >= 0 ? res.stdout.slice(splitAt + 1) : res.stdout).trim();
    const status = Number.parseInt(statusStr, 10);
    if (!Number.isFinite(status)) throw new Error('Missing HTTP status from curl');
    throwForStatus(status);
    return JSON.parse(body);
  };
}
