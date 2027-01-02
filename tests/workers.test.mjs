import test from 'node:test';
import assert from 'node:assert/strict';
import { workersInSpace, workerRows, resolveWorkerAction, workerActions } from '../mods/workers/model.js';
import { isAgyWorker, parseAgyQuota, agyCliPath } from '../mods/workers/agy-quota.js';

test('parked root keeps its identity in Workers after its original tab disappears', () => {
  const space = { id: 'sp-a', tabs: [{ id: 'ta', active: true }] };
  const terminal = { address: 't1', state: 'live', created_ms: 100, status: 'working' };
  const other = { address: 't2', parent: 't1', state: 'live' };
  const parked = { t1: { space: 'sp-a', created: 100, name: 'Build agent' } };
  const [agent, child] = workersInSpace(space, [], [], [terminal, other], parked);
  assert.equal(agent?.address, 't1');
  assert.equal(agent.name, 'Build agent');
  assert.equal(agent.pane, null);
  assert.equal(agent.status, 'working');
  assert.equal(child.parent, 't1');
  assert.deepEqual(workersInSpace({ ...space, id: 'sp-b' }, [], [], [terminal, other], parked), []);
  assert.deepEqual(workerActions(agent, 'ta').map(a => a.id), ['open', 'peek', 'close']);
  assert.equal(workerRows(space, [agent, child]).groups[0].tab.name, 'Background');

  const resolve = (action, current = terminal, panes = [], active = space) =>
    resolveWorkerAction(action, 't1', 'sp-a', active, [], panes, [current, other], parked);
  assert.equal(resolve('open').command, 'terminal.keep');
  assert.equal(resolve('peek').command, 'terminal.peek');
  assert.equal(resolve('close').command, 'terminal.kill');
  assert.deepEqual(resolve('close').args, { terminal: 't1' });
  assert.equal(resolve('close', { ...terminal, state: 'finished' }).ok, false);
  assert.equal(resolve('close', { ...terminal, created_ms: 999 }).ok, false);
  assert.equal(resolve('close', terminal, [], { ...space, id: 'sp-b' }).ok, false);
  assert.equal(resolve('close', terminal, [{ tab: 'ta', pane: 'p1', terminal: 't1', program: { agent: true } }]).ok, false);
});

test('distinguishes direct vs delegated workers, pane target, and live descendants', () => {
  const space = { id: 'sp-a', tabs: [{ id: 'ta' }, { id: 'tb' }] };
  const agents = [
    {
      address: 't1',
      space: 'sp-a',
      tab: 'ta',
      status: 'working',
      since: 1000,
      title: 'Implement API',
      program: { name: 'Claude Code', agent: true, shell: false },
    },
    {
      address: 't3',
      space: 'sp-a',
      tab: 'tb',
      status: 'blocked',
      since: 2000,
      title: 'Needs approval',
      program: { name: 'Codex', agent: true, shell: false },
    },
    {
      address: 'helper-osc',
      space: 'sp-a',
      tab: 'ta',
      status: 'done',
      since: 3000,
      title: 'Subagent finished',
      program: { name: 'Claude Code', agent: true, shell: false },
    },
  ];
  const panes = [
    { terminal: 't1', tab: 'ta', pane: 'p1', title: 'Pane 1' },
    { terminal: 't3', tab: 'tb', pane: 'p3', title: 'Pane 3' },
  ];
  const terminals = [
    { address: 't1', state: 'live' },
    { address: 't3', state: 'live' },
    { address: 'helper', parent: 't1', state: 'live', status: 'working', title: 'Subtask A' },
    { address: 'leaf', parent: 'helper', state: 'live' },
    { address: 'helper-osc', parent: 't1', state: 'live' },
    { address: 'dead', parent: 't1', state: 'finished', status: 'done' },
  ];

  const result = workersInSpace(space, agents, panes, terminals);
  assert.deepEqual(
    result.map((w) => w.address).sort(),
    ['helper', 'helper-osc', 'leaf', 't1', 't3'],
  );

  const byAddr = new Map(result.map((w) => [w.address, w]));
  assert.equal(byAddr.get('t1').kind, 'direct');
  assert.equal(byAddr.get('t1').pane, 'p1');
  assert.equal(byAddr.get('t1').parent, null);

  assert.equal(byAddr.get('t3').kind, 'direct');
  assert.equal(byAddr.get('t3').pane, 'p3');
  assert.equal(byAddr.get('t3').parent, null);

  assert.equal(byAddr.get('helper').kind, 'delegated');
  assert.equal(byAddr.get('helper').parent, 't1');
  assert.equal(byAddr.get('helper').tab, 'ta');
  assert.equal(byAddr.get('helper').pane, null);

  assert.equal(byAddr.get('leaf').kind, 'delegated');
  assert.equal(byAddr.get('leaf').parent, 'helper');
  assert.equal(byAddr.get('leaf').tab, 'ta');
  assert.equal(byAddr.get('leaf').pane, null);

  assert.equal(byAddr.get('helper-osc').kind, 'delegated');
  assert.equal(byAddr.get('helper-osc').parent, 't1');
  assert.equal(byAddr.get('helper-osc').pane, null);
});

