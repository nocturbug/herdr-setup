import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { PARKED_WORKERS_KEY, workersInSpace } from '../mods/workers/model.js';

const [tabsSource, paneSource, workersSource] = await Promise.all([
  readFile(new URL('../mods/personal-tabs/main.js', import.meta.url), 'utf8'),
  readFile(new URL('../mods/personal-pane/main.js', import.meta.url), 'utf8'),
  readFile(new URL('../mods/workers/main.js', import.meta.url), 'utf8'),
]);
const load = (source, context) =>
  vm.runInNewContext(
    source.replace(/^import .*;\r?$/gm, '').replace('export default class', '(class') + ')',
    { ...context },
  );

const FORBIDDEN_COMMANDS = new Set([
  'tab.close',
  'pane.close',
  'terminal.kill',
  'terminal.open',
  'pane.split',
  'space.close',
]);

function fixture({
  machine = null,
  sourceActive = false,
  destActive = false,
  plainSource = false,
  mixedSource = false,
  mixedDest = false,
  destFocusFirst = true,
  otherTab = true,
  otherAgent = false,
  deferFocus = false,
  failFocus = false,
} = {}) {
  const space = {
    id: 's1',
    active: true,
    machine,
    tabs: [
      { id: 'tab1', name: 'Source', named: true, active: sourceActive },
      { id: 'tab2', name: 'Dest', named: true, active: destActive },
      ...(otherTab ? [{ id: 'tab3', name: 'Other', named: true, active: !sourceActive && !destActive }] : []),
    ],
  };
  const extraSpaces = [];
  let panes = [
    {
      pane: 'p1',
      tab: 'tab1',
      terminal: 't1',
      program: plainSource
        ? { agent: false, shell: true, name: 'pwsh', key: 'shell' }
        : { agent: true, name: 'Hermes', key: 'hermes' },
      focused: sourceActive,
    },
    {
      pane: 'p2',
      tab: 'tab2',
      terminal: 't2',
      program: { agent: true, name: 'Codex', key: 'codex' },
      focused: destActive && destFocusFirst,
    },
  ];
  if (mixedSource) {
    panes.push({
      pane: 'shell-src',
      tab: 'tab1',
      terminal: 's-src',
      program: { agent: false, shell: true, name: 'pwsh', key: 'shell' },
      focused: false,
    });
  }
  if (mixedDest) {
    panes.push({
      pane: 'p2b',
      tab: 'tab2',
      terminal: 's-dst',
      program: { agent: false, shell: true, name: 'pwsh', key: 'shell' },
      focused: destActive && !destFocusFirst,
    });
  }
  if (otherTab) {
    panes.push({
      pane: 'p3',
      tab: 'tab3',
      terminal: 't3',
      program: otherAgent
        ? { agent: true, name: 'Gemini', key: 'gemini' }
        : { agent: false, shell: true, name: 'pwsh', key: 'shell' },
      focused: !sourceActive && !destActive,
    });
  }

  let terminals = panes.map(({ terminal }, i) => ({
    address: terminal,
    created_ms: 101 + i,
    state: 'live',
  }));
  const shared = new Map();
  const commands = [];
  const execCalls = [];
  const warnings = [];
  const overlaysOpened = [];
  const overlaysClosed = [];
  const nextCommandCalls = [];
  const commandQueue = [];
  let commandWaiter = null;
  const scrollCalls = [];
  const delayed = [];
  const pendingParks = [];
  const pendingKeeps = [];
  const pendingFocus = [];
  let attachSeq = 0;
  let now = 10_000;
  let currentProps = { overlay: 'popup-1' };
  let keepOverrideTab = null;

  const makeEl = (id = null) => {
    const el = {
      _id: id,
      _children: [],
      _trackedScroll: null,
      id(v) { el._id = v; return proxy; },
      when(cond, fn) { return cond ? fn(proxy) || proxy : proxy; },
      child(c) { el._children.push(c); return proxy; },
      children(arr) { el._children.push(...arr); return proxy; },
      track_scroll(s) { el._trackedScroll = s; return proxy; },
    };
    const proxy = new Proxy(el, {
      get(target, prop) {
        if (prop in target) return target[prop];
        return () => proxy;
      },
    });
    return proxy;
  };

  const cx = {
    timer: {
      after: (ms, fn) => {
        const entry = { ms, fn, canceled: false, cancel() { this.canceled = true; } };
        delayed.push(entry);
        return entry;
      },
    },
    focus_handle: () => ({ focus() {} }),
    spawn(fn) { fn(cx); },
    notify() {},
  };

  const allSpaces = () => [space, ...extraSpaces];
  const findSpaceOfTab = tabId => allSpaces().find(s => s.tabs.some(t => t.id === tabId));

  const context = {
    Date: { now: () => now },
    View: class {},
    div: () => makeEl('div'),
    svg: () => makeEl('svg'),
    image: () => makeEl('image'),
    PathBuilder: {},
    Background: {},
    Button: { new: id => makeEl(id) },
    h_flex: () => makeEl('h_flex'),
    v_flex: () => makeEl('v_flex'),
    ScrollHandle: { new: () => ({ scroll_to_item: idx => scrollCalls.push(idx) }) },
    home: () => '/home/user',
    checking: () => false,
    props: () => currentProps,
    theme: () => ({}),
    window: () => null,
    layout: () => null,
    settings: () => ({ zoom: 1 }),
    nextCommand: () => {
      nextCommandCalls.push(1);
      if (commandQueue.length) return Promise.resolve(commandQueue.shift());
      return new Promise(resolve => { commandWaiter = resolve; });
    },
    openOverlay: spec => { overlaysOpened.push(spec); return `overlay-${overlaysOpened.length}`; },
    closeOverlay: id => { overlaysClosed.push(id); return null; },
    agents: () => [],
    spaces: allSpaces,
    panes: () => panes,
    terminals: () => terminals,
    shared: key => shared.get(key),
    setShared: (key, value) => shared.set(key, value),
    exec: (...args) => {
      execCalls.push(args);
      throw new Error('unexpected exec');
    },
    hc: (...args) => {
      execCalls.push(['hc', ...args]);
      throw new Error('unexpected hc');
    },
    notify: msg => warnings.push(msg?.title ?? String(msg)),
    run(command, args) {
      commands.push([command, args && { ...args }]);
      if (command === 'tab.select') {
        if (!deferFocus && !failFocus) {
          const targetSpace = findSpaceOfTab(args.id);
          if (targetSpace) targetSpace.tabs.forEach(t => { t.active = t.id === args.id; });
        } else {
          pendingFocus.push({ kind: 'tab', id: args.id });
        }
      } else if (command === 'pane.focus') {
        if (failFocus) return;
        if (deferFocus) {
          pendingFocus.push({ kind: 'pane', pane: args.pane });
          return;
        }
        const target = panes.find(p => p.pane === args.pane);
        if (target) {
          const targetSpace = findSpaceOfTab(target.tab);
          if (targetSpace) targetSpace.tabs.forEach(t => { t.active = t.id === target.tab; });
          panes.forEach(p => { p.focused = p.pane === args.pane; });
        }
      } else if (command === 'terminal.park') {
        const sourcePane = panes.find(p => p.terminal === args.terminal);
        pendingParks.push({ pane: sourcePane?.pane ?? null, terminal: args.terminal });
      } else if (command === 'terminal.keep') {
        assert.ok(['right', 'down'].includes(args.place), `expected keep place right/down, got ${args.place}`);
        assert.ok(!panes.some(p => p.terminal === args.terminal), 'terminal must be parked before terminal.keep');
        const focused = panes.find(p => p.focused);
        assert.ok(focused, 'a destination pane must be focused before terminal.keep');
        pendingKeeps.push({ terminal: args.terminal, place: args.place, tab: focused.tab });
      } else if (command === 'pane.swap') {
        const a = panes.find(p => p.pane === args.pane);
        const b = panes.find(p => p.pane === args.target);
        if (a && b && a.tab === b.tab) {
          const ia = panes.indexOf(a);
          const ib = panes.indexOf(b);
          panes[ia] = b;
          panes[ib] = a;
        }
      }
    },
  };

  const Tabs = load(tabsSource, context);
  const Pane = load(paneSource, context);
  const Workers = load(workersSource, {
    ...context,
    workersInSpace,
    workerRows: () => ({ counts: { total: 0, working: 0, blocked: 0, done: 0, idle: 0, unknown: 0, attention: 0 }, groups: [] }),
    resolveWorkerAction: (action, addr) => ({ ok: true, command: action === 'close' ? 'terminal.kill' : action === 'peek' ? 'terminal.peek' : 'pane.focus', args: { terminal: addr }, target: { address: addr, created: 101 } }),
    workerActions: () => [],
    activeTabIdOf: s => s?.tabs?.find(t => t.active)?.id ?? null,
    PARKED_WORKERS_KEY,
    isAgyWorker: () => false,
    parseAgyQuota: () => null,
    agyCliPath: () => null,
  });
  const tabs = new Tabs();
  const paneView = new Pane();
  const workersView = new Workers();

  return {
    tabs,
    Tabs,
    Pane,
    paneView,
    workersView,
    space,
    commands,
    execCalls,
    warnings,
    overlaysOpened,
    overlaysClosed,
    nextCommandCalls,
    scrollCalls,
    now: () => now,
    cx,
    sharedGet: key => shared.get(key),
    setProps(value) { currentProps = value; },
    emitCommand(cmd) {
      if (commandWaiter) {
        const resolve = commandWaiter;
        commandWaiter = null;
        resolve(cmd);
      } else {
        commandQueue.push(cmd);
      }
    },
    settleFocus() {
      const batch = pendingFocus.splice(0);
      for (const entry of batch) {
        if (entry.kind === 'tab') {
          const targetSpace = findSpaceOfTab(entry.id);
          if (targetSpace) targetSpace.tabs.forEach(t => { t.active = t.id === entry.id; });
        } else {
          const target = panes.find(p => p.pane === entry.pane);
          if (target) {
            const targetSpace = findSpaceOfTab(target.tab);
            if (targetSpace) targetSpace.tabs.forEach(t => { t.active = t.id === target.tab; });
            panes.forEach(p => { p.focused = p.pane === entry.pane; });
          }
        }
      }
      this.tick();
    },
    baseRequest(overrides = {}) {
      return {
        space: 's1',
        tab: 'tab1',
        pane: 'p1',
        terminal: 't1',
        created: 101,
        targetTab: 'tab2',
        targetPane: 'p2',
        direction: 'right',
        ...overrides,
      };
    },
    sendToTab(request = this.baseRequest()) {
      return tabs.sendToTab(request, cx);
    },
    clearPopupProps() {
      currentProps = undefined;
    },
    tick() {
      const batch = delayed.splice(0);
      for (const entry of batch) {
        if (!entry.canceled) entry.fn(cx);
      }
    },
    advance(ms) {
      now += ms;
    },
    settlePark() {
      const toPark = pendingParks.splice(0);
      panes = panes.filter(p => !toPark.some(entry => entry.pane === p.pane && entry.terminal === p.terminal));
      this.tick();
    },
    settleKeep() {
      const toKeep = pendingKeeps.splice(0);
      for (const entry of toKeep) {
        if (!terminals.some(t => t.address === entry.terminal && t.state === 'live')) continue;
        attachSeq += 1;
        const paneId = `attached-${attachSeq}`;
        panes.forEach(p => { p.focused = false; });
        panes.push({
          pane: paneId,
          tab: keepOverrideTab ?? entry.tab,
          terminal: entry.terminal,
          program: { agent: true, name: 'Hermes', key: 'hermes' },
          focused: true,
        });
      }
      keepOverrideTab = null;
      this.tick();
    },
    setKeepTargetTab(tabId) {
      keepOverrideTab = tabId;
    },
    addExtraTab(tabId, paneId, terminalId, createdMs, { name = tabId, agent = true } = {}) {
      space.tabs.push({ id: tabId, index: space.tabs.length + 1, name, named: true, active: false });
      panes.push({
        pane: paneId,
        tab: tabId,
        terminal: terminalId,
        program: agent
          ? { agent: true, name: 'Agent', key: 'agent' }
          : { agent: false, shell: true, name: 'pwsh', key: 'shell' },
        focused: false,
      });
      terminals.push({ address: terminalId, created_ms: createdMs, state: 'live' });
    },
    setSharedValue(key, value) {
      shared.set(key, value);
    },
    setTerminalCreated(address, createdMs) {
      terminals = terminals.map(t => (t.address === address ? { ...t, created_ms: createdMs } : t));
    },
    setTerminalState(address, state) {
      terminals = terminals.map(t => (t.address === address ? { ...t, state } : t));
    },
    reattach(address, pane = 'foreign-pane', tab = 'tab3') {
      panes.push({ pane, tab, terminal: address, program: { agent: true, name: 'Hermes', key: 'hermes' }, focused: false });
    },
    replacePaneTerminal(paneId, terminal) {
      panes = panes.map(p => (p.pane === paneId ? { ...p, terminal } : p));
    },
    movePaneToTab(paneId, tab) {
      panes = panes.map(p => (p.pane === paneId ? { ...p, tab } : p));
    },
    removePane(paneId) {
      panes = panes.filter(p => p.pane !== paneId);
    },
    switchToNewSpace(id = 's2') {
      space.active = false;
      extraSpaces.push({ id, active: true, machine: null, tabs: [{ id: `${id}-tab1`, active: true }] });
    },
    panes: () => panes,
    terminals: () => terminals,
    workers: () => workersInSpace(space, [], panes, terminals, shared.get(PARKED_WORKERS_KEY)),
    parkedRecord: address => shared.get(PARKED_WORKERS_KEY)?.[address],
  };
}

