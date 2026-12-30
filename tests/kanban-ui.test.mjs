import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { teamHandoff, workspaceMatchesSpace, canAccessBoard } from '../mods/kanban/model.js';
import { runTeamTask } from '../mods/kanban/client.js';

function readOptionalText(relPath) {
  try {
    return readFileSync(new URL(relPath, import.meta.url), 'utf8');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'ENOENT') return null;
    throw err;
  }
}

async function loadModel() {
  try {
    return await import('../mods/kanban/model.js');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw err;
  }
}

test('mods/kanban/mod.json registers non-docked Kanban palette entry opening modal board via built-in mod.open', () => {
  const kanbanManifestRaw = readOptionalText('../mods/kanban/mod.json');
  assert.ok(kanbanManifestRaw, 'expected mods/kanban/mod.json to exist');
  const kanbanManifest = JSON.parse(kanbanManifestRaw);
  assert.equal(kanbanManifest.place, 'none');
  assert.equal(kanbanManifest.title, 'Kanban');
  assert.ok(Array.isArray(kanbanManifest.palette), 'expected palette array in mods/kanban/mod.json');

  const openEntry = kanbanManifest.palette.find(
    (p) => p?.command === 'mod.open' && p?.args?.name === 'kanban',
  );
  assert.ok(openEntry, 'expected mods/kanban/mod.json palette entry using mod.open for name "kanban"');
  assert.equal(typeof openEntry.title, 'string');
  assert.ok(openEntry.title.trim().length > 0, 'expected non-empty palette title');
  assert.equal(typeof openEntry.words, 'string');
  assert.ok(openEntry.words.trim().length > 0, 'expected non-empty palette search words');
});