test('enforces space scope, cross-space exclusion, deduplication, and same-tab parent edge', () => {
  assert.deepEqual(workersInSpace(null, [], [], []), []);

  const space = { id: 'sp-a', tabs: [{ id: 'ta' }, { id: 'tb' }] };
  const agents = [
    { address: 't1', space: 'sp-a', tab: 'ta', status: 'working', since: 10 },
    { address: 't2', space: 'sp-b', tab: 'tc', status: 'working', since: 20 },
    { address: 'cross', space: 'sp-b', tab: 'tc', status: 'idle', since: 30 },
    { address: 't3', space: 'sp-a', tab: 'tb', status: 'idle', since: 40 },
  ];
  const panes = [
    { terminal: 't1', tab: 'ta', pane: 'p1', program: { name: 'Codex', agent: true } },
    { terminal: 't3', tab: 'tb', pane: 'p3', program: { name: 'Codex', agent: true } },
    { terminal: 'cross-pane', tab: 'tc', pane: 'pc', program: { name: 'Codex', agent: true } },
  ];
  const terminals = [
    { address: 't1', state: 'live' },
    { address: 't2', state: 'live' },
    { address: 'other', parent: 't2', state: 'live' },
    { address: 'cross', parent: 't1', state: 'live' },
    { address: 'cross-pane', parent: 't1', state: 'live' },
    { address: 't3', parent: 't1', state: 'live' },
  ];

  const result = workersInSpace(space, agents, panes, terminals);
  assert.deepEqual(result.map((w) => w.address).sort(), ['t1', 't3']);

  const t3 = result.find((w) => w.address === 't3');
  assert.equal(t3.tab, 'tb');
  assert.equal(t3.parent, null);
  assert.equal(t3.kind, 'delegated');
});

test('handles orphan parents and cyclic parent chains without infinite loops', () => {
  const space = { id: 'sp-a', tabs: [{ id: 'ta' }] };
  const agents = [
    { address: 't1', space: 'sp-a', tab: 'ta', status: 'working' },
    { address: 'orphan-direct', space: 'sp-a', tab: 'ta', status: 'idle' },
  ];
  const panes = [{ terminal: 't1', tab: 'ta', pane: 'p1' }];
  const terminals = [
    { address: 't1', parent: 'cyc-a', state: 'live' },
    { address: 'orphan-direct', parent: 'missing-parent', state: 'live' },
    { address: 'orphan-stray', parent: 'missing-parent', state: 'live' },
    { address: 'cyc-unrooted-1', parent: 'cyc-unrooted-2', state: 'live' },
    { address: 'cyc-unrooted-2', parent: 'cyc-unrooted-1', state: 'live' },
    { address: 'cyc-a', parent: 't1', state: 'live' },
  ];

  const result = workersInSpace(space, agents, panes, terminals);
  assert.deepEqual(
    result.map((w) => w.address).sort(),
    ['cyc-a', 'orphan-direct', 't1'],
  );

  const byAddr = new Map(result.map((w) => [w.address, w]));
  assert.equal(byAddr.get('orphan-direct').kind, 'delegated');
  assert.equal(byAddr.get('orphan-direct').parent, null);
  assert.equal(byAddr.get('cyc-a').kind, 'delegated');
  assert.equal(byAddr.get('cyc-a').parent, 't1');
});