function assertNoForbidden(qa) {
  const forbidden = qa.commands.filter(([cmd]) => FORBIDDEN_COMMANDS.has(cmd));
  assert.deepEqual(forbidden, [], `unexpected forbidden commands: ${JSON.stringify(forbidden)}`);
  assert.deepEqual(qa.execCalls, [], `unexpected exec/hc calls: ${JSON.stringify(qa.execCalls)}`);
}

test('sendToTab moves from inactive source to inactive destination on the right and keeps the live terminal', () => {
  const qa = fixture();
  qa.sendToTab(qa.baseRequest({ direction: 'right' }));
  // Popup closes and source header disappears before park completes; Tabs owns the async move.
  qa.clearPopupProps();

  assert.deepEqual(qa.commands, [['terminal.park', { terminal: 't1' }]]);
  assert.equal(qa.parkedRecord('t1')?.created, 101);
  assert.equal(qa.parkedRecord('t1')?.space, 's1');

  qa.tick(); // Park is still pending; must not focus or keep yet.
  assert.deepEqual(qa.commands, [['terminal.park', { terminal: 't1' }]]);

  qa.settlePark();
  assert.equal(qa.workers().find(w => w.address === 't1')?.parked, true);
  assert.ok(qa.commands.some(([cmd, args]) => cmd === 'pane.focus' && args?.pane === 'p2'));
  assert.deepEqual(qa.commands.at(-1), ['terminal.keep', { terminal: 't1', place: 'right' }]);
  assert.ok(!qa.commands.some(([cmd]) => cmd === 'pane.swap'));

  qa.settleKeep();
  const attached = qa.panes().find(p => p.terminal === 't1');
  assert.equal(attached?.tab, 'tab2');
  assert.equal(attached?.pane, 'attached-1');
  assert.equal(qa.terminals().find(t => t.address === 't1')?.created_ms, 101);
  assert.ok(!qa.commands.some(([cmd]) => cmd === 'pane.swap'));
  assert.deepEqual(qa.warnings, []);
  assertNoForbidden(qa);
});

