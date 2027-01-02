import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { PARKED_WORKERS_KEY, workersInSpace } from '../mods/workers/model.js';

const [paneSource, tabsSource] = await Promise.all(['personal-pane', 'personal-tabs'].map(mod =>
  readFile(new URL(`../mods/${mod}/main.js`, import.meta.url), 'utf8')));
const load = (source, context) => vm.runInNewContext(source.replace(/^import .*;$/gm, '').replace('export default class', '(class') + ')', { ...context });

function fixture({ plain = false, mixed = false, last = false } = {}) {
  const space = { id: 's1', active: true, machine: null, tabs: [{ id: 'tab1', active: true }, { id: 'tab2' }] };
  let panes = ['p1', 'p2'].map((pane, i) => ({ pane, tab: `tab${i + 1}`, terminal: `t${i + 1}`, program: { agent: !plain || i !== 0 }, focused: i === 0 }));
  if (mixed) panes.push({ pane: 'shell', tab: 'tab1', terminal: 'shell' });
  if (last) { space.tabs.pop(); panes.pop(); }
  const terminals = panes.map(({ terminal }, i) => ({ address: terminal, created_ms: i + 1, state: 'live' }));
  let header = 'p1';
  const shared = new Map();
  const commands = [];
  const delayed = [];
  const parks = [];
  const warnings = [];
  let now = 10000;
  const cx = { timer: { after: (_ms, fn) => delayed.push(fn) } };
  const context = {
    Date: { now: () => now },
    View: class {}, checking: () => false, props: () => ({ pane: header }), div: () => ({}),
    agents: () => [], spaces: () => [space], panes: () => panes, terminals: () => terminals,
    shared: key => shared.get(key), setShared: (key, value) => shared.set(key, value),
    run(command, args) {
      commands.push([command, args && { ...args }]);
      if (command === 'terminal.park') parks.push(args.terminal);
      if (command === 'pane.split') {
        assert.equal(args.mod, 'workers');
        panes.push({ pane: 'workers', tab: panes.find(p => p.pane === args.pane).tab, mod: 'workers' });
      }
      if (command === 'pane.focus') panes.forEach(p => { p.focused = p.pane === args.pane; });
      if (command === 'terminal.keep') {
        assert.ok(['right', 'down'].includes(args.place));
        assert.ok(!panes.some(p => p.terminal === args.terminal));
        panes.push({ pane: 'docked', tab: panes.find(p => p.focused).tab, terminal: args.terminal });
      }
    },
    notify: msg => warnings.push(msg.title),
  };
  const Pane = load(paneSource, context);
  const Tabs = load(tabsSource, context);
  return {
    close: pane => new Pane().closePane(pane, cx), render: () => { header = undefined; new Pane().render(); },
    dropTab(id, to, distance = 50, direction = 'right') {
      space.tabs.forEach(t => { t.active = t.id === 'tab2'; });
      header = to;
      new Tabs().pressTab(id, space, { click_count: 1, position: { x: 10, y: 10 } });
      new Pane().dropTab({ position: { x: 10, y: 10 + distance } }, cx, direction);
    },
    closeTab(id) {
      new Tabs().closeTab(id, space.id);
      if (commands.some(([cmd]) => cmd === 'personal-pane.hide-tab')) new Pane().hideTab(cx);
    },
    commands, warnings, space, terminals,
    tick() { delayed.splice(0).forEach(fn => fn(cx)); },
    expirePark() { parks.length = 0; now += 2001; },
    settle() { this.tick(); panes = panes.filter(p => !parks.includes(p.terminal)); parks.length = 0; },
    reattach() { panes.push({ pane: 'new-pane', tab: 'foreign-tab', terminal: 't1' }); },
    sendBack() { panes = panes.filter(p => p.pane !== 'new-pane'); },
    workers: () => workersInSpace(space, [], panes, terminals, shared.get(PARKED_WORKERS_KEY)),
    remainingPanes: () => panes.map(p => p.pane),
    removeDestination() { panes = panes.filter(p => p.pane !== 'p2'); },
  };
}

test('hiding the last two agent panes before native park completes keeps Workers accessible', () => {
  const qa = fixture();
  qa.close('p1');
  qa.close('p2');
  qa.settle();
  assert.deepEqual(qa.remainingPanes(), ['workers']);
  assert.deepEqual(qa.workers().map(w => w.address), ['t1', 't2']);
});

test('observed reattachment retires the old Space record before native Send back', () => {
  const qa = fixture();
  qa.close('p1');
  qa.render(); // The original pane remains visible while native park is pending.
  qa.settle();
  assert.ok(qa.workers().some(w => w.address === 't1'));
  qa.reattach();
  qa.render();
  qa.sendBack();
  assert.deepEqual(qa.workers().map(w => w.address), ['t2']);
});

test('X on the last one-agent tab parks its session and keeps Workers accessible', () => {
  const qa = fixture({ last: true });
  qa.closeTab('tab1');
  qa.settle();
  assert.deepEqual(qa.remainingPanes(), ['workers']);
  assert.deepEqual(qa.commands.map(([name]) => name), ['personal-pane.hide-tab', 'pane.split', 'terminal.park']);
  assert.equal(qa.workers().find(w => w.address === 't1')?.parked, true);
  assert.deepEqual(qa.warnings, []);
});

test('X on an ordinary or mixed tab still uses native tab.close', () => {
  for (const options of [{ plain: true }, { mixed: true }]) {
    const qa = fixture(options);
    qa.closeTab('tab1');
    assert.deepEqual(qa.commands, [['tab.close', { id: 'tab1' }]]);
  }
});

test('dragging an agent tab to a pane header parks before splitting the same terminal', () => {
  const qa = fixture();
  qa.dropTab('tab1', 'p2');
  assert.deepEqual(qa.commands, [['terminal.park', { terminal: 't1' }]]);
  qa.settle();
  qa.tick();
  assert.deepEqual(qa.remainingPanes(), ['p2', 'docked']);
  assert.deepEqual(qa.commands.slice(1), [['pane.focus', { pane: 'p2' }], ['terminal.keep', { terminal: 't1', place: 'right' }]]);
});

test('a failed park does not permanently block a pane as a drag destination', () => {
  const qa = fixture();
  qa.close('p2');
  qa.expirePark(); // Native park failed; the original destination remains attached.
  qa.dropTab('tab1', 'p2');
  qa.settle();
  qa.tick();
  assert.deepEqual(qa.remainingPanes(), ['p2', 'docked']);
  assert.deepEqual(qa.warnings, []);
});

test('dropping below a pane uses a vertical split', () => {
  const qa = fixture();
  qa.dropTab('tab1', 'p2', 50, 'down');
  qa.settle();
  qa.tick();
  assert.deepEqual(qa.commands.at(-1), ['terminal.keep', { terminal: 't1', place: 'down' }]);
});

test('drag ignores ordinary tabs and short presses; losing the target keeps the session live', () => {
  for (const [options, distance] of [[{ plain: true }, 50], [{ mixed: true }, 50], [{}, 1]]) {
    const qa = fixture(options);
    qa.dropTab('tab1', 'p2', distance);
    assert.deepEqual(qa.commands, []);
  }
  const qa = fixture();
  qa.dropTab('tab1', 'p2');
  qa.settle();
  qa.removeDestination();
  qa.tick();
  assert.deepEqual(qa.commands.map(([cmd]) => cmd), ['terminal.park']);
  assert.equal(qa.workers().find(w => w.address === 't1')?.parked, true);
  assert.deepEqual(qa.warnings, ['Agent kept in Workers']);
});