test('isolates remote machine workers from local workers', () => {
  const localSpace = { id: 'sp-local', machine: null, tabs: [{ id: 'ta' }] };
  const remoteSpace = { id: 'vps/sp-remote', machine: 'vps', tabs: [{ id: 'vps/tr' }] };
  const agents = [
    { address: 't1', space: 'sp-local', tab: 'ta', status: 'working' },
    { address: 'vps/t1', space: 'vps/sp-remote', tab: 'vps/tr', status: 'idle' },
  ];
  const panes = [
    { terminal: 't1', tab: 'ta', pane: 'p1' },
    { terminal: 'vps/t1', tab: 'vps/tr', pane: 'vps/p1' },
  ];
  const terminals = [
    { address: 't1', state: 'live' },
    { address: 'helper', parent: 't1', state: 'live' },
    { address: 'vps/t1', state: 'live' },
    { address: 'vps/helper', parent: 'vps/t1', state: 'live' },
  ];

  const localWorkers = workersInSpace(localSpace, agents, panes, terminals);
  const remoteWorkers = workersInSpace(remoteSpace, agents, panes, terminals);

  assert.deepEqual(localWorkers.map((w) => w.address).sort(), ['helper', 't1']);
  assert.deepEqual(remoteWorkers.map((w) => w.address).sort(), ['vps/helper', 'vps/t1']);
  assert.equal(remoteWorkers.find((w) => w.address === 'vps/t1').kind, 'direct');
  assert.equal(remoteWorkers.find((w) => w.address === 'vps/helper').kind, 'delegated');
  assert.equal(remoteWorkers.find((w) => w.address === 'vps/helper').parent, 'vps/t1');
});

test('excludes plain shells and includes recognized agent panes without OSC', () => {
  const space = { id: 'sp-a', tabs: [{ id: 'ta' }] };
  const agents = [];
  const panes = [
    {
      terminal: 'shell-pane',
      tab: 'ta',
      pane: 'p-shell',
      title: 'pwsh',
      program: { name: 'pwsh', shell: true, agent: false },
    },
    {
      terminal: 'codex-pane',
      tab: 'ta',
      pane: 'p-codex',
      title: 'Codex review',
      program: { name: 'Codex', shell: false, agent: true },
    },
  ];
  const terminals = [
    { address: 'shell-pane', state: 'live', program: { name: 'pwsh', shell: true, agent: false } },
    { address: 'stray-shell', state: 'live', program: { name: 'bash', shell: true, agent: false } },
    { address: 'codex-pane', state: 'live', program: { name: 'Codex', shell: false, agent: true } },
  ];

  const result = workersInSpace(space, agents, panes, terminals);
  assert.deepEqual(result.map((w) => w.address), ['codex-pane']);
  assert.equal(result[0].kind, 'direct');
  assert.equal(result[0].status, 'unknown');
  assert.equal(result[0].pane, 'p-codex');
  assert.equal(result[0].title, 'Codex review');
});

test('maps worker titles and status values faithfully', () => {
  const space = { id: 'sp-a', tabs: [{ id: 'ta' }] };
  const agents = [
    { address: 'w-work', space: 'sp-a', tab: 'ta', status: 'working', since: 100, title: 'Agent title' },
    { address: 'w-err', space: 'sp-a', tab: 'ta', status: 'done', since: null, title: '' },
  ];
  const panes = [
    { terminal: 'w-work', tab: 'ta', pane: 'p1', title: 'Pane fallback' },
    { terminal: 'w-err', tab: 'ta', pane: 'p2', title: 'Pane title' },
    { terminal: 'w-raw', tab: 'ta', pane: 'p3', title: '', program: { name: 'Pi', agent: true } },
  ];
  const terminals = [
    { address: 'w-work', state: 'live', title: 'Terminal fallback' },
    { address: 'w-err', state: 'live', title: 'Terminal fallback' },
    { address: 'w-raw', state: 'live', status: 'error', title: 'Terminal title' },
    { address: 'w-bad', parent: 'w-work', state: 'live', status: 'bogus' },
  ];

  const result = workersInSpace(space, agents, panes, terminals);
  const byAddr = new Map(result.map((w) => [w.address, w]));

  assert.equal(byAddr.get('w-work').status, 'working');
  assert.equal(byAddr.get('w-work').title, 'Agent title');
  assert.equal(byAddr.get('w-work').since, 100);

  assert.equal(byAddr.get('w-err').status, 'done');
  assert.equal(byAddr.get('w-err').title, 'Pane title');
  assert.equal(byAddr.get('w-err').since, null);

  assert.equal(byAddr.get('w-raw').status, 'blocked');
  assert.equal(byAddr.get('w-raw').title, 'Terminal title');

  assert.equal(byAddr.get('w-bad').status, 'unknown');
  assert.equal(byAddr.get('w-bad').title, '');
});