test('sendToTab moves below an inactive destination using a vertical split without swapping', () => {
  const qa = fixture({ sourceActive: true, destActive: false, otherTab: false });
  qa.sendToTab(qa.baseRequest({ direction: 'down' }));
  qa.settlePark();
  assert.ok(qa.commands.some(([cmd, args]) => cmd === 'pane.focus' && args?.pane === 'p2'));
  assert.deepEqual(qa.commands.at(-1), ['terminal.keep', { terminal: 't1', place: 'down' }]);

  qa.settleKeep();
  const attached = qa.panes().find(p => p.terminal === 't1');
  assert.equal(attached?.tab, 'tab2');
  assert.equal(attached?.pane, 'attached-1');
  assert.ok(!qa.commands.some(([cmd]) => cmd === 'pane.swap'));
  assert.deepEqual(qa.warnings, []);
  assertNoForbidden(qa);
});

test('sendToTab swaps explicit pane IDs after attachment settles for left and up', () => {
  for (const [direction, keepPlace] of [['left', 'right'], ['up', 'down']]) {
    const qa = fixture();
    qa.sendToTab(qa.baseRequest({ direction }));
    assert.deepEqual(qa.commands, [['terminal.park', { terminal: 't1' }]]);

    qa.settlePark();
    assert.deepEqual(qa.commands.at(-1), ['terminal.keep', { terminal: 't1', place: keepPlace }]);

    qa.tick(); // Keep is still deferred; must not swap before attachment.
    assert.ok(!qa.commands.some(([cmd]) => cmd === 'pane.swap'), `${direction} swapped before attachment`);

    qa.settleKeep();
    const swaps = qa.commands.filter(([cmd]) => cmd === 'pane.swap');
    assert.equal(swaps.length, 1, `${direction} should emit one explicit pane.swap`);
    const [, swapArgs] = swaps[0];
    assert.equal(swapArgs.direction, undefined);
    assert.deepEqual([swapArgs.pane, swapArgs.target].sort(), ['attached-1', 'p2']);
    assert.equal(qa.panes().find(p => p.terminal === 't1')?.tab, 'tab2');
    assert.deepEqual(qa.warnings, []);
    assertNoForbidden(qa);
  }
});

