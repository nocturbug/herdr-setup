const DEFAULT_API_PATH = '/api';
const DEFAULT_REFRESH_SECONDS = 60;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const UNRESERVED_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;

function assertSafeSegmentString(raw, label) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error(`${label} is required`);
  }
  if (/\s/.test(raw) || CONTROL_RE.test(raw)) {
    throw new Error(`${label} must not contain whitespace or control characters`);
  }
  if (raw.includes('\\') || raw.includes('%')) {
    throw new Error(`${label} must not contain backslashes or percent escapes`);
  }
  if (raw.includes('..')) {
    throw new Error(`${label} must not contain path traversal`);
  }
}

function validateLiteralPrefixSegments(rawPath, label) {
  if (!rawPath || rawPath === '/') return [];
  const trimmed = rawPath.replace(/\/+$/, '');
  if (!trimmed) return [];
  if (trimmed.includes('//')) {
    throw new Error(`${label} must not contain empty path segments`);
  }
  const segments = trimmed.slice(1).split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !UNRESERVED_SEGMENT_RE.test(seg)) {
      throw new Error(`${label} contains an invalid path segment`);
    }
  }
  return segments;
}

export function normalizeBaseUrl(rawUrl) {
  assertSafeSegmentString(rawUrl, 'Base URL');
  if (rawUrl.includes('?') || rawUrl.includes('#')) {
    throw new Error('Base URL must not contain query parameters or fragments');
  }

  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd === -1) {
    throw new Error('Base URL must be a valid http or https URL');
  }
  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const slashIdx = afterScheme.indexOf('/');
  const rawPath = slashIdx >= 0 ? afterScheme.slice(slashIdx) : '';
  const rawSegments = validateLiteralPrefixSegments(rawPath, 'Base URL');

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Base URL must be a valid http or https URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL protocol must be http or https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Base URL must not contain embedded credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Base URL must not contain query parameters or fragments');
  }

  const cleanPath = rawSegments.length > 0 ? `/${rawSegments.join('/')}` : '';
  return `${parsed.origin}${cleanPath}`;
}

export function normalizeApiPath(rawApiPath) {
  if (rawApiPath === undefined || rawApiPath === null || rawApiPath === '') {
    return DEFAULT_API_PATH;
  }
  assertSafeSegmentString(rawApiPath, 'API path prefix');
  if (!rawApiPath.startsWith('/')) {
    throw new Error('API path prefix must start with /');
  }
  if (rawApiPath.includes('?') || rawApiPath.includes('#')) {
    throw new Error('API path prefix must not contain query or fragment');
  }
  const segments = validateLiteralPrefixSegments(rawApiPath, 'API path prefix');
  if (segments.length === 0) {
    throw new Error('API path prefix must be a non-root path such as /api');
  }
  return `/${segments.join('/')}`;
}

export function validateApiToken(rawToken, normalizedBaseUrl) {
  if (rawToken === undefined || rawToken === null || rawToken === '') {
    return null;
  }
  if (typeof rawToken !== 'string') {
    throw new Error('API token must be a string');
  }
  if (/[\r\n\x00-\x1f\x7f]/.test(rawToken)) {
    throw new Error('API token must not contain CR, LF, or control characters');
  }
  if (rawToken.trim() !== rawToken || rawToken.length === 0) {
    throw new Error('API token must not be blank or have leading/trailing whitespace');
  }
  if (typeof normalizedBaseUrl !== 'string' || !normalizedBaseUrl.startsWith('https://')) {
    throw new Error('HTTPS base URL is required when using an API token');
  }
  return rawToken;
}

export function normalizeRouterConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Router config must be an object');
  }

  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const apiPath = normalizeApiPath(input.apiPath);

  let refreshSeconds = DEFAULT_REFRESH_SECONDS;
  if (input.refreshSeconds !== undefined) {
    if (
      typeof input.refreshSeconds !== 'number'
      || !Number.isFinite(input.refreshSeconds)
      || input.refreshSeconds < 60
    ) {
      throw new Error('refreshSeconds must be a finite number >= 60');
    }
    refreshSeconds = Math.floor(input.refreshSeconds);
  }

  // Validate optional ephemeral token if provided, but never persist any secret key.
  const candidateToken = input.apiToken !== undefined ? input.apiToken : input.token;
  if (candidateToken !== undefined) {
    validateApiToken(candidateToken, baseUrl);
  }

  const out = { baseUrl, refreshSeconds };
  if (apiPath !== DEFAULT_API_PATH) {
    out.apiPath = apiPath;
  }
  return out;
}

export function endpointKey(config) {
  if (!config?.baseUrl) return '';
  return `${config.baseUrl}|${config.apiPath ?? DEFAULT_API_PATH}`;
}

export function resetStateForDestinationChange(state, nextConfig, nextHasToken = false) {
  const nextKey = endpointKey(nextConfig);
  const changed = state.endpointKey !== nextKey || Boolean(state.hasToken) !== Boolean(nextHasToken);
  if (!changed) return { changed: false, state };
  return {
    changed: true,
    state: {
      ...state,
      endpointKey: nextKey,
      hasToken: Boolean(nextHasToken),
      generation: (state.generation ?? 0) + 1,
      snapshot: null,
      cooldownMs: 0,
      backoffUntil: 0,
      error: null,
      authRequired: false,
      authStatus: null,
    },
  };
}