test('workerRows builds tab tree, preserves unfiltered counts, and resolveWorkerAction verifies live targets', () => {
  const space = {
    id: 'sp-a',
    tabs: [
      { id: 'ta', name: 'Main', named: true },
      { id: 'tb', name: '2', named: false },
    ],
  };
  const agents = [
    { address: 't1', space: 'sp-a', tab: 'ta', status: 'idle' },
  ];
  const panes = [
    { terminal: 't1', tab: 'ta', pane: 'p1' },
  ];
  const terminals = [
    { address: 't1', state: 'live' },
    { address: 'helper', parent: 't1', state: 'live', status: 'working' },
  ];

  const workers = workersInSpace(space, agents, panes, terminals);
  const all = workerRows(space, workers, 'all');
  assert.equal(all.counts.total, 2);
  assert.equal(all.counts.working, 1);
  assert.equal(all.counts.idle, 1);
  assert.deepEqual(
    all.groups[0].rows.map((r) => [r.worker.address, r.depth]),
    [['t1', 0], ['helper', 1]],
  );

  const onlyWorking = workerRows(space, workers, 'working');
  assert.equal(onlyWorking.counts.total, 2);
  assert.deepEqual(
    onlyWorking.groups[0].rows.map((r) => [r.worker.address, r.depth, r.worker.kind]),
    [['helper', 0, 'delegated']],
  );

  const openPane = resolveWorkerAction('open', 't1', 'sp-a', space, agents, panes, terminals);
  assert.equal(openPane.ok, true);
  assert.equal(openPane.command, 'pane.focus');
  assert.deepEqual(openPane.args, { terminal: 't1' });

  const openHelper = resolveWorkerAction('open', 'helper', 'sp-a', space, agents, panes, terminals);
  assert.equal(openHelper.ok, true);
  assert.equal(openHelper.command, 'terminal.peek');
  assert.deepEqual(openHelper.args, { terminal: 'helper' });

  const peekPane = resolveWorkerAction('peek', 't1', 'sp-a', space, agents, panes, terminals);
  assert.equal(peekPane.ok, true);
  assert.equal(peekPane.command, 'terminal.peek');

  const staleSpace = resolveWorkerAction('open', 't1', 'sp-other', space, agents, panes, terminals);
  assert.equal(staleSpace.ok, false);
});

test('workerActions returns Peek only for pane-less workers and Open terminal + Peek for pane-backed workers', () => {
  assert.deepEqual(
    workerActions({ address: 'helper', pane: null }),
    [{ id: 'peek', label: 'Peek' }],
  );
  assert.deepEqual(
    workerActions({ address: 'helper-no-pane-prop' }),
    [{ id: 'peek', label: 'Peek' }],
  );
  assert.deepEqual(
    workerActions({ address: 't1', pane: 'p1' }),
    [
      { id: 'open', label: 'Open terminal' },
      { id: 'peek', label: 'Peek' },
    ],
  );
});

test('isAgyWorker matches only local canonical program key or OSC app antigravity/agy, never name, and rejects remote addresses', () => {
  assert.equal(isAgyWorker({ address: 't1', program: { key: 'antigravity', name: 'Antigravity', agent: true } }), true);
  assert.equal(isAgyWorker({ address: 't2', program: { key: 'agy', name: 'AGY', agent: true } }), true);
  assert.equal(isAgyWorker({ address: 't3', app: 'antigravity' }), true);
  assert.equal(isAgyWorker({ address: 't4', app: 'agy' }), true);

  // Never match on worker name, title, or display program.name without canonical key / OSC app.
  assert.equal(isAgyWorker({ address: 't5', name: 'Antigravity' }), false);
  assert.equal(isAgyWorker({ address: 't6', name: 'agy', title: 'AGY' }), false);
  assert.equal(isAgyWorker({ address: 't7', name: 'Antigravity', program: { key: 'codex', name: 'Codex' } }), false);
  assert.equal(isAgyWorker({ address: 't8', program: { name: 'Antigravity', agent: true } }), false);
  assert.equal(isAgyWorker({ address: 't9', program: { name: 'AGY', agent: true } }), false);
  assert.equal(isAgyWorker({ address: 't10', program: { key: 'claude', name: 'Claude Code' }, app: 'claude' }), false);

  // Reject remote machine-prefixed addresses even when program key or OSC app matches.
  assert.equal(isAgyWorker({ address: 'vps/t1', program: { key: 'antigravity', name: 'Antigravity' } }), false);
  assert.equal(isAgyWorker({ address: 'vps/t2', app: 'agy' }), false);

  assert.equal(isAgyWorker(null), false);
  assert.equal(isAgyWorker({ program: { key: 'agy' } }), false);
});