test('sendToTab targets explicit targetPane when destination tab is mixed', () => {
  const qa = fixture({ mixedDest: true, destActive: true, destFocusFirst: true, otherTab: false });
  qa.sendToTab(qa.baseRequest({ targetPane: 'p2b', direction: 'left' }));
  qa.settlePark();

  const focusCalls = qa.commands.filter(([cmd]) => cmd === 'pane.focus');
  assert.equal(focusCalls.at(-1)?.[1]?.pane, 'p2b');
  assert.deepEqual(qa.commands.at(-1), ['terminal.keep', { terminal: 't1', place: 'right' }]);

  qa.settleKeep();
  const swaps = qa.commands.filter(([cmd]) => cmd === 'pane.swap');
  assert.equal(swaps.length, 1);
  assert.equal(swaps[0][1].direction, undefined);
  assert.deepEqual([swaps[0][1].pane, swaps[0][1].target].sort(), ['attached-1', 'p2b']);
  assertNoForbidden(qa);
});

test('sendToTab rejects stale identity and stale source or target before parking', () => {
  const cases = [
    ['created mismatch', qa => qa.baseRequest({ created: 999 })],
    ['non-live terminal', qa => { qa.setTerminalState('t1', 'exited'); return qa.baseRequest(); }],
    ['source pane terminal changed', qa => { qa.replacePaneTerminal('p1', 'other'); return qa.baseRequest(); }],
    ['target pane removed', qa => { qa.removePane('p2'); return qa.baseRequest(); }],
    ['target pane in wrong tab', qa => { qa.movePaneToTab('p2', 'tab3'); return qa.baseRequest(); }],
    ['missing target tab', qa => qa.baseRequest({ targetTab: 'tab99' })],
    ['invalid direction', qa => qa.baseRequest({ direction: 'center' })],
  ];

  for (const [label, prepare] of cases) {
    const qa = fixture();
    const request = prepare(qa);
    qa.sendToTab(request);
    assert.deepEqual(qa.commands, [], `${label} should not dispatch commands`);
    assertNoForbidden(qa);
  }
});

test('sendToTab aborts between park dispatch and settlement if source identity changes or reattaches', () => {
  const cases = [
    ['identity changed', qa => qa.setTerminalCreated('t1', 999)],
    ['terminal exited', qa => qa.setTerminalState('t1', 'exited')],
    ['reattached elsewhere', qa => qa.reattach('t1', 'foreign-pane', 'tab3')],
  ];

  for (const [label, mutate] of cases) {
    const qa = fixture();
    qa.sendToTab(qa.baseRequest({ direction: 'left' }));
    mutate(qa);
    qa.settlePark();
    qa.settleKeep();
    assert.deepEqual(qa.commands, [['terminal.park', { terminal: 't1' }]], `${label} should abort after park`);
    assertNoForbidden(qa);
  }
});

test('sendToTab keeps the agent in Workers if destination becomes stale after park settles', () => {
  const cases = [
    ['target pane removed', qa => qa.removePane('p2')],
    ['space became remote', qa => { qa.space.machine = 'remote-host'; }],
    ['active space changed', qa => qa.switchToNewSpace('s2')],
  ];

  for (const [label, mutate] of cases) {
    const qa = fixture();
    qa.sendToTab(qa.baseRequest({ direction: 'right' }));
    mutate(qa);
    qa.settlePark();
    assert.deepEqual(qa.commands, [['terminal.park', { terminal: 't1' }]], `${label} should not keep terminal`);
    assert.equal(qa.workers().find(w => w.address === 't1')?.parked, true, `${label} should keep agent in Workers`);
    assert.ok(qa.warnings.length > 0, `${label} should warn`);
    assertNoForbidden(qa);
  }
});

