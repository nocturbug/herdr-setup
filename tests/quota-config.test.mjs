import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeRouterConfig, endpointKey, resetStateForDestinationChange } from '../mods/router-quota/config.js';
import { createRouterGet } from '../mods/router-quota/source.js';

test('normalizeRouterConfig supports legacy baseUrl and preserves refreshSeconds without persisting keys', () => {
  const cfg = normalizeRouterConfig({
    baseUrl: 'http://192.168.100.10:20128',
    refreshSeconds: 90,
  });
  assert.deepEqual(cfg, {
    baseUrl: 'http://192.168.100.10:20128',
    refreshSeconds: 90,
  });

  const stripped = normalizeRouterConfig({
    baseUrl: 'https://router.example/9router/',
    refreshSeconds: 120,
    apiKey: 'secret-key',
    apiToken: 'secret-token',
    token: 'secret-token',
    key: 'secret',
  });
  assert.deepEqual(stripped, {
    baseUrl: 'https://router.example/9router',
    refreshSeconds: 120,
  });
  assert.equal('apiKey' in stripped, false);
  assert.equal('apiToken' in stripped, false);
  assert.equal('token' in stripped, false);
  assert.equal('key' in stripped, false);
});

test('normalizeRouterConfig accepts http/https with safe path prefix and strips trailing slashes', () => {
  assert.equal(
    normalizeRouterConfig({ baseUrl: 'https://router.example/9router///' }).baseUrl,
    'https://router.example/9router',
  );
  assert.equal(
    normalizeRouterConfig({ baseUrl: 'http://192.168.100.10:20128/proxy/9router/' }).baseUrl,
    'http://192.168.100.10:20128/proxy/9router',
  );
  assert.equal(
    normalizeRouterConfig({ baseUrl: 'https://router.example/' }).baseUrl,
    'https://router.example',
  );
  assert.equal(
    normalizeRouterConfig({ baseUrl: 'https://router.example/9router' }).refreshSeconds,
    60,
  );
});

test('normalizeRouterConfig rejects query, hash, userinfo, traversal (incl encoded), whitespace, control chars, and backslashes', () => {
  const badUrls = [
    '',
    'ftp://router.example/9router',
    'https://user:pass@router.example/9router',
    'https://user@router.example/9router',
    'https://router.example/9router?foo=bar',
    'https://router.example/9router#section',
    'https://router.example/9router/../admin',
    'https://router.example/../admin',
    'https://router.example/9router/%2e%2e/admin',
    'https://router.example/9router/%2E%2E',
    'https://router.example/9router/..%2fadmin',
    ' https://router.example/9router',
    'https://router.example/9router ',
    'https://router.example/9 router',
    'https://router.example/9router\n',
    'https://router.example/9router\r',
    'https://router.example/9router\x00',
    'https://router.example\\9router',
    'https://router.example/9router%5cadmin',
    'https://router.example/9router%5Cadmin',
  ];

  for (const baseUrl of badUrls) {
    assert.throws(
      () => normalizeRouterConfig({ baseUrl }),
      `expected rejection for baseUrl: ${JSON.stringify(baseUrl)}`,
    );
  }
});

test('normalizeRouterConfig validates optional API token as HTTPS-only, rejecting CRLF and avoiding silent coercion', () => {
  assert.throws(() =>
    normalizeRouterConfig({
      baseUrl: 'http://192.168.100.10:20128',
      apiToken: 'tok-abc123',
    }),
  );
  assert.throws(() =>
    normalizeRouterConfig({
      baseUrl: 'http://router.example/9router',
      token: 'tok-abc123',
    }),
  );

  for (const badToken of [
    'tok\r\nX-Injected: 1',
    'tok\nfoo',
    'tok\rfoo',
    'tok\x00bar',
    ' tok-with-leading-space',
    'tok-with-trailing-space ',
    '   ',
    12345,
  ]) {
    assert.throws(
      () =>
        normalizeRouterConfig({
          baseUrl: 'https://router.example/9router',
          apiToken: badToken,
        }),
      `expected rejection for apiToken: ${JSON.stringify(badToken)}`,
    );
  }

  const valid = normalizeRouterConfig({
    baseUrl: 'https://router.example/9router/',
    refreshSeconds: 75,
    apiToken: 'tok-valid-123',
  });
  assert.deepEqual(valid, {
    baseUrl: 'https://router.example/9router',
    refreshSeconds: 75,
  });
  assert.equal('apiToken' in valid, false);
});

