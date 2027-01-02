import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { PARKED_WORKERS_KEY, workersInSpace } from '../mods/workers/model.js';

const source = await readFile(new URL('../mods/personal-pane/main.js', import.meta.url), 'utf8');

function fixture() {
  const space = { id: 's1', tabs: [{ id: 'tab1' }, { id: 'tab2' }] };
  let panes = ['p1', 'p2'].map((pane, i) => ({ pane, tab: `tab${i + 1}`, terminal: `t${i + 1}`, program: { agent: true } }));
  const terminals = panes.map(({ terminal }, i) => ({ address: terminal, created_ms: i + 1, state: 'live' }));
  let records;
  const delayed = [];
  const parks = [];
  const cx = { timer: { after: (_ms, fn) => delayed.push(fn) } };
  const context = {
    View: class {}, checking: () => false, props: () => ({}), div: () => ({}),
    agents: () => [], spaces: () => [space], panes: () => panes, terminals: () => terminals,
    shared: key => key === PARKED_WORKERS_KEY ? records : undefined,
    setShared: (key, value) => { assert.equal(key, PARKED_WORKERS_KEY); records = value; },
    run(command, args) {
      if (command === 'terminal.park') parks.push(args.terminal);
      if (command === 'pane.split') {
        assert.equal(args.mod, 'workers');
        panes.push({ pane: 'workers', tab: panes.find(p => p.pane === args.pane).tab, mod: 'workers' });
      }
    },
    notify: msg => assert.fail(msg.title),
  };
  const Pane = vm.runInNewContext(source.replace(/^import .*;$/gm, '').replace('export default class', '(class') + ')', context);
  return {
    close: pane => new Pane().closePane(pane, cx), render: () => new Pane().render(),
    settle() { delayed.splice(0).forEach(fn => fn()); panes = panes.filter(p => !parks.includes(p.terminal)); parks.length = 0; },
    reattach() { panes.push({ pane: 'new-pane', tab: 'foreign-tab', terminal: 't1' }); },
    sendBack() { panes = panes.filter(p => p.pane !== 'new-pane'); },
    workers: () => workersInSpace(space, [], panes, terminals, records),
    remainingPanes: () => panes.map(p => p.pane),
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