test('sendToTab does not swap if destination or identity becomes stale while keep is deferred', () => {
  const cases = [
    ['left', 'target pane removed', qa => qa.removePane('p2')],
    ['up', 'identity changed', qa => qa.setTerminalCreated('t1', 999)],
    ['left', 'target pane moved tab', qa => qa.movePaneToTab('p2', 'tab3')],
  ];

  for (const [direction, label, mutate] of cases) {
    const qa = fixture();
    qa.sendToTab(qa.baseRequest({ direction }));
    qa.settlePark();
    assert.ok(qa.commands.some(([cmd]) => cmd === 'terminal.keep'));
    mutate(qa);
    qa.settleKeep();
    assert.ok(!qa.commands.some(([cmd]) => cmd === 'pane.swap'), `${label} should block pane.swap`);
    assertNoForbidden(qa);
  }
});

test('sendToTab rejects same tab, remote space, mixed source, and plain shell source', () => {
  const cases = [
    ['same tab', {}, qa => qa.baseRequest({ targetTab: 'tab1', targetPane: 'p1' })],
    ['remote space', { machine: 'remote-1' }, qa => qa.baseRequest()],
    ['mixed source', { mixedSource: true }, qa => qa.baseRequest()],
    ['plain source', { plainSource: true }, qa => qa.baseRequest()],
  ];

  for (const [label, options, makeRequest] of cases) {
    const qa = fixture(options);
    qa.sendToTab(makeRequest(qa));
    assert.deepEqual(qa.commands, [], `${label} should not dispatch commands`);
    assertNoForbidden(qa);
  }
});

test('sendToTab rejects duplicate and overlapping in-flight requests and releases after completion', () => {
  const qa = fixture({ otherAgent: true });
  assert.equal(qa.sendToTab(qa.baseRequest({ direction: 'right' })), true);
  // Duplicate request while park is pending is ignored.
  assert.equal(qa.sendToTab(qa.baseRequest({ direction: 'left' })), false);
  // Overlapping valid agent request targeting the same destination pane is ignored.
  assert.equal(qa.sendToTab(qa.baseRequest({ tab: 'tab3', pane: 'p3', terminal: 't3', created: 103 })), false);
  assert.deepEqual(qa.commands, [['terminal.park', { terminal: 't1' }]]);

  qa.settlePark();
  // Still locked while keep is deferred.
  assert.equal(qa.sendToTab(qa.baseRequest({ tab: 'tab3', pane: 'p3', terminal: 't3', created: 103 })), false);

  qa.settleKeep();
  assert.equal(qa.panes().find(p => p.terminal === 't1')?.tab, 'tab2');
  // Once settled, a subsequent valid move targeting p2 is accepted.
  assert.equal(qa.sendToTab(qa.baseRequest({ tab: 'tab3', pane: 'p3', terminal: 't3', created: 103 })), true);
  assert.deepEqual(qa.commands.at(-1), ['terminal.park', { terminal: 't3' }]);
  assertNoForbidden(qa);
});

test('sendToTab waits for async native focus before keeping and keeps agent in Workers on focus timeout', () => {
  const qa = fixture({ deferFocus: true });
  qa.sendToTab(qa.baseRequest({ direction: 'right' }));
  qa.settlePark();
  // Focus is deferred, so terminal.keep must not have been dispatched yet.
  assert.ok(!qa.commands.some(([cmd]) => cmd === 'terminal.keep'));
  qa.tick();
  assert.ok(!qa.commands.some(([cmd]) => cmd === 'terminal.keep'));

  qa.settleFocus();
  assert.deepEqual(qa.commands.at(-1), ['terminal.keep', { terminal: 't1', place: 'right' }]);
  qa.settleKeep();
  assert.equal(qa.panes().find(p => p.terminal === 't1')?.tab, 'tab2');
  assertNoForbidden(qa);

  const stalled = fixture({ failFocus: true });
  stalled.sendToTab(stalled.baseRequest({ direction: 'right' }));
  stalled.settlePark();
  stalled.advance(2001);
  stalled.tick();
  assert.ok(!stalled.commands.some(([cmd]) => cmd === 'terminal.keep'));
  assert.equal(stalled.workers().find(w => w.address === 't1')?.parked, true);
  assert.ok(stalled.warnings.length > 0);
  assertNoForbidden(stalled);
});

test('openTabMenu routes eligible single-agent tabs to personal-tabs popup and falls back to native menu otherwise', () => {
  const eligible = fixture();
  eligible.tabs.openTabMenu('tab1', 's1');
  assert.equal(eligible.overlaysOpened.length, 1);
  assert.equal(eligible.overlaysOpened[0].mod, 'personal-tabs');
  assert.deepEqual({ ...eligible.overlaysOpened[0].props.tabMenu }, {
    space: 's1',
    tab: 'tab1',
    pane: 'p1',
    terminal: 't1',
    created: 101,
  });

  for (const [label, options] of [
    ['plain source', { plainSource: true }],
    ['mixed source', { mixedSource: true }],
    ['remote space', { machine: 'remote-1' }],
    ['single tab', { otherTab: false, sourceActive: true }],
  ]) {
    const qa = fixture(options);
    // For single tab, remove tab2 too so no destination tab exists.
    if (label === 'single tab') {
      qa.space.tabs = qa.space.tabs.filter(t => t.id === 'tab1');
      qa.removePane('p2');
    }
    qa.tabs.openTabMenu('tab1', 's1');
    assert.equal(qa.overlaysOpened[0].mod, 'menu', `${label} should use native menu`);
    assert.deepEqual(JSON.parse(JSON.stringify(qa.overlaysOpened[0].props)), { tab: 'tab', target: { id: 'tab1', space: 's1' } });
  }
});