test('parseAgyQuota parses structured SUCCESS usage groups with 5h/weekly, preserves zero, ignores malformed, and never scrapes response text', () => {
  const validPayload = {
    status: 'SUCCESS',
    response: '5h: 99% remaining',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini',
            buckets: [
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.75,
                reset_time: '2026-12-28T20:00:00Z',
              },
              {
                id: 'gemini-weekly',
                window: 'weekly',
                remaining_fraction: 0,
                reset_time: '2027-01-01T00:00:00Z',
              },
            ],
          },
          {
            name: 'Claude',
            buckets: [
              {
                id: 'claude-5h',
                window: '5h',
                remaining_fraction: 1,
                reset_time: '2026-12-28T21:00:00Z',
              },
              {
                id: 'bad-window',
                window: 'monthly',
                remaining_fraction: 0.5,
                reset_time: '2027-01-01T00:00:00Z',
              },
              {
                id: 'bad-neg',
                window: 'weekly',
                remaining_fraction: -0.1,
                reset_time: '2027-01-01T00:00:00Z',
              },
              {
                id: 'bad-over',
                window: 'weekly',
                remaining_fraction: 1.2,
                reset_time: '2027-01-01T00:00:00Z',
              },
              {
                id: 'bad-str',
                window: 'weekly',
                remaining_fraction: '0.5',
                reset_time: '2027-01-01T00:00:00Z',
              },
              {
                id: 'bad-nan',
                window: 'weekly',
                remaining_fraction: Number.NaN,
                reset_time: '2027-01-01T00:00:00Z',
              },
              null,
            ],
          },
          {
            name: 'AllMalformedGroup',
            buckets: [
              {
                id: 'bad-only',
                window: 'daily',
                remaining_fraction: 0.4,
                reset_time: '2026-12-29T00:00:00Z',
              },
            ],
          },
          {
            name: 'BadBucketsType',
            buckets: 'invalid',
          },
        ],
      },
    },
  };

  const parsed = parseAgyQuota(validPayload);
  assert.ok(parsed && Array.isArray(parsed.groups));
  assert.equal(parsed.groups.length, 2);

  assert.equal(parsed.groups[0].name, 'Gemini');
  assert.equal(parsed.groups[0].buckets.length, 2);
  assert.equal(parsed.groups[0].buckets[0].id, 'gemini-5h');
  assert.equal(parsed.groups[0].buckets[0].window, '5h');
  assert.equal(parsed.groups[0].buckets[0].remaining_fraction, 0.75);
  assert.equal(parsed.groups[0].buckets[0].reset_time, '2026-12-28T20:00:00Z');

  assert.equal(parsed.groups[0].buckets[1].id, 'gemini-weekly');
  assert.equal(parsed.groups[0].buckets[1].window, 'weekly');
  assert.equal(parsed.groups[0].buckets[1].remaining_fraction, 0);
  assert.equal(parsed.groups[0].buckets[1].reset_time, '2027-01-01T00:00:00Z');

  assert.equal(parsed.groups[1].name, 'Claude');
  assert.equal(parsed.groups[1].buckets.length, 1);
  assert.equal(parsed.groups[1].buckets[0].id, 'claude-5h');
  assert.equal(parsed.groups[1].buckets[0].window, '5h');
  assert.equal(parsed.groups[1].buckets[0].remaining_fraction, 1);

  const fromString = parseAgyQuota(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini',
            buckets: [
              { id: 'g-zero', window: '5h', remaining_fraction: 0, reset_time: '2026-12-28T20:00:00Z' },
            ],
          },
        ],
      },
    },
  }));
  assert.ok(fromString && Array.isArray(fromString.groups));
  assert.equal(fromString.groups[0].buckets[0].remaining_fraction, 0);

  // Reject non-SUCCESS status, non-usage command, missing data, or text-only response (no scraping).
  assert.equal(parseAgyQuota({
    status: 'ERROR',
    response: '5h: 80% remaining, weekly: 50% remaining',
    command: validPayload.command,
  }), null);
  assert.equal(parseAgyQuota({
    status: 'SUCCESS',
    response: '5h: 80% remaining, weekly: 50% remaining',
    command: { name: 'status', data: validPayload.command.data },
  }), null);
  assert.equal(parseAgyQuota({
    status: 'SUCCESS',
    response: '5h: 80% remaining, weekly: 50% remaining',
    command: { name: 'usage', data: { groups: [] } },
  }), null);
  assert.equal(parseAgyQuota('not valid json'), null);
  assert.equal(parseAgyQuota(null), null);
});