test('mods/personal-tabs renders Kanban button after Workers before caption controls to open dialog via mod.open without creating tabs', () => {
  const tabsManifestRaw = readOptionalText('../mods/personal-tabs/mod.json');
  assert.ok(tabsManifestRaw, 'expected mods/personal-tabs/mod.json to exist');
  const tabsManifest = JSON.parse(tabsManifestRaw);
  assert.ok(Array.isArray(tabsManifest.palette));
  assert.ok(
    tabsManifest.palette.some((p) => p.command === 'personal-tabs.toggle-workers'),
    'expected personal-tabs.toggle-workers palette command preserved',
  );
  assert.ok(
    tabsManifest.palette.some((p) => p.command === 'personal-tabs.show-agents'),
    'expected personal-tabs.show-agents palette command preserved',
  );

  const tabsMain = readOptionalText('../mods/personal-tabs/main.js');
  assert.ok(tabsMain, 'expected mods/personal-tabs/main.js to exist');
  assert.doesNotMatch(tabsMain, /kanbanActive/, 'no Kanban tab active indicator should exist');
  assert.doesNotMatch(tabsMain, /kanban-tab/, 'obsolete kanban-tab helper must not be imported');
  assert.doesNotMatch(tabsMain, /resolveKanbanTab/, 'obsolete resolveKanbanTab must not be used');
  assert.doesNotMatch(tabsMain, /mod:\s*["']kanban["']/, 'personal-tabs must never open a Kanban tab');
  assert.doesNotMatch(tabsMain, /tab\.(?:new|select)[^;]*kanban/i, 'personal-tabs must never create or select a Kanban tab');

  const renderIdx = tabsMain.indexOf('render(cx)');
  assert.ok(renderIdx !== -1, 'expected render(cx) in mods/personal-tabs/main.js');
  const renderSrc = tabsMain.slice(renderIdx);

  const filesIdx = renderSrc.indexOf('panelButton("files"');
  const changesIdx = renderSrc.indexOf('panelButton("changes"');
  const workersIdx = renderSrc.indexOf('panelButton("workers"');
  const captionsIdx = renderSrc.indexOf('.when(w?.buttons');
  assert.ok(filesIdx !== -1, 'expected Files panel button in render(cx)');
  assert.ok(changesIdx > filesIdx, 'expected Changes panel button after Files in render(cx)');
  assert.ok(workersIdx > changesIdx, 'expected Workers panel button after Changes in render(cx)');
  assert.ok(captionsIdx > workersIdx, 'expected window caption controls after Workers in render(cx)');

  const afterWorkersBeforeCaptions = renderSrc.slice(workersIdx, captionsIdx);
  assert.match(
    afterWorkersBeforeCaptions,
    /Kanban/,
    'expected Kanban button rendered after Workers and before caption controls',
  );
  assert.match(
    afterWorkersBeforeCaptions,
    /run\(\s*["']mod\.open["']\s*,\s*\{\s*name:\s*["']kanban["']\s*\}\s*\)/,
    'expected Kanban toolbar button in panel render to open existing dialog via run("mod.open", { name: "kanban" })',
  );

  const hasLegacyOpenKanban = tabsManifest.palette.some(
    (p) => p.command === 'personal-tabs.open-kanban',
  );
  if (hasLegacyOpenKanban || /open-kanban/.test(tabsMain)) {
    assert.match(tabsMain, /["']open-kanban["']/);
    assert.match(
      tabsMain,
      /run\(\s*["']mod\.open["']\s*,\s*\{\s*name:\s*["']kanban["']\s*\}\s*\)/,
      'legacy open-kanban command must only delegate to built-in mod.open',
    );
  }
});

test('mods/kanban/main.js renders native modal board without Kanban tabs while preserving checking guard, board mapping, 5 lanes, client actions, and openOverlay forms', async () => {
  const model = await loadModel();
  assert.ok(model, 'expected mods/kanban/model.js to exist');
  assert.equal(model.BOARD_MAP_SHARED_KEY, 'personal.kanban.boards.v1');

  const mainSrc = readOptionalText('../mods/kanban/main.js');
  assert.ok(mainSrc, 'expected mods/kanban/main.js to exist');

  assert.match(mainSrc, /from\s+["']gpui-kit["']/);
  assert.match(mainSrc, /from\s+["']gpui-base["']/);
  assert.match(mainSrc, /from\s+["']herdr["']/);
  assert.match(mainSrc, /checking\(\)/);
  assert.match(mainSrc, /openOverlay/);
  assert.match(mainSrc, /closeOverlay/);
  assert.doesNotMatch(mainSrc, /open_dialog/);
  assert.doesNotMatch(mainSrc, /p\.mod\s*===\s*["']kanban["']/, 'modal board must not require a Kanban tab pane');
  assert.doesNotMatch(mainSrc, /tab\.new|tab\.select/, 'modal board must not create or select Kanban tabs');
  assert.match(mainSrc, /TextareaState/);
  assert.match(mainSrc, /Textarea\.new/);
  assert.match(mainSrc, /cmd\s*===\s*["']new-board["']/);
  assert.match(mainSrc, /cmd\s*===\s*["']new-task["']/);
  assert.match(mainSrc, /new-task/);
  assert.match(mainSrc, /edit-task/);
  assert.match(mainSrc, /BOARD_MAP_SHARED_KEY/);

  for (const laneTitle of ['Backlog', 'Ready', 'In progress', 'Needs attention', 'Done']) {
    assert.ok(mainSrc.includes(laneTitle), `expected lane heading "${laneTitle}" in mods/kanban/main.js`);
  }

  for (const fnName of [
    'listBoards',
    'listTasks',
    'showTask',
    'createBacklogTask',
    'editTask',
    'commentTask',
    'unblockTask',
    'assignTask',
    'runTeamTask',
  ]) {
    assert.ok(mainSrc.includes(fnName), `expected ${fnName} usage in mods/kanban/main.js`);
  }
});

test('Run task button delivers the selected card and locks after verified handoff', async () => {
  const src = readOptionalText('../mods/kanban/main.js');
  const buttons = new Map();
  function el(id) {
    const node = { values: {} };
    const proxy = new Proxy(node, { get(target, key) {
      if (key in target) return target[key];
      return (...args) => {
        if (key === 'when' && args[0]) args[1](proxy);
        if (key === 'child' && typeof args[0] === 'string') target.values.label = args[0];
        target.values[key] = args[0];
        return proxy;
      };
    } });
    if (id) buttons.set(id, node.values);
    return proxy;
  }
  const space = { id: 'sp-test', active: true };
  const task = { id: 't_a123', title: 'UI fixture', status: 'blocked', workspace_kind: 'dir', workspace_path: 'C:/proj', assignee: null };
  const detail = { task, parents: [], runs: [], events: [{ kind: 'blocked', payload: { reason: 'initial_status' } }], comments: [] };
  const calls = [];
  const exec = async (exe, argv) => {
    calls.push({ exe, argv });
    return { code: 0, stdout: JSON.stringify({ ok: true, status: 'delivered', space_id: space.id, board: 'proj-test', task_id: task.id, detail: { ...detail, comments: [{ author: 'herdr-team', body: '[herdr-team:reserved] id=12345678' }, { author: 'herdr-team', body: '[herdr-team:delivered] id=12345678' }] } }) };
  };
  const View = class {};
  const factory = new Function('View', 'div', 'Button', 'v_flex', 'h_flex', 'teamHandoff', 'workspaceMatchesSpace', 'canAccessBoard', 'checking', 'appHome', 'readTextFile', 'exec', 'runTeamTask', src.slice(src.indexOf('const POLL_INTERVAL_MS')).replace('export default class Kanban', 'class Kanban') + '\nreturn Kanban;');
  const Kanban = factory(View, () => el(), { new: id => el(id) }, () => el(), () => el(), teamHandoff, workspaceMatchesSpace, canAccessBoard, () => false, () => 'C:/herdr', async () => '{"python":"C:/Python/python.exe"}', exec, runTeamTask);
  const view = new Kanban();
  Object.assign(view, { detail, tasks: [task], selectedTaskId: task.id, boardsLoaded: true, detailScroll: {}, scopeGeneration: 0, detailGeneration: 0, mutating: false });
  view.activeScope = () => ({ space, spaceId: space.id, board: 'proj-test' });
  view.cliPath = () => 'hermes';
  view.refreshTasks = () => {};
  const pending = [];
  const cx = { notify() {}, spawn(fn) { pending.push(fn(cx)); } };
  const t = { solid: 'solid', solid_foreground: 'solid-fg', raised: 'raised', muted: 'muted' };
  view.renderDetail(t, 'C:/proj');
  const run = buttons.get('kanban-btn-run-team');
  assert.equal(run.disabled, false);
  run.on_click(null, cx);
  await Promise.all(pending);
  assert.deepEqual(calls[0].argv.slice(-3), [space.id, 'proj-test', task.id]);
  view.renderDetail(t, 'C:/proj');
  assert.equal(buttons.get('kanban-btn-run-team').disabled, true);
  assert.equal(buttons.get('kanban-btn-run-team').label, 'Sent to team');
  assert.equal(buttons.get('kanban-btn-assign').disabled, true);
});

const RUNNING_TASK = {
  id: 't_run_1',
  title: 'Card activity fixture',
  status: 'running',
  workspace_kind: 'dir',
  workspace_path: 'C:/proj',
  assignee: null,
};

const RUNNING_ACTIVITY_CASES = [
  { name: 'matching running', runActivity: { [RUNNING_TASK.id]: 'running' }, label: 'Running', tone: 'working' },
  { name: 'matching paused', runActivity: { [RUNNING_TASK.id]: 'paused' }, label: 'Paused', tone: 'muted' },
  { name: 'running on another card', runActivity: { t_other_2: 'running' }, label: 'Unverified', tone: 'muted' },
  { name: 'empty runActivity map', runActivity: {}, label: 'Unverified', tone: 'muted' },
];

const CARD_ACTIVITY_THEME = {
  working: 'working',
  muted: 'muted',
  blocked: 'blocked',
  done: 'done',
  accent: 'accent',
  foreground: 'foreground',
  dim: 'dim',
  surface: 'surface',
  selected: 'selected',
  border: 'border',
  hover: 'hover',
  solid: 'solid',
  solid_foreground: 'solid-fg',
  raised: 'raised',
  background: 'background',
};

function createKanbanUiHarness() {
  const NODE = Symbol('node');
  function el(kind, id = null) {
    const meta = { kind, id, textColor: null, children: [], attrs: {} };
    const proxy = new Proxy(
      { [NODE]: meta },
      {
        get(target, key) {
          if (typeof key === 'symbol') return target[key];
          return (...args) => {
            if (key === 'when') {
              if (args[0]) return args[1](proxy) ?? proxy;
              return proxy;
            }
            if (key === 'child') {
              const item = args[0];
              meta.children.push(item?.[NODE] ?? item);
            } else if (key === 'children') {
              for (const item of args[0] ?? []) {
                meta.children.push(item?.[NODE] ?? item);
              }
            } else if (key === 'id') {
              meta.id = args[0];
            } else if (key === 'text_color') {
              meta.textColor = args[0];
            } else {
              meta.attrs[key] = args[0];
            }
            return proxy;
          };
        },
      },
    );
    return proxy;
  }

  function textNodes(element, inheritedColor = null, out = []) {
    const meta = element?.[NODE] ?? element;
    if (!meta || typeof meta !== 'object') return out;
    const color = meta.textColor ?? inheritedColor;
    for (const child of meta.children) {
      if (typeof child === 'string') {
        out.push({ text: child, color, id: meta.id });
      } else if (child && typeof child === 'object') {
        textNodes(child, color, out);
      }
    }
    return out;
  }

  const src = readOptionalText('../mods/kanban/main.js');
  assert.ok(src, 'expected mods/kanban/main.js to exist');
  const View = class {};
  const factory = new Function(
    'View',
    'div',
    'Button',
    'v_flex',
    'h_flex',
    'teamHandoff',
    'workspaceMatchesSpace',
    'canAccessBoard',
    'checking',
    'appHome',
    'readTextFile',
    'exec',
    'runTeamTask',
    src.slice(src.indexOf('const POLL_INTERVAL_MS')).replace('export default class Kanban', 'class Kanban') + '\nreturn Kanban;',
  );
  const Kanban = factory(
    View,
    () => el('div'),
    { new: (id) => el('button', id) },
    () => el('v_flex'),
    () => el('h_flex'),
    teamHandoff,
    workspaceMatchesSpace,
    canAccessBoard,
    () => false,
    () => 'C:/herdr',
    async () => '{}',
    async () => ({ code: 0, stdout: '{}' }),
    runTeamTask,
  );
  return { src, view: new Kanban(), textNodes };
}

test('running card stays in In progress lane and maps runActivity to badge and tone', async () => {
  const model = await loadModel();
  assert.ok(model, 'expected mods/kanban/model.js to exist');
  const { src, view, textNodes } = createKanbanUiHarness();

  assert.equal(model.laneFor(RUNNING_TASK.status), 'running');
  assert.deepEqual(
    model.groupTasksByLane([RUNNING_TASK]).lanes.running.map((item) => item.id),
    [RUNNING_TASK.id],
  );
  assert.match(src, /\{\s*id:\s*["']running["']\s*,\s*title:\s*["']In progress["']\s*\}/);

  for (const { name, runActivity, label, tone } of RUNNING_ACTIVITY_CASES) {
    view.selectedTaskId = null;
    view.runActivity = { ...runActivity };
    const nodes = textNodes(view.renderCard(CARD_ACTIVITY_THEME, RUNNING_TASK));
    const badge = nodes.find((n) => n.text === label);
    assert.ok(badge, `${name}: expected card badge "${label}", got ${JSON.stringify(nodes)}`);
    assert.equal(badge.color, tone, `${name}: expected card badge tone "${tone}"`);
    if (label !== 'Running') {
      assert.equal(nodes.some((n) => n.text === 'Running'), false, `${name}: card must not show stale Running badge`);
    }
  }
});

test('running detail status line maps runActivity to badge and tone', () => {
  const { view, textNodes } = createKanbanUiHarness();
  Object.assign(view, {
    detail: { task: RUNNING_TASK, parents: [], runs: [], events: [], comments: [] },
    tasks: [RUNNING_TASK],
    selectedTaskId: RUNNING_TASK.id,
    boardsLoaded: true,
    detailScroll: {},
    mutating: false,
    detailInFlight: false,
    confirmUnblock: false,
    assignPickerOpen: false,
    actionError: null,
    assignees: [],
    assigneesLoaded: false,
  });

  for (const { name, runActivity, label, tone } of RUNNING_ACTIVITY_CASES) {
    view.runActivity = { ...runActivity };
    const nodes = textNodes(view.renderDetail(CARD_ACTIVITY_THEME, 'C:/proj'));
    const statusLine = nodes.find((n) => n.text.startsWith(`${RUNNING_TASK.id} · `));
    assert.ok(statusLine, `${name}: expected detail status line for ${RUNNING_TASK.id}, got ${JSON.stringify(nodes)}`);
    assert.equal(
      statusLine.text,
      `${RUNNING_TASK.id} · ${label} · Unassigned`,
      `${name}: expected detail status label "${label}"`,
    );
    assert.equal(statusLine.color, tone, `${name}: expected detail status tone "${tone}"`);
  }
});