test('tabMenu popup skips nextCommand, preserves native items, routes mixed panes, supports back/esc, and dispatches only on direction', async () => {
  const qa = fixture({ mixedDest: true });
  qa.tabs.openTabMenu('tab1', 's1');
  const popupProps = qa.overlaysOpened[0].props;
  qa.setProps({ overlay: 'popup-send', ...popupProps });

  const popup = new qa.Tabs();
  popup.init(popupProps, qa.cx);
  assert.equal(qa.nextCommandCalls.length, 0, 'popup must not listen on nextCommand');

  assert.deepEqual(
    Array.from(popup.tabMenuItems(), item => item.label),
    ['Rename', 'New tab', 'Send to tab', 'Close'],
  );

  // Enter "Send to tab" submenu; no side effects yet.
  popup.tabMenuKey('down');
  popup.tabMenuKey('down');
  assert.equal(popup.tabMenuKey('enter'), true);
  assert.equal(qa.commands.length, 0);
  const tabLabels = popup.tabMenuItems().map(item => item.label);
  assert.ok(tabLabels.some(l => l.includes('Dest')));

  // Back via escape returns to root without closing overlay.
  popup.tabMenuKey('escape');
  assert.equal(popup.tabMenu.step, 'root');
  assert.equal(qa.overlaysClosed.length, 0);

  // Choose mixed destination tab2 -> requires explicit pane selection.
  popup.chooseTabMenuItem(2, 'send');
  popup.chooseTabMenuItem(0, 'tab:tab2');
  assert.equal(popup.tabMenu.step, 'panes');
  assert.equal(qa.commands.length, 0);

  // Choose explicit pane p2b -> goes to direction step.
  popup.chooseTabMenuItem(1, 'pane:p2b');
  assert.deepEqual(
    Array.from(popup.tabMenuItems(), item => item.label),
    ['Split left', 'Split right', 'Split above', 'Split below'],
  );
  assert.equal(qa.commands.length, 0);

  // Back from direction on mixed destination returns to panes step.
  popup.tabMenuKey('left');
  assert.equal(popup.tabMenu.step, 'panes');
  popup.chooseTabMenuItem(1, 'pane:p2b');

  // Guard stale expectedId click: non-existent id does nothing (never triggers Close).
  assert.equal(popup.chooseTabMenuItem(0, 'dir:missing'), false);
  assert.equal(qa.commands.length, 0);

  // Wire stable main view listener and select "Split left".
  qa.setProps({ overlay: 'main' });
  const main = new qa.Tabs();
  main.init({}, qa.cx);
  assert.equal(qa.nextCommandCalls.length, 1);

  qa.setProps({ overlay: 'popup-send', ...popupProps });
  assert.equal(popup.chooseTabMenuItem(0, 'dir:left'), true);
  assert.deepEqual(qa.overlaysClosed, ['popup-send']);
  assert.deepEqual(qa.commands, [['personal-tabs.send-tab', undefined]]);
  assert.equal(qa.sharedGet('personal.tabs.send-tab')?.targetPane, 'p2b');
  assert.equal(qa.sharedGet('personal.tabs.send-tab')?.direction, 'left');

  qa.emitCommand('send-tab');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(qa.commands.at(-1), ['terminal.park', { terminal: 't1' }]);
  assert.equal(qa.sharedGet('personal.tabs.send-tab'), null);
  qa.settlePark();
  qa.settleKeep();
  const swaps = qa.commands.filter(([cmd]) => cmd === 'pane.swap');
  assert.equal(swaps.length, 1);
  assert.deepEqual([swaps[0][1].pane, swaps[0][1].target].sort(), ['attached-1', 'p2b']);
  assertNoForbidden(qa);
});

test('tabMenu popup cancels stale request without dispatching send-tab', () => {
  const qa = fixture();
  qa.tabs.openTabMenu('tab1', 's1');
  const popupProps = qa.overlaysOpened[0].props;
  qa.setProps({ overlay: 'popup-stale', ...popupProps });

  const popup = new qa.Tabs();
  popup.init(popupProps, qa.cx);
  // Stale expectedId on root when "send" disappeared must not trigger Close.
  qa.setTerminalCreated('t1', 999);
  assert.equal(popup.chooseTabMenuItem(2, 'send'), false);
  assert.equal(qa.commands.length, 0);

  // Stale terminal at direction step closes popup, warns, and does not dispatch.
  const qa2 = fixture();
  qa2.tabs.openTabMenu('tab1', 's1');
  const popupProps2 = qa2.overlaysOpened[0].props;
  qa2.setProps({ overlay: 'popup-stale-2', ...popupProps2 });
  const popup2 = new qa2.Tabs();
  popup2.init(popupProps2, qa2.cx);
  popup2.chooseTabMenuItem(2, 'send');
  popup2.chooseTabMenuItem(0, 'tab:tab2');
  assert.equal(popup2.tabMenu.step, 'direction');
  qa2.removePane('p2');
  // Manually invoke stale validation via a fresh check when item list empties.
  assert.equal(popup2.tabMenuItems().length, 0);
  assert.equal(popup2.chooseTabMenuItem(0, 'dir:right'), false);
  assert.equal(qa2.commands.length, 0);
  popup2.tabMenuKey('escape');
  popup2.tabMenuKey('escape');
  popup2.tabMenuKey('escape');
  assert.deepEqual(qa2.overlaysClosed, ['popup-stale-2']);
  assertNoForbidden(qa);
  assertNoForbidden(qa2);
});