test('workersInSpace preserves OSC app field and agyCliPath resolves Windows absolute path vs non-Windows PATH', () => {
  const space = { id: 'sp-a', tabs: [{ id: 'ta' }] };
  const workers = workersInSpace(
    space,
    [{ address: 't1', space: 'sp-a', tab: 'ta', status: 'working', app: 'agy' }],
    [],
    [{ address: 't1', state: 'live' }],
  );
  assert.equal(workers.length, 1);
  assert.equal(isAgyWorker(workers[0]), true);

  assert.equal(agyCliPath('C:\\Users\\zero', 'windows'), 'C:\\Users\\zero/AppData/Local/agy/bin/agy.exe');
  assert.equal(agyCliPath('C:/Users/example/', 'windows'), 'C:/Users/example/AppData/Local/agy/bin/agy.exe');
  assert.equal(agyCliPath('', 'windows'), null);
  assert.equal(agyCliPath('/Users/zero', 'macos'), 'agy');
});

test('workerActions suppresses actions for direct Hermes with pane on active tab while preserving inactive, delegated, AGY, and display-name Hermes', () => {
  const both = [
    { id: 'open', label: 'Open terminal' },
    { id: 'peek', label: 'Peek' },
  ];
  const peekOnly = [{ id: 'peek', label: 'Peek' }];

  // Direct canonical Hermes (via program.key or app) with pane on active tab -> []
  assert.deepEqual(
    workerActions(
      { address: 't1', kind: 'direct', tab: 'ta', pane: 'p1', program: { key: 'hermes', name: 'Hermes', agent: true } },
      'ta',
    ),
    [],
  );
  assert.deepEqual(
    workerActions(
      { address: 't2', kind: 'direct', tab: 'ta', pane: 'p2', app: 'hermes' },
      'ta',
    ),
    [],
  );

  // Same direct Hermes in inactive tab keeps both actions.
  assert.deepEqual(
    workerActions(
      { address: 't3', kind: 'direct', tab: 'tb', pane: 'p3', program: { key: 'hermes', name: 'Hermes', agent: true } },
      'ta',
    ),
    both,
  );

  // Delegated Hermes on active tab keeps actions.
  assert.deepEqual(
    workerActions(
      { address: 't4', kind: 'delegated', tab: 'ta', pane: 'p4', app: 'hermes' },
      'ta',
    ),
    both,
  );

  // Hidden / pane-less AGY worker keeps Peek only.
  assert.deepEqual(
    workerActions(
      { address: 't5', kind: 'delegated', tab: 'ta', pane: null, app: 'agy' },
      'ta',
    ),
    peekOnly,
  );

  // Display-name "Hermes" without canonical app or program.key is unaffected.
  assert.deepEqual(
    workerActions(
      { address: 't6', kind: 'direct', tab: 'ta', pane: 'p6', name: 'Hermes', program: { name: 'Hermes', agent: true } },
      'ta',
    ),
    both,
  );
});

test('resolveWorkerAction rejects open and peek for active-tab direct Hermes but allows inactive-tab Hermes', () => {
  const space = {
    id: 'sp-a',
    tabs: [
      { id: 'ta', name: 'Main', named: true, active: true },
      { id: 'tb', name: 'Secondary', named: true, active: false },
    ],
  };
  const agents = [
    {
      address: 't-hermes-active',
      space: 'sp-a',
      tab: 'ta',
      status: 'working',
      app: 'hermes',
      program: { key: 'hermes', name: 'Hermes', agent: true },
    },
    {
      address: 't-hermes-inactive',
      space: 'sp-a',
      tab: 'tb',
      status: 'idle',
      program: { key: 'hermes', name: 'Hermes', agent: true },
    },
    {
      address: 't-display-hermes',
      space: 'sp-a',
      tab: 'ta',
      status: 'idle',
      program: { name: 'Hermes', agent: true },
    },
  ];
  const panes = [
    { terminal: 't-hermes-active', tab: 'ta', pane: 'p1', program: { key: 'hermes', name: 'Hermes', agent: true } },
    { terminal: 't-hermes-inactive', tab: 'tb', pane: 'p2', program: { key: 'hermes', name: 'Hermes', agent: true } },
    { terminal: 't-hermes-delegated', tab: 'ta', pane: 'p3', program: { key: 'hermes', name: 'Hermes', agent: true } },
    { terminal: 't-display-hermes', tab: 'ta', pane: 'p4', name: 'Hermes', program: { name: 'Hermes', agent: true } },
  ];
  const terminals = [
    { address: 't-hermes-active', state: 'live' },
    { address: 't-hermes-inactive', state: 'live' },
    { address: 't-hermes-delegated', parent: 't-hermes-active', state: 'live' },
    { address: 't-agy', parent: 't-hermes-active', state: 'live', program: { key: 'agy', name: 'Antigravity', agent: true } },
    { address: 't-display-hermes', state: 'live', name: 'Hermes' },
  ];

  // Active-tab direct Hermes cannot be opened or peeked.
  const openActive = resolveWorkerAction('open', 't-hermes-active', 'sp-a', space, agents, panes, terminals);
  assert.equal(openActive.ok, false);
  const peekActive = resolveWorkerAction('peek', 't-hermes-active', 'sp-a', space, agents, panes, terminals);
  assert.equal(peekActive.ok, false);

  // Inactive-tab direct Hermes can be opened and peeked.
  const openInactive = resolveWorkerAction('open', 't-hermes-inactive', 'sp-a', space, agents, panes, terminals);
  assert.equal(openInactive.ok, true);
  assert.equal(openInactive.command, 'pane.focus');
  assert.deepEqual(openInactive.args, { terminal: 't-hermes-inactive' });

  const peekInactive = resolveWorkerAction('peek', 't-hermes-inactive', 'sp-a', space, agents, panes, terminals);
  assert.equal(peekInactive.ok, true);
  assert.equal(peekInactive.command, 'terminal.peek');
  assert.deepEqual(peekInactive.args, { terminal: 't-hermes-inactive' });

  // Delegated Hermes, pane-less AGY, and display-name Hermes remain actionable on active tab.
  const openDelegated = resolveWorkerAction('open', 't-hermes-delegated', 'sp-a', space, agents, panes, terminals);
  assert.equal(openDelegated.ok, true);
  assert.equal(openDelegated.command, 'pane.focus');

  const openAgy = resolveWorkerAction('open', 't-agy', 'sp-a', space, agents, panes, terminals);
  assert.equal(openAgy.ok, true);
  assert.equal(openAgy.command, 'terminal.peek');

  const openDisplay = resolveWorkerAction('open', 't-display-hermes', 'sp-a', space, agents, panes, terminals);
  assert.equal(openDisplay.ok, true);
  assert.equal(openDisplay.command, 'pane.focus');
});