test('createRouterGet supports safe prefix config with exact quota GET paths and forbids HTTP credentials, redirects, or fallback auth', async () => {
  const curlCalls = [];
  const get = createRouterGet({
    baseUrl: 'https://router.example/9router/',
    exec: async (cmd, args) => {
      curlCalls.push({ cmd, args });
      return { code: 0, stdout: '{"quotaVisibility":{}}\n200', stderr: '' };
    },
  });

  await get('/api/settings');
  await get('/api/providers/client?page=1&pageSize=100&accountStatus=active&sort=priority');
  await get('/api/usage/conn-codex-1');

  assert.deepEqual(
    curlCalls.map((c) => c.args[c.args.length - 1]),
    [
      'https://router.example/9router/api/settings',
      'https://router.example/9router/api/providers/client?page=1&pageSize=100&accountStatus=active&sort=priority',
      'https://router.example/9router/api/usage/conn-codex-1',
    ],
  );
  for (const call of curlCalls) {
    assert.equal(call.cmd, 'curl');
    assert.equal(call.args[0], '-q');
    assert.ok(call.args.includes('GET'));
    assert.ok(call.args.includes('--max-redirs'));
    assert.equal(call.args[call.args.indexOf('--max-redirs') + 1], '0');
    assert.equal(call.args.includes('-L'), false);
    assert.equal(call.args.includes('-k'), false);
  }

  await assert.rejects(() => get('/api/chat/completions'));
  await assert.rejects(() => get('/api/../secret'));
  await assert.rejects(() => get('/api/providers/client?force=1'));

  assert.throws(() =>
    createRouterGet({
      baseUrl: 'http://192.168.100.10:20128',
      apiToken: 'tok-abc123',
      exec: async () => ({ code: 0, stdout: '{}\n200', stderr: '' }),
    }),
  );

  const redirectGet = createRouterGet({
    baseUrl: 'https://router.example/9router',
    exec: async () => ({ code: 0, stdout: '\n302', stderr: '' }),
  });
  await assert.rejects(() => redirectGet('/api/settings'), (err) => err?.status === 302);

  const unauthGet = createRouterGet({
    baseUrl: 'https://router.example/9router',
    exec: async () => ({ code: 0, stdout: '{"error":"unauthorized"}\n401', stderr: '' }),
  });
  await assert.rejects(() => unauthGet('/api/settings'), (err) => err?.status === 401);
});

test('normalizeRouterConfig handles default/custom apiPath and rejects invalid apiPath values', () => {
  const withDefault = normalizeRouterConfig({
    baseUrl: 'https://router.example/9router',
    apiPath: '/api/',
  });
  assert.deepEqual(withDefault, {
    baseUrl: 'https://router.example/9router',
    refreshSeconds: 60,
  });

  const withCustom = normalizeRouterConfig({
    baseUrl: 'https://router.example/9router',
    apiPath: '/v2/api/',
  });
  assert.deepEqual(withCustom, {
    baseUrl: 'https://router.example/9router',
    apiPath: '/v2/api',
    refreshSeconds: 60,
  });

  for (const badPath of [
    'api',
    '/',
    '/api?x=1',
    '/api#frag',
    '/api/../secret',
    '/api/%2e%2e/secret',
    '/api//v1',
    '/api\\bad',
    '/api bad',
    '/api\n',
  ]) {
    assert.throws(
      () => normalizeRouterConfig({ baseUrl: 'https://router.example', apiPath: badPath }),
      `expected rejection for apiPath: ${JSON.stringify(badPath)}`,
    );
  }
});

test('createRouterGet rewrites logical /api prefix to custom apiPath and uses native fetch only for HTTPS auth without calling shell/exec', async () => {
  const curlUrls = [];
  const customUnauthGet = createRouterGet({
    baseUrl: 'https://router.example/9router/',
    apiPath: '/proxy-api/',
    exec: async (_cmd, args) => {
      curlUrls.push(args[args.length - 1]);
      return { code: 0, stdout: '{"quotaVisibility":{}}\n200', stderr: '' };
    },
  });
  await customUnauthGet('/api/settings');
  await customUnauthGet('/api/providers/client?page=1&pageSize=100&accountStatus=active&sort=priority');
  await customUnauthGet('/api/usage/conn-1');
  assert.deepEqual(curlUrls, [
    'https://router.example/9router/proxy-api/settings',
    'https://router.example/9router/proxy-api/providers/client?page=1&pageSize=100&accountStatus=active&sort=priority',
    'https://router.example/9router/proxy-api/usage/conn-1',
  ]);
  await assert.rejects(() => customUnauthGet('/api/other'));

  let execCalled = false;
  const fetchCalls = [];
  const authGet = createRouterGet({
    baseUrl: 'https://router.example/9router',
    apiPath: '/v2/api',
    apiToken: 'tok-secret-999',
    exec: async () => {
      execCalled = true;
      return { code: 0, stdout: '', stderr: '' };
    },
    fetchFn: async (url, opts) => {
      fetchCalls.push({ url, opts });
      return {
        status: 200,
        ok: true,
        url,
        json: async () => ({ quotaVisibility: {} }),
      };
    },
  });

  await authGet('/api/settings');
  assert.equal(execCalled, false);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'https://router.example/9router/v2/api/settings');
  assert.equal(fetchCalls[0].opts.method, 'GET');
  assert.equal(fetchCalls[0].opts.headers.Accept, 'application/json');
  assert.equal(fetchCalls[0].opts.headers.Authorization, 'Bearer tok-secret-999');

  const redirectAuthGet = createRouterGet({
    baseUrl: 'https://router.example/9router',
    apiToken: 'tok-secret-999',
    fetchFn: async () => ({
      status: 200,
      ok: true,
      url: 'https://evil.example/api/settings',
      json: async () => ({}),
    }),
  });
  await assert.rejects(() => redirectAuthGet('/api/settings'));

  const status403AuthGet = createRouterGet({
    baseUrl: 'https://router.example/9router',
    apiToken: 'tok-secret-999',
    fetchFn: async (url) => ({
      status: 403,
      ok: false,
      url,
      json: async () => ({}),
    }),
  });
  await assert.rejects(() => status403AuthGet('/api/settings'), (err) => {
    assert.equal(err?.status, 403);
    assert.equal(String(err?.message ?? '').includes('tok-secret-999'), false);
    return true;
  });
});