test('cross-mod coordination blocks Send during pending park and blocks hide/drag/Workers during active transfer', () => {
  const qa = fixture({ otherAgent: true });
  // (a) personal-pane starts parking p1 -> Send rejects both p1 source and p1 target until expiry.
  qa.paneView.closePane('p1', qa.cx, true);
  assert.equal(qa.commands.at(-1)?.[0], 'terminal.park');
  assert.equal(qa.sendToTab(qa.baseRequest({ direction: 'right' })), false);
  assert.equal(qa.sendToTab(qa.baseRequest({ tab: 'tab3', pane: 'p3', terminal: 't3', created: 103, targetTab: 'tab1', targetPane: 'p1' })), false);

  // Expiry unlocks after 2000ms (failed park does not permanently lock).
  qa.advance(2001);
  assert.equal(qa.sendToTab(qa.baseRequest({ direction: 'right' })), true);

  // (b) While Send transfer is active, personal-pane hide/close/drag and Workers actions are blocked.
  const countBefore = qa.commands.length;
  qa.setSharedValue('personal.pane.hide-tab', { space: 's1', tab: 'tab3', pane: 'p3' });
  qa.setProps({ pane: 'p3' });
  qa.paneView.hideTab(qa.cx);
  qa.paneView.closePane('p3', qa.cx, true);
  qa.setSharedValue('personal.pane.tab-drag', { space: 's1', tab: 'tab3', pane: 'p3', terminal: 't3', start: { x: 0, y: 0 }, at: qa.now() });
  qa.setProps({ pane: 'p2' });
  qa.paneView.dropTab({ position: { x: 0, y: 40 } }, qa.cx, 'right');
  assert.equal(qa.commands.length, countBefore, 'pane hide/close/drag must not run during active Send');

  for (const act of ['open', 'peek', 'close']) {
    qa.workersView.triggerAction(act, 't1', 's1', qa.cx);
    assert.equal(qa.workersView.actionError, 'Tab transfer in progress');
  }
  assert.equal(qa.commands.length, countBefore, 'Workers actions must not dispatch during active Send');

  qa.settlePark();
  qa.settleKeep();
  assert.equal(qa.sharedGet('personal.tabs.transfer.v1'), null);
  assert.equal(qa.sharedGet('personal.pane.pending-parks.v1'), null);

  // After transfer completes, Workers action succeeds again.
  qa.workersView.triggerAction('peek', 't1', 's1', qa.cx);
  assert.equal(qa.workersView.actionError, null);
  assert.deepEqual(qa.commands.at(-1), ['terminal.peek', { terminal: 't1' }]);
  assertNoForbidden(qa);
});

test('stale keyboard selection after Send disappears must never execute Close', () => {
  const qa = fixture();
  qa.tabs.openTabMenu('tab1', 's1');
  const popupProps = qa.overlaysOpened[0].props;
  qa.setProps({ overlay: 'popup-key', ...popupProps });

  const popup = new qa.Tabs();
  popup.init(popupProps, qa.cx);
  // Move selection to "Send to tab".
  popup.tabMenuKey('down');
  popup.tabMenuKey('down');
  assert.equal(popup.tabMenu.selectedId, 'send');

  // Terminal restarts with a new created_ms -> "Send to tab" disappears from root menu.
  qa.setTerminalCreated('t1', 999);
  assert.ok(!popup.tabMenuItems().some(it => it.id === 'send'));

  // Pressing Enter must NOT fall through to Close at index 2.
  popup.tabMenuKey('enter');
  assert.equal(popup.tabMenu.selectedId, null);
  assert.equal(qa.commands.length, 0);

  // Even selecting Close explicitly while source identity changed must cancel instead of closing.
  popup.tabMenu.selectedId = 'close';
  popup.tabMenuKey('enter');
  assert.equal(qa.commands.length, 0);
  assert.deepEqual(qa.overlaysClosed, ['popup-key']);
  assert.ok(qa.warnings.length > 0);
  assertNoForbidden(qa);
});