test('workersInSpace uses validated terminal.labels["personal.worker-name"] for delegated children only, not identity or parent', () => {
  const space = {
    id: 'sp-a',
    tabs: [{ id: 'ta', name: 'Main', named: true, active: true }],
  };
  const agents = [
    {
      address: 't-direct',
      space: 'sp-a',
      tab: 'ta',
      status: 'working',
      program: { key: 'claude', name: 'Claude Code', agent: true },
    },
    {
      address: 'child-pane',
      space: 'sp-a',
      tab: 'ta',
      status: 'working',
      pane_name: 'Agent Pane Fallback',
      program: { key: 'codex', name: 'Codex', agent: true },
    },
  ];
  const panes = [
    {
      terminal: 't-direct',
      tab: 'ta',
      pane: 'p-direct',
      name: 'Direct Pane Name',
      program: { key: 'claude', name: 'Claude Code', agent: true },
    },
    {
      terminal: 'child-pane',
      tab: 'ta',
      pane: 'p-child',
      name: 'Child Pane Fallback',
      program: { key: 'codex', name: 'Codex', agent: true },
    },
  ];
  const exact32 = 'w'.repeat(32);
  const terminals = [
    {
      address: 't-direct',
      state: 'live',
      name: 'Direct Terminal Name',
      labels: { 'personal.worker-name': 'DirectLabelIgnored' },
    },
    {
      address: 'child-trimmed',
      parent: 't-direct',
      state: 'live',
      name: 'Fallback Child Name',
      program: { name: 'Codex', agent: true },
      labels: { 'personal.worker-name': '  Code Reviewer  ' },
    },
    {
      address: 'child-32',
      parent: 't-direct',
      state: 'live',
      name: 'Fallback 32',
      labels: { 'personal.worker-name': exact32 },
    },
    {
      address: 'child-pane',
      parent: 't-direct',
      state: 'live',
      labels: { 'personal.worker-name': 'Delegated Pane Child' },
    },
    {
      address: 'grandchild',
      parent: 'child-trimmed',
      state: 'live',
      name: 'Grandchild Fallback',
      labels: { 'personal.worker-name': 'Leaf Runner' },
    },
    {
      address: 'stray-by-label',
      parent: 'Code Reviewer',
      state: 'live',
      name: 'Must Not Match Parent By Label',
    },
    {
      address: 'stray-by-direct-label',
      parent: 'DirectLabelIgnored',
      state: 'live',
      name: 'Must Not Match Direct By Label',
    },
  ];

  const workers = workersInSpace(space, agents, panes, terminals);
  assert.deepEqual(
    workers.map((w) => w.address).sort(),
    ['child-32', 'child-pane', 'child-trimmed', 'grandchild', 't-direct'],
  );

  const byAddr = new Map(workers.map((w) => [w.address, w]));

  // Direct workers keep existing name even when personal.worker-name label is present.
  assert.equal(byAddr.get('t-direct').kind, 'direct');
  assert.equal(byAddr.get('t-direct').name, 'Direct Pane Name');
  assert.equal(byAddr.get('t-direct').parent, null);

  // Delegated children use validated trimmed label as display name, preserving address and parent address.
  assert.equal(byAddr.get('child-trimmed').kind, 'delegated');
  assert.equal(byAddr.get('child-trimmed').address, 'child-trimmed');
  assert.equal(byAddr.get('child-trimmed').parent, 't-direct');
  assert.equal(byAddr.get('child-trimmed').name, 'Code Reviewer');

  assert.equal(byAddr.get('child-32').kind, 'delegated');
  assert.equal(byAddr.get('child-32').name, exact32);

  assert.equal(byAddr.get('child-pane').kind, 'delegated');
  assert.equal(byAddr.get('child-pane').parent, 't-direct');
  assert.equal(byAddr.get('child-pane').name, 'Delegated Pane Child');

  assert.equal(byAddr.get('grandchild').kind, 'delegated');
  assert.equal(byAddr.get('grandchild').parent, 'child-trimmed');
  assert.equal(byAddr.get('grandchild').name, 'Leaf Runner');

  // Tree building and actions still resolve by terminal address, never display name.
  const rows = workerRows(space, workers, 'all');
  const trimmedIdx = rows.groups[0].rows.findIndex((r) => r.worker.address === 'child-trimmed');
  const grandIdx = rows.groups[0].rows.findIndex((r) => r.worker.address === 'grandchild');
  assert.ok(trimmedIdx >= 0 && grandIdx === trimmedIdx + 1);
  assert.equal(rows.groups[0].rows[trimmedIdx].depth, 1);
  assert.equal(rows.groups[0].rows[grandIdx].depth, 2);

  const peekByAddr = resolveWorkerAction('peek', 'child-trimmed', 'sp-a', space, agents, panes, terminals);
  assert.equal(peekByAddr.ok, true);
  assert.deepEqual(peekByAddr.args, { terminal: 'child-trimmed' });

  const peekByLabel = resolveWorkerAction('peek', 'Code Reviewer', 'sp-a', space, agents, panes, terminals);
  assert.equal(peekByLabel.ok, false);
});