test('resetStateForDestinationChange clears old snapshots, cooldowns, and bumps generation on destination or token change', () => {
  const initial = {
    endpointKey: endpointKey({ baseUrl: 'http://192.168.100.10:20128', apiPath: '/api' }),
    hasToken: false,
    generation: 3,
    snapshot: { connections: [{ id: 'a' }], rows: [{ key: '5h' }], fetchedAt: 1000 },
    cooldownMs: 60000,
    backoffUntil: 999999,
    error: 'old error',
    authRequired: true,
    authStatus: 401,
  };

  const unchanged = resetStateForDestinationChange(initial, { baseUrl: 'http://192.168.100.10:20128' }, false);
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.state.generation, 3);
  assert.ok(unchanged.state.snapshot);

  const changedPath = resetStateForDestinationChange(initial, { baseUrl: 'https://router.example/9router', apiPath: '/v2/api' }, true);
  assert.equal(changedPath.changed, true);
  assert.equal(changedPath.state.generation, 4);
  assert.equal(changedPath.state.snapshot, null);
  assert.equal(changedPath.state.cooldownMs, 0);
  assert.equal(changedPath.state.backoffUntil, 0);
  assert.equal(changedPath.state.error, null);
  assert.equal(changedPath.state.authRequired, false);
  assert.equal(changedPath.state.authStatus, null);
});

test('enforces literal ASCII unreserved prefix segments, encoded slash/dot rejection in usage IDs, and refreshSeconds >= 60', async () => {
  for (const badBase of [
    'https://router.example/9router%20sub',
    'https://router.example/9router/./sub',
    'https://router.example/9router/%2fadmin',
    'https://router.example/9router/caf%C3%A9',
  ]) {
    assert.throws(() => normalizeRouterConfig({ baseUrl: badBase }));
  }

  for (const badApiPath of [
    '/api%20v1',
    '/api/./v1',
    '/api/%2f',
  ]) {
    assert.throws(() => normalizeRouterConfig({ baseUrl: 'https://router.example', apiPath: badApiPath }));
  }

  assert.throws(() => normalizeRouterConfig({ baseUrl: 'https://router.example', refreshSeconds: 59 }));

  const get = createRouterGet({
    baseUrl: 'https://router.example/9router',
    exec: async () => ({ code: 0, stdout: '{}\n200', stderr: '' }),
  });
  await assert.rejects(() => get('/api/usage/%2f'));
  await assert.rejects(() => get('/api/usage/%2e%2e'));
  await assert.rejects(() => get('/api/usage/.'));
});

test('router-quota main.js uses Herdr openOverlay dialog mode instead of window.open_dialog and keeps secrets out of props/storage', () => {
  const src = readFileSync(new URL('../mods/router-quota/main.js', import.meta.url), 'utf8');

  assert.equal(/\bopen_dialog\s*\(/.test(src), false);
  assert.equal(/\bclose_dialog\s*\(/.test(src), false);
  assert.equal(/\blocalStorage\s*\./.test(src), false);
  assert.equal(/\bsetShared\s*\(/.test(src), false);

  assert.match(src, /openOverlay\(\{\s*mod:\s*['"]router-quota['"],\s*kind:\s*['"]dialog['"],\s*width:\s*460,\s*height:\s*440,\s*props:\s*\{\s*mode:\s*['"]settings['"]\s*\}/);
  assert.match(src, /p\?\.mode === ['"]settings['"]/);
  assert.match(src, /closeOverlay\(/);
  assert.match(src, /set_masked\(true\)/);
  assert.match(src, /writeTextFile\(/);
  assert.match(src, /run\(['"]router-quota\.apply-settings['"]\)/);
});