test('serializes disjoint Send operations and fences expired park callbacks after 2000ms', () => {
  const qa = fixture();
  qa.addExtraTab('tab4', 'p4', 't4', 104, { name: 'Four' });
  qa.addExtraTab('tab5', 'p5', 't5', 105, { name: 'Five' });

  assert.equal(qa.sendToTab(qa.baseRequest({ direction: 'right' })), true);
  // Completely disjoint Send (tab4 -> tab5) must also be blocked while transfer is active.
  assert.equal(qa.sendToTab({
    space: 's1', tab: 'tab4', pane: 'p4', terminal: 't4', created: 104,
    targetTab: 'tab5', targetPane: 'p5', direction: 'right',
  }), false);
  assert.deepEqual(qa.commands, [['terminal.park', { terminal: 't1' }]]);

  // Native park finishes late (>2000ms). Expired callback must do nothing after settle.
  qa.advance(2001);
  qa.settlePark();
  assert.deepEqual(qa.commands, [['terminal.park', { terminal: 't1' }]]);
  assert.equal(qa.workers().find(w => w.address === 't1')?.parked, true);
  assert.ok(qa.warnings.length > 0);

  // Next disjoint Send succeeds cleanly after expiry.
  assert.equal(qa.sendToTab({
    space: 's1', tab: 'tab4', pane: 'p4', terminal: 't4', created: 104,
    targetTab: 'tab5', targetPane: 'p5', direction: 'right',
  }), true);
  assert.deepEqual(qa.commands.at(-1), ['terminal.park', { terminal: 't4' }]);
  qa.settlePark();
  qa.settleKeep();
  assert.equal(qa.panes().find(p => p.terminal === 't4')?.tab, 'tab5');
  assertNoForbidden(qa);
});

test('verifies actual attachment scope, warns on wrong placement or missing swap tab, and preserves live terminal', () => {
  // (a) right lands in wrong tab (tab3) -> warns, does NOT repark/kill/swap.
  const wrongTab = fixture();
  wrongTab.sendToTab(wrongTab.baseRequest({ direction: 'right' }));
  wrongTab.settlePark();
  wrongTab.setKeepTargetTab('tab3');
  wrongTab.settleKeep();
  assert.equal(wrongTab.panes().find(p => p.terminal === 't1')?.tab, 'tab3');
  assert.equal(wrongTab.commands.filter(([cmd]) => cmd === 'terminal.park').length, 1);
  assert.ok(!wrongTab.commands.some(([cmd]) => cmd === 'pane.swap'));
  assert.ok(wrongTab.warnings.length > 0);
  assertNoForbidden(wrongTab);

  // (b) down lands in tab2, but destination pane vanished -> warns, keeps live terminal.
  const goneTarget = fixture();
  goneTarget.sendToTab(goneTarget.baseRequest({ direction: 'down' }));
  goneTarget.settlePark();
  goneTarget.removePane('p2');
  goneTarget.settleKeep();
  assert.equal(goneTarget.panes().find(p => p.terminal === 't1')?.tab, 'tab2');
  assert.equal(goneTarget.commands.filter(([cmd]) => cmd === 'terminal.park').length, 1);
  assert.ok(goneTarget.warnings.length > 0);
  assertNoForbidden(goneTarget);

  // (c) left lands in tab2, target p2 exists, but tab2 is no longer active -> warns, does NOT swap.
  const inactiveSwap = fixture();
  inactiveSwap.sendToTab(inactiveSwap.baseRequest({ direction: 'left' }));
  inactiveSwap.settlePark();
  inactiveSwap.space.tabs.forEach(t => { t.active = t.id === 'tab3'; });
  inactiveSwap.settleKeep();
  assert.equal(inactiveSwap.panes().find(p => p.terminal === 't1')?.tab, 'tab2');
  assert.ok(!inactiveSwap.commands.some(([cmd]) => cmd === 'pane.swap'));
  assert.ok(inactiveSwap.warnings.length > 0);
  assertNoForbidden(inactiveSwap);

  // (d) keep times out while detached -> warns with Workers recovery and clears transfer lock.
  const keepTimeout = fixture();
  keepTimeout.sendToTab(keepTimeout.baseRequest({ direction: 'right' }));
  keepTimeout.settlePark();
  keepTimeout.advance(2001);
  keepTimeout.tick();
  assert.equal(keepTimeout.workers().find(w => w.address === 't1')?.parked, true);
  assert.equal(keepTimeout.sharedGet('personal.tabs.transfer.v1'), null);
  assert.ok(keepTimeout.warnings.length > 0);
  assertNoForbidden(keepTimeout);
});

test('long Send to tab submenu scrolls by item index without header offset', () => {
  const qa = fixture();
  for (let i = 4; i <= 13; i += 1) {
    qa.addExtraTab(`tab${i}`, `p${i}`, `t${i}`, 100 + i, { name: `Tab-${i}` });
  }
  qa.tabs.openTabMenu('tab1', 's1');
  const popupProps = qa.overlaysOpened[0].props;
  qa.setProps({ overlay: 'popup-scroll', ...popupProps });

  const popup = new qa.Tabs();
  popup.init(popupProps, qa.cx);
  popup.chooseTabMenuItem(2, 'send');
  const items = popup.tabMenuItems();
  assert.equal(items.length, 12);

  // Move down 10 times from index 0 to index 10 -> scroll_to_item must receive 10 (not 12).
  for (let step = 0; step < 10; step += 1) popup.tabMenuKey('down');
  assert.equal(popup.tabMenu.selectedId, items[10].id);
  assert.equal(qa.scrollCalls.at(-1), 10);

  // Verify scroll handle is attached to tab-send-items (header & divider sit outside).
  const tree = popup.renderTabMenu({});
  assert.equal(tree._id, 'tab-send-menu');
  assert.equal(tree._trackedScroll, null);
  const itemContainer = tree._children.find(c => c._id === 'tab-send-items');
  assert.ok(itemContainer);
  assert.equal(itemContainer._trackedScroll, popup.tabMenu.scroll);
  assertNoForbidden(qa);
});