test('workersInSpace rejects empty, oversized, non-string, or control-containing personal.worker-name labels and preserves existing names', () => {
  const space = { id: 'sp-a', tabs: [{ id: 'ta' }] };
  const agents = [{ address: 't1', space: 'sp-a', tab: 'ta', status: 'working' }];
  const panes = [{ terminal: 't1', tab: 'ta', pane: 'p1' }];

  const invalidCases = [
    ['c-empty', '', 'Existing Empty'],
    ['c-spaces', '    ', 'Existing Spaces'],
    ['c-over32', 'x'.repeat(33), 'Existing Over32'],
    ['c-lf', 'bad\nname', 'Existing LF'],
    ['c-cr', 'bad\rname', 'Existing CR'],
    ['c-tab', 'bad\tname', 'Existing Tab'],
    ['c-nul', 'bad\x00name', 'Existing NUL'],
    ['c-esc', 'bad\x1bname', 'Existing ESC'],
    ['c-del', 'bad\x7fname', 'Existing DEL'],
    ['c-c1', 'bad\u0085name', 'Existing C1'],
    ['c-num', 42, 'Existing Num'],
    ['c-null', null, 'Existing Null'],
    ['c-obj', { label: 'nested' }, 'Existing Obj'],
  ];

  const terminals = [
    { address: 't1', state: 'live' },
    ...invalidCases.map(([address, labelValue, fallbackName]) => ({
      address,
      parent: 't1',
      state: 'live',
      name: fallbackName,
      labels: { 'personal.worker-name': labelValue },
    })),
    {
      address: 'c-no-label-fallback-addr',
      parent: 't1',
      state: 'live',
      labels: { 'personal.worker-name': 'bad\nlabel' },
    },
  ];

  const workers = workersInSpace(space, agents, panes, terminals);
  const byAddr = new Map(workers.map((w) => [w.address, w]));

  for (const [address, , fallbackName] of invalidCases) {
    assert.equal(byAddr.get(address).name, fallbackName, `expected fallback name preserved for ${address}`);
  }
  assert.equal(byAddr.get('c-no-label-fallback-addr').name, 'c-no-label-fallback-addr');
});
