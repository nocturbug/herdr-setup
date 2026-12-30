import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { visibleRows, remainingPercent, normalizeProviderPayload } from '../mods/router-quota/model.js';
import { readQuota, validateBaseUrl, createRouterGet } from '../mods/router-quota/source.js';

function loadFixture(name) {
  const url = new URL(`./fixtures/quota/${name}`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8'));
}

test('visibleRows prunes disabled connections, unknown connections, and hidden quotaVisibility keys', () => {
  const connections = [
    { id: 'conn-codex-1', provider: 'codex', isActive: true },
    { id: 'conn-codex-off', provider: 'codex', isActive: false },
    { id: 'conn-gemini-1', provider: 'gemini', isActive: true },
  ];
  const rows = [
    { connectionId: 'conn-codex-1', provider: 'codex', key: '5h', remainingPercent: 70 },
    { connectionId: 'conn-codex-1', provider: 'codex', key: 'Weekly', remainingPercent: 60 },
    { connectionId: 'conn-codex-off', provider: 'codex', key: '5h', remainingPercent: 90 },
    { connectionId: 'conn-unknown', provider: 'codex', key: '5h', remainingPercent: 50 },
    { connectionId: 'conn-gemini-1', provider: 'gemini', key: 'Flash', remainingPercent: 0 },
    { connectionId: 'conn-gemini-1', provider: 'gemini', key: 'Pro-Hidden', remainingPercent: 90 },
    { connectionId: 'conn-gemini-1', provider: 'gemini', key: '', remainingPercent: 40 },
  ];
  const visibility = {
    codex: { hidden: ['Weekly'] },
    gemini: { hidden: ['Pro-Hidden'] },
  };

  const result = visibleRows(connections, rows, visibility);
  assert.deepEqual(
    result.map((r) => `${r.connectionId}:${r.key}`),
    ['conn-codex-1:5h', 'conn-gemini-1:Flash'],
  );
  assert.equal(result[1].remainingPercent, 0);
});

test('remainingPercent preserves zero, handles used/total and percentageIsUsed, and returns null for unknown/unlimited', () => {
  assert.equal(remainingPercent({ remainingPercent: 0 }), 0);
  assert.equal(remainingPercent({ used: 100, total: 100 }), 0);
  assert.equal(remainingPercent({ percentage: 100, percentageIsUsed: true }), 0);
  assert.equal(remainingPercent({ used: 30, total: 100 }), 70);
  assert.equal(remainingPercent({ percentage: 80, percentageIsUsed: true }), 20);
  assert.equal(remainingPercent({ percentage: 75, percentageIsUsed: false }), 75);
  assert.equal(remainingPercent({ used: 0, total: 0 }), null);
  assert.equal(remainingPercent({ used: null, total: 100 }), null);
  assert.equal(remainingPercent({ unlimited: true, used: 10, total: 100 }), null);
  assert.equal(remainingPercent({ isCreditBalance: true, used: 10, total: 100 }), null);
});

test('readQuota paginates active list, applies quotaVisibility, keeps zero, and loads Codex/Gemini samples', async () => {
  const page1 = loadFixture('providers-page1.json');
  const page2 = loadFixture('providers-page2.json');
  const settings = loadFixture('settings.json');
  const usageCodex = loadFixture('usage-codex-1.json');
  const usageGemini = loadFixture('usage-gemini-1.json');

  const requested = [];
  const fakeGet = async (path) => {
    requested.push(path);
    if (path.startsWith('/api/providers/client') && path.includes('page=1')) return page1;
    if (path.startsWith('/api/providers/client') && path.includes('page=2')) return page2;
    if (path === '/api/settings') return settings;
    if (path === '/api/usage/conn-codex-1') return usageCodex;
    if (path === '/api/usage/conn-gemini-1') return usageGemini;
    throw new Error(`Unexpected path: ${path}`);
  };

  const result = await readQuota(fakeGet, null, 1_700_000_000_000);

  assert.ok(requested.some((p) => p.includes('/api/providers/client') && p.includes('page=1')));
  assert.ok(requested.some((p) => p.includes('/api/providers/client') && p.includes('page=2')));
  assert.ok(requested.includes('/api/settings'));
  assert.ok(requested.includes('/api/usage/conn-codex-1'));
  assert.ok(requested.includes('/api/usage/conn-gemini-1'));
  assert.equal(requested.includes('/api/usage/conn-codex-off'), false);
  assert.equal(requested.some((p) => /force=|password|session|cookie|auth|login/i.test(p)), false);

  assert.deepEqual(
    result.connections.map((c) => c.id),
    ['conn-codex-1', 'conn-gemini-1'],
  );
  assert.deepEqual(
    result.rows.map((r) => `${r.connectionId}:${r.key}`),
    ['conn-codex-1:5h', 'conn-gemini-1:Flash', 'conn-gemini-1:Pro'],
  );

  const byKey = new Map(result.rows.map((r) => [`${r.connectionId}:${r.key}`, r]));
  assert.equal(byKey.get('conn-codex-1:5h').remainingPercent, 70);
  assert.equal(byKey.get('conn-gemini-1:Flash').remainingPercent, 0);
  assert.equal(byKey.get('conn-gemini-1:Pro').remainingPercent, 75);
});

test('readQuota throws on 401 without bypassing auth or returning stale rows', async () => {
  const get401 = async () => {
    const err = new Error('HTTP 401 Unauthorized');
    err.status = 401;
    throw err;
  };

  await assert.rejects(
    () => readQuota(get401, null, 1_700_000_000_000),
    (err) => err?.status === 401 || /401/.test(err?.message ?? ''),
  );
});

test('readQuota fails on truncated or inconsistent pagination', async () => {
  const page1 = loadFixture('providers-page1.json');
  const settings = loadFixture('settings.json');
  const badGet = async (path) => {
    if (path.startsWith('/api/providers/client') && path.includes('page=1')) return page1;
    if (path.startsWith('/api/providers/client') && path.includes('page=2')) {
      return { connections: [], pagination: { page: 1, pageSize: 100, total: 3, totalPages: 2 } };
    }
    if (path === '/api/settings') return settings;
    throw new Error(`Unexpected path: ${path}`);
  };

  await assert.rejects(() => readQuota(badGet, null, 1_700_000_000_000));
});

test('normalizes Codex session/weekly to 5h/Weekly and compares AGY/antigravity hidden on modelKey', () => {
  const codexConn = { id: 'c1', provider: 'codex', isActive: true };
  const codex = normalizeProviderPayload(codexConn, {
    session: { remainingPercentage: 80 },
    weekly: { remainingPercentage: 45 },
  });
  assert.deepEqual(
    codex.rows.map((r) => [r.modelKey, r.remainingPercent]),
    [['5h', 80], ['Weekly', 45]],
  );
  assert.deepEqual(
    visibleRows([codexConn], codex.rows, { codex: { hidden: ['Weekly'] } }).map((r) => r.modelKey),
    ['5h'],
  );

  const agyConn = { id: 'a1', provider: 'antigravity', isActive: true };
  const agy = normalizeProviderPayload(agyConn, {
    quotas: [
      { modelKey: 'claude:session', name: 'Claude Session', remainingPercentage: 65 },
      { modelKey: 'gemini:weekly', name: 'Gemini Weekly', remainingPercentage: 90 },
    ],
  });
  assert.equal(agy.rows.length, 2);
  assert.deepEqual(
    visibleRows([agyConn], agy.rows, { antigravity: { hidden: ['gemini:weekly'] } }).map((r) => r.modelKey),
    ['claude:session'],
  );

  assert.equal(remainingPercent({ remaining: 1200 }), null);
});

test('parses upstream v0.5.123 Codex object map quotas, visibility labels, and raw remaining percent incl 0', () => {
  const codexConn = { id: 'conn-codex-v5', provider: 'codex', isActive: true };
  const payload = loadFixture('usage-codex-v05123.json');
  const parsed = normalizeProviderPayload(codexConn, payload);

  assert.equal(parsed.unsupported, false);
  const byKey = new Map(parsed.rows.map((r) => [r.modelKey, r]));
  assert.deepEqual(
    [...byKey.keys()],
    ['5h', 'Weekly', 'Spark (5h)', 'Spark (Weekly)', 'Review (5h)', 'Review (Weekly)'],
  );
  assert.equal(byKey.get('5h').label, '5h');
  assert.equal(byKey.get('5h').remainingPercent, 0);
  assert.equal(byKey.get('Weekly').remainingPercent, 62);
  assert.equal(byKey.get('Spark (5h)').remainingPercent, 85);
  assert.equal(byKey.get('Spark (Weekly)').remainingPercent, 40);
  assert.equal(byKey.get('Review (5h)').remainingPercent, 100);
  assert.equal(byKey.get('Review (Weekly)').remainingPercent, 15);

  const pruned = visibleRows([codexConn], parsed.rows, {
    codex: { hidden: ['Weekly', 'Spark (Weekly)', 'Review (5h)'] },
  });
  assert.deepEqual(
    pruned.map((r) => r.modelKey),
    ['5h', 'Spark (5h)', 'Review (Weekly)'],
  );
});

test('parses AGY canonical summary object map, suppresses grouped raw models, and preserves visibility modelKeys/displayName', () => {
  const agyConn = { id: 'conn-agy-1', provider: 'antigravity', isActive: true };
  const payload = loadFixture('usage-agy-canonical.json');
  const parsed = normalizeProviderPayload(agyConn, payload);

  assert.equal(parsed.unsupported, false);
  const keys = parsed.rows.map((r) => r.modelKey);
  assert.deepEqual(keys, [
    'gemini_session',
    'gemini_weekly',
    'gemini_argon_session',
    'gemini_argon_weekly',
    'claude_gpt_session',
    'claude_gpt_weekly',
  ]);

  const byKey = new Map(parsed.rows.map((r) => [r.modelKey, r]));
  assert.equal(byKey.get('gemini_session').label, 'Gemini Session');
  assert.equal(byKey.get('gemini_argon_weekly').label, 'Gemini Argon Weekly');
  assert.equal(byKey.get('claude_gpt_session').label, 'Claude / GPT Session');

  const visible = visibleRows([agyConn], parsed.rows, {
    antigravity: { hidden: ['gemini_weekly', 'claude_gpt_weekly'] },
  });
  assert.deepEqual(
    visible.map((r) => r.modelKey),
    ['gemini_session', 'gemini_argon_session', 'gemini_argon_weekly', 'claude_gpt_session'],
  );
});

test('synthesizes AGY gemini/gemini_argon/claude families from min remaining and dedups weekly when no canonical summary exists', () => {
  const agyConn = { id: 'conn-agy-raw', provider: 'antigravity', isActive: true };
  const payload = loadFixture('usage-agy-raw.json');
  const parsed = normalizeProviderPayload(agyConn, payload);

  assert.equal(parsed.unsupported, false);
  assert.equal(parsed.rows.some((r) => r.modelKey === 'gemini-2.5-flash'), false);
  assert.equal(parsed.rows.some((r) => r.modelKey === 'claude-opus-4-5'), false);

  const percents = parsed.rows.map((r) => r.remainingPercent).sort((a, b) => a - b);
  assert.ok(percents.includes(25));
  assert.ok(percents.includes(40));
  assert.ok(percents.includes(15));
  assert.ok(parsed.rows.length <= 4);
});

test('readQuota fails closed when settings.quotaVisibility is missing or invalid, while allowing empty object', async () => {
  const page1 = {
    connections: [{ id: 'conn-codex-1', provider: 'codex', name: 'Codex A', isActive: true }],
    pagination: { page: 1, pageSize: 100, total: 1, totalPages: 1 },
  };
  const codexUsage = loadFixture('usage-codex-1.json');

  for (const badSettings of [{}, { quotaVisibility: null }, { quotaVisibility: [] }, { quotaVisibility: { codex: { hidden: 'Weekly' } } }]) {
    const fakeGet = async (path) => {
      if (path.startsWith('/api/providers/client')) return page1;
      if (path === '/api/settings') return badSettings;
      if (path === '/api/usage/conn-codex-1') return codexUsage;
      throw new Error(`Unexpected path: ${path}`);
    };
    await assert.rejects(() => readQuota(fakeGet, null, 1_700_000_000_000));
  }

  const okGet = async (path) => {
    if (path.startsWith('/api/providers/client')) return page1;
    if (path === '/api/settings') return { quotaVisibility: {} };
    if (path === '/api/usage/conn-codex-1') return codexUsage;
    throw new Error(`Unexpected path: ${path}`);
  };
  const ok = await readQuota(okGet, null, 1_700_000_000_000);
  assert.equal(ok.rows.length, 2);
});

test('createRouterGet rejects invalid origin paths/userinfo, restricts to exact GET paths, and disables implicit curl config', async () => {
  assert.equal(validateBaseUrl('http://user:pass@192.168.100.10:20128'), null);
  assert.equal(validateBaseUrl('http://192.168.100.10:20128/dashboard'), null);
  assert.equal(validateBaseUrl('http://192.168.100.10:20128?x=1'), null);
  assert.equal(validateBaseUrl('http://192.168.100.10:20128#frag'), null);
  assert.equal(validateBaseUrl('http://192.168.100.10:20128'), 'http://192.168.100.10:20128');

  assert.throws(() => createRouterGet({ baseUrl: 'http://192.168.100.10:20128/dashboard' }));
  assert.throws(() => createRouterGet({ baseUrl: 'http://user:pass@192.168.100.10:20128' }));

  const curlCalls = [];
  const get = createRouterGet({
    baseUrl: 'http://192.168.100.10:20128',
    exec: async (cmd, args) => {
      curlCalls.push({ cmd, args });
      return { code: 0, stdout: '{"quotaVisibility":{}}\n200', stderr: '' };
    },
  });

  await assert.rejects(() => get('/api/chat/completions'));
  await assert.rejects(() => get('/api/../etc/passwd'));
  await assert.rejects(() => get('/api/providers/client?force=1'));
  await assert.rejects(() => get('/api/usage/a/b'));
  assert.equal(curlCalls.length, 0);

  await get('/api/settings');
  await get('/api/providers/client?page=1&pageSize=100&accountStatus=active&sort=priority');
  await get('/api/usage/conn-codex-1');

  assert.equal(curlCalls.length, 3);
  for (const call of curlCalls) {
    assert.equal(call.cmd, 'curl');
    assert.equal(call.args[0], '-q');
    assert.ok(call.args.includes('GET'));
    assert.equal(call.args.includes('-k'), false);
    assert.equal(call.args.includes('-L'), false);
  }
});
