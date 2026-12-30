import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function readOptionalText(relPath) {
  try {
    return readFileSync(new URL(relPath, import.meta.url), 'utf8');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'ENOENT') return null;
    throw err;
  }
}

function loadSources() {
  const manifestRaw = readOptionalText('../mods/project-team/mod.json');
  assert.ok(manifestRaw, 'expected mods/project-team/mod.json to exist');
  const main = readOptionalText('../mods/project-team/main.js');
  assert.ok(main, 'expected mods/project-team/main.js to exist');
  return { manifest: JSON.parse(manifestRaw), main, manifestRaw };
}

function methodBody(src, signature) {
  const start = src.indexOf(signature);
  assert.notEqual(start, -1, `expected ${signature} in mods/project-team/main.js`);
  const open = src.indexOf('{', start + signature.length);
  assert.notEqual(open, -1, `expected body for ${signature}`);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  assert.fail(`unterminated body for ${signature}`);
}

test('project-team is a compact modal reached from the palette and immediately after Files', () => {
  const { manifest } = loadSources();

  assert.equal(manifest.place, 'none');
  assert.ok(manifest.overlay && typeof manifest.overlay === 'object', 'expected overlay definition');
  assert.equal(manifest.overlay.kind, 'dialog');
  assert.equal(manifest.overlay.modal, true);
  assert.equal(typeof manifest.overlay.width, 'number');
  assert.equal(typeof manifest.overlay.height, 'number');

  assert.ok(Array.isArray(manifest.palette), 'expected palette array');
  assert.equal(manifest.palette.length, 1, 'expected exactly one palette entry');
  const entry = manifest.palette[0];
  assert.equal(entry.title, 'Initialize Project Team');
  assert.equal(entry.command, 'mod.open');
  assert.deepEqual(entry.args, { name: 'project-team' });
  assert.equal(typeof entry.words, 'string');
  assert.ok(entry.words.trim().length > 0);

  assert.equal('tabs' in manifest, false, 'must not register a tab');
  assert.equal('toolbar' in manifest, false, 'must not register a toolbar button');

  const tabsMain = readOptionalText('../mods/personal-tabs/main.js');
  assert.ok(tabsMain, 'expected mods/personal-tabs/main.js to exist');
  assert.match(tabsMain, /panelButton\("files"[^\n]+\n[^\n]+panelButton\("project-team"[^\n]+run\("mod.open", \{ name: "project-team" \}\)/);
  assert.ok(manifest.overlay.width >= 460 && manifest.overlay.width <= 620);
  assert.ok(manifest.overlay.height >= 340 && manifest.overlay.height <= 480);
});

test('project-team main.js is a native GPUI overlay using only existing herdr APIs and no Node runtime or tabs', () => {
  const { main } = loadSources();

  assert.match(main, /from\s+["']gpui-kit["']/);
  assert.match(main, /from\s+["']gpui-base["']/);
  assert.match(main, /from\s+["']herdr["']/);
  assert.match(main, /checking\(\)/);
  assert.match(main, /props\(\)/);
  assert.match(main, /closeOverlay\(/);
  assert.match(main, /Initialize Project Team/);

  assert.doesNotMatch(main, /from\s+["'](?:node:)?(?:fs|child_process|path|os|process)["']/, 'no Node builtins at runtime');
  assert.doesNotMatch(main, /\brequire\s*\(/, 'no CommonJS require');
  assert.doesNotMatch(main, /\bprocess\.(?:env|argv|platform|execPath)\b/, 'no Node process access');
  assert.doesNotMatch(main, /\btab\.(?:new|select)\b/, 'must not create or select tabs');
  assert.doesNotMatch(main, /\bopen_dialog\b/, 'must use native overlay, not open_dialog');
  assert.doesNotMatch(main, /personal-tabs|toolbar/i, 'must not add toolbar/tab launcher code');

  const initBody = methodBody(main, 'init(');
  assert.doesNotMatch(initBody, /["']apply["']/, 'init must never mutate');
  assert.doesNotMatch(initBody, /\bsetShared\s*\(/, 'init must never bind boards');
  assert.doesNotMatch(initBody, /\bwriteTextFile\s*\(/, 'init must never write files');
});

test('dialog captures the exact active local Space and a unique verified direct Hermes parent in the active tab', () => {
  const { main } = loadSources();

  assert.match(main, /spaces\(\)/, 'must read live spaces');
  assert.match(main, /\.active\b/, 'must pick the active space/tab');
  assert.match(main, /\.machine\b|includes\(["']\/["']\)/, 'must reject remote/non-local spaces');
  assert.match(main, /agents\s*,|agents\(\)/, 'must read live agents');
  assert.match(main, /panes\s*,|panes\(\)/, 'must read live panes');
  assert.match(main, /terminals\s*,|terminals\(\)/, 'must read live terminals');
  assert.match(main, /\.tabs\b/, 'must inspect tabs of the captured active space');

  assert.match(main, /["']hermes["']/i, 'must identify canonical Hermes program/app');
  assert.match(main, /direct/i, 'must select a direct Hermes orchestrator');
  assert.match(main, /\.parent\b/, 'must exclude delegated terminals by parent');
  assert.match(main, /state\s*===\s*["']live["']/, 'must require a live terminal');
  assert.match(main, /unique|exactly one|multiple|more than one/i, 'must fail loudly when the direct Hermes parent is not unique');
  assert.match(main, /verify|recheck|re-verify/i, 'must verify the captured parent before requests');

  const initBody = methodBody(main, 'init(');
  assert.match(initBody, /spaces\(\)/, 'active space must be captured when the dialog opens');
  assert.match(main, /spaceId|space_id/, 'captured space identity must be retained');
});

test('folder prefill comes only from an existing bound board or explicit picker; dialog shows all planned roles with existing/missing', () => {
  const { main } = loadSources();

  assert.match(main, /pickFolder\(/, 'must offer explicit folder picker');
  assert.match(main, /BOARD_MAP_SHARED_KEY|personal\.kanban\.boards\.v1/, 'must use existing shared board map');
  assert.match(main, /readBoardMap/, 'must read shared board map with readBoardMap');
  assert.match(main, /shared\(/, 'must read shared state');
  assert.match(main, /runProvision\("detect"\)/, 'prefill from the verified Hermes session');
  assert.match(main, /ProgressTrack/);
  assert.match(main, /ProgressIndicator/);
  assert.match(main, /readTextFile\(this\.progressPath\)/, 'read live provisioning progress');
  assert.doesNotMatch(main, /\b(?:activeSpace|space)\??\.folder\b/, 'must never prefill from the Space launch folder');

  assert.match(main, /["'`]Folder["'`]|>\s*Folder\s*</, 'must show folder');
  assert.match(main, /["'`]Parent["'`]|>\s*Parent\s*</, 'must show parent');
  assert.match(main, /["'`]Board["'`]|>\s*Board\s*</, 'must show board');
  for (const role of ['Athena', 'Hephaestus', 'Themis', 'Argus', 'Atlas']) {
    assert.ok(main.includes(role), `must show planned role ${role}`);
  }
  assert.match(main, /\broster\b/, 'must consume plan roster');
  assert.match(main, /\bexisting\b/, 'must show existing workers');
  assert.match(main, /\bmissing\b/, 'must show missing workers');

  assert.match(main, /Review project team/, 'must offer Review');
  assert.match(main, /Initialize/, 'must offer Initialize');
  assert.match(main, /\.disabled\(/, 'Initialize must be gated on a valid preview');
  assert.match(main, /["']plan["']/, 'must request read-only plan first');
  assert.match(main, /["']apply["']/, 'must request apply only from explicit Initialize');
});

test('exec runs the absolute local-config Python and appHome provision.py with the exact argv contract and 240s apply timeout', () => {
  const { main } = loadSources();

  assert.match(main, /appHome\(\)/, 'must resolve appHome');
  assert.match(main, /readTextFile\(/, 'must read local config');
  assert.match(main, /config\.local\.json/, 'must read config.local.json');
  assert.match(main, /\.python\b|\[["']python["']\]/, 'must read python string from local config');
  assert.match(main, /[A-Za-z]:[\\/]|startsWith\(["']\/["']\)|isAbsolute/, 'python path must be validated as absolute');
  assert.match(main, /mods[\\/]project-team[\\/]provision\.py/, 'must resolve provision.py under appHome mods/project-team');
  assert.match(main, /exec\(/, 'must use native exec');
  assert.match(main, /JSON\.stringify\(/, 'must serialize board map JSON');
  assert.match(main, /readBoardMap\(\s*shared\(|readBoardMap\([^)]*\)/, 'board map argument must come from readBoardMap');

  // argv order: [script, mode, spaceId, parent, folder, boardMapJson]
  assert.match(
    main,
    /\[\s*\w+\s*,\s*(?:mode|action|verb)\s*,\s*[\w.]+\s*,\s*[\w.]+\s*,\s*[\w.]+\s*,\s*[\w.()]+\s*\]/,
    'exec argv must be [script, "plan"|"apply", spaceId, parent, folder, boardMapJson]',
  );
  assert.match(main, /240_?000/, 'apply timeout must be 240 seconds');
  assert.match(main, /timeout\s*:/, 'exec must set timeout');
  assert.doesNotMatch(main, /\bshell\s*:\s*true/, 'must never use a shell');

  for (const field of ['space_id', 'parent', 'folder', 'board', 'existing', 'missing', 'workers']) {
    assert.ok(main.includes(field), `must handle provision JSON field ${field}`);
  }
  assert.match(main, /JSON\.parse\(/, 'must parse provision JSON stdout');
});

test('binding replaces only a closed owner of the same board and refuses a live owner', () => {
  const { main } = loadSources();
  const merge = new Function('map', 'liveSpaceIds', 'spaceId', 'board',
    methodBody(main, 'boardBinding(map, liveSpaceIds, spaceId, board)'));
  const map = { 'closed-old': 'project-wip', 'closed-unrelated': 'other', 'live-other': 'another' };
  const live = new Set(['new-space', 'live-other']);
  assert.deepEqual(merge(map, live, 'new-space', 'project-wip'), {
    'new-space': 'project-wip', 'closed-unrelated': 'other', 'live-other': 'another',
  });
  assert.equal(map['closed-old'], 'project-wip');
  assert.throws(() => merge(map, new Set([...live, 'closed-old']), 'new-space', 'project-wip'), /already bound/);
  assert.throws(() => merge({ ...map, 'new-space': 'different' }, live, 'new-space', 'project-wip'), /changed after review/);
});

test('apply result binds via shared board map only when verified and scope-current, checks conflict, reads back, and surfaces partial failure with retry', () => {
  const { main } = loadSources();

  assert.match(main, /setShared\(\s*(?:BOARD_MAP_SHARED_KEY|["']personal\.kanban\.boards\.v1["'])/, 'must bind only the shared board map');
  assert.match(main, /boardBinding\(rawMap, liveSpaceIds, this\.spaceId, out\.board\)/, 'must check board binding against current Spaces');
  assert.match(main, /current|stale|generation/i, 'must check scope is still current before binding');
  assert.ok((main.match(/spaces\(\)/g) ?? []).length >= 2, 'must re-read active space after async apply before binding');
  assert.match(main, /setShared\([\s\S]{0,800}shared\(/, 'must read back the shared board map after binding');
  assert.match(main, /partial/i, 'must show partial failure details');
  assert.match(main, /Retry/i, 'must offer retry after partial failure');
  assert.match(main, /setShared\(BOARD_MAP_SHARED_KEY, next\)/, 'must save the non-destructive merge tested above');
  assert.doesNotMatch(main, /\b(?:tab\.new|tab\.select|space\.select|layout\.switch)\b/, 'must not alter project/tab selection');
});

function makeElement(kind, id = null) {
  const state = { kind, elementId: id, props: {}, items: [] };
  const proxy = new Proxy(state, {
    get(target, prop) {
      if (prop === 'id') return (value) => {
        target.elementId = value;
        return proxy;
      };
      if (prop === 'child') {
        return (item) => {
          if (item !== null && item !== undefined && item !== false) target.items.push(item);
          return proxy;
        };
      }
      if (prop === 'children') {
        return (items) => {
          for (const item of items ?? []) {
            if (item !== null && item !== undefined && item !== false) target.items.push(item);
          }
          return proxy;
        };
      }
      if (prop === 'when') {
        return (cond, fn) => {
          if (cond) fn(proxy);
          return proxy;
        };
      }
      if (prop in target) return target[prop];
      return (...args) => {
        target.props[prop] = args.length <= 1 ? args[0] : args;
        return proxy;
      };
    },
  });
  return proxy;
}

function findElementById(node, id) {
  if (!node || typeof node !== 'object') return null;
  if (node.elementId === id) return node;
  for (const child of node.items ?? []) {
    const found = findElementById(child, id);
    if (found) return found;
  }
  return null;
}

const TEST_THEME = {
  popover: '#popover',
  foreground: '#foreground',
  muted: '#muted',
  dim: '#dim',
  raised: '#raised',
  surface: '#surface',
  background: '#background',
  border: '#border',
  hover: '#hover',
  accent: '#accent',
  solid: '#solid',
  solid_foreground: '#solid_foreground',
  blocked: '#blocked',
  done: '#done',
};

function createProjectTeamClass(mocks) {
  const { main } = loadSources();
  const bodyStart = main.indexOf('const BOARD_MAP_SHARED_KEY');
  assert.notEqual(bodyStart, -1, 'expected BOARD_MAP_SHARED_KEY in mods/project-team/main.js');
  const source = main
    .slice(bodyStart)
    .replace('export default class ProjectTeam extends View', 'class ProjectTeam extends View');
  const factory = new Function(
    'View',
    'div',
    'Button',
    'v_flex',
    'h_flex',
    'Progress',
    'ProgressTrack',
    'ProgressIndicator',
    'spaces',
    'agents',
    'panes',
    'terminals',
    'checking',
    'exec',
    'pickFolder',
    'readTextFile',
    'shared',
    'setShared',
    'appHome',
    'props',
    'theme',
    'closeOverlay',
    'nextCommand',
    `${source}\nreturn ProjectTeam;`,
  );
  return factory(
    class View {},
    () => makeElement('div'),
    { new: (id) => makeElement('Button', id) },
    () => makeElement('v_flex'),
    () => makeElement('h_flex'),
    { new: (id) => makeElement('Progress', id) },
    { new: () => makeElement('ProgressTrack') },
    { new: () => makeElement('ProgressIndicator') },
    mocks.spaces,
    mocks.agents,
    mocks.panes,
    mocks.terminals,
    () => false,
    mocks.exec ?? (async () => ({ code: 0, stdout: '{}' })),
    mocks.pickFolder ?? (async () => null),
    mocks.readTextFile ?? (async () => ''),
    mocks.shared,
    mocks.setShared,
    mocks.appHome ?? (() => 'C:/herdr'),
    () => ({ overlay: mocks.overlayId ?? 'ov-project-team' }),
    () => TEST_THEME,
    mocks.closeOverlay,
    mocks.nextCommand ?? (async () => null),
  );
}

function makeReadyDialog({
  spaceId = 'sp-a',
  tabId = 'tab-1',
  parent = 'hermes-a',
  folder = 'C:/proj',
  board = 'proj-a',
  readbackOverride = null,
} = {}) {
  let activeSpaceId = spaceId;
  let boardMap = {};
  const closedOverlays = [];
  const spawned = [];
  let notifyCount = 0;

  const ProjectTeam = createProjectTeamClass({
    overlayId: 'ov-team-1',
    spaces: () => [
      {
        id: activeSpaceId,
        name: 'Project Space',
        active: true,
        machine: null,
        tabs: [{ id: tabId, name: 'Main', active: true }],
      },
    ],
    agents: () => [],
    panes: () => [{ tab: tabId, terminal: parent, program: { key: 'hermes' } }],
    terminals: () => [{ address: parent, state: 'live', status: { app: 'hermes' } }],
    shared: () => boardMap,
    setShared: (_key, next) => {
      boardMap = readbackOverride ? readbackOverride(next) : next;
    },
    closeOverlay: (id) => closedOverlays.push(id),
  });

  const cx = {
    focus_handle: () => ({ focus() {}, release() {} }),
    notify: () => { notifyCount += 1; },
    timer: { every: () => {} },
    spawn: (fn) => {
      const p = fn(cx);
      spawned.push(p);
      return p;
    },
  };

  const view = new ProjectTeam();
  view.overlayId = 'ov-team-1';
  view.focus = cx.focus_handle();
  view.spaceId = spaceId;
  view.spaceName = 'Project Space';
  view.tabId = tabId;
  view.tabName = 'Main';
  view.parent = parent;
  view.folder = folder;
  view.planBoard = board;
  view.plan = { existing: {}, missing: [] };
  view.planKey = view.contextKey();
  view.busy = null;
  view.done = false;
  view.closed = false;

  const makeWorkers = (needsTrust = false) => ({
    Athena: { address: 'w-1', name: 'athena-1', reused: false },
    Hephaestus: { address: 'w-2', name: 'hephaestus-1', reused: false },
    Themis: { address: 'w-3', name: 'themis-1', reused: false },
    Argus: { address: 'w-4', name: 'argus-1', reused: false },
    Atlas: { address: 'w-5', name: 'atlas-1', reused: false, needs_trust: needsTrust },
  });

  return {
    view,
    cx,
    spawned,
    closedOverlays,
    makeWorkers,
    getBoardMap: () => boardMap,
    getNotifyCount: () => notifyCount,
    switchActiveSpace: (nextId) => { activeSpaceId = nextId; },
  };
}

test('Team modal auto-closes exact overlay on verified success without Atlas trust, and stays open for trust, errors, stale scope, or Preview', async () => {
  // 1. Auto-close when all workers + board binding read-back succeed and Atlas does not need trust.
  const ok = makeReadyDialog();
  ok.view.runProvision = async () => ({
    space_id: 'sp-a',
    parent: 'hermes-a',
    folder: 'C:/proj',
    board: 'proj-a',
    workers: ok.makeWorkers(false),
  });
  ok.view.request('apply', ok.cx);
  await Promise.all(ok.spawned);
  assert.equal(ok.view.done, true);
  assert.equal(ok.view.closed, true);
  assert.equal(ok.getBoardMap()['sp-a'], 'proj-a');
  assert.deepEqual(ok.closedOverlays, ['ov-team-1']);

  // 2. Keep modal open when Atlas needs folder trust so user sees trust guidance.
  const trust = makeReadyDialog();
  trust.view.runProvision = async () => ({
    space_id: 'sp-a',
    parent: 'hermes-a',
    folder: 'C:/proj',
    board: 'proj-a',
    workers: trust.makeWorkers(true),
  });
  trust.view.request('apply', trust.cx);
  await Promise.all(trust.spawned);
  assert.equal(trust.view.done, true);
  assert.equal(trust.view.closed, false);
  assert.deepEqual(trust.closedOverlays, []);
  assert.match(trust.view.progress.message, /trust/i);

  // 3. Preview (plan) never closes the modal.
  const preview = makeReadyDialog();
  preview.view.plan = null;
  preview.view.runProvision = async () => ({
    space_id: 'sp-a',
    parent: 'hermes-a',
    folder: 'C:/proj',
    board: 'proj-a',
    roster: { existing: {}, missing: [{ role: 'Athena' }] },
  });
  preview.view.request('plan', preview.cx);
  await Promise.all(preview.spawned);
  assert.deepEqual(preview.view.plan.missing.map((r) => r.role), ['Athena']);
  assert.equal(preview.view.done, false);
  assert.equal(preview.view.closed, false);
  assert.deepEqual(preview.closedOverlays, []);

  // 4. Stale scope after async apply never closes or binds.
  const stale = makeReadyDialog();
  stale.view.runProvision = async () => {
    stale.switchActiveSpace('sp-other');
    return {
      space_id: 'sp-a',
      parent: 'hermes-a',
      folder: 'C:/proj',
      board: 'proj-a',
      workers: stale.makeWorkers(false),
    };
  };
  stale.view.request('apply', stale.cx);
  await Promise.all(stale.spawned);
  assert.equal(stale.view.done, false);
  assert.equal(stale.view.closed, false);
  assert.deepEqual(stale.closedOverlays, []);
  assert.match(stale.view.partial, /^Partial failure:/);

  // 5. Partial failure (missing worker or failed board read-back) never closes.
  const missingWorker = makeReadyDialog();
  missingWorker.view.runProvision = async () => {
    const workers = missingWorker.makeWorkers(false);
    delete workers.Atlas;
    return {
      space_id: 'sp-a',
      parent: 'hermes-a',
      folder: 'C:/proj',
      board: 'proj-a',
      workers,
    };
  };
  missingWorker.view.request('apply', missingWorker.cx);
  await Promise.all(missingWorker.spawned);
  assert.equal(missingWorker.view.done, false);
  assert.equal(missingWorker.view.closed, false);
  assert.deepEqual(missingWorker.closedOverlays, []);
  assert.match(missingWorker.view.partial, /^Partial failure:/);

  const badReadback = makeReadyDialog({ readbackOverride: () => ({}) });
  badReadback.view.runProvision = async () => ({
    space_id: 'sp-a',
    parent: 'hermes-a',
    folder: 'C:/proj',
    board: 'proj-a',
    workers: badReadback.makeWorkers(false),
  });
  badReadback.view.request('apply', badReadback.cx);
  await Promise.all(badReadback.spawned);
  assert.equal(badReadback.view.done, false);
  assert.equal(badReadback.view.closed, false);
  assert.deepEqual(badReadback.closedOverlays, []);
  assert.match(badReadback.view.partial, /^Partial failure:/);
});

test('Team button states enforce Review-first, grey disabled Initialize, command guard, lock on done, fresh View reset, and Retry review on partial failure', async () => {
  function assertGreyDisabled(btn, label) {
    assert.equal(btn.props.disabled, true, `${label} should be disabled`);
    assert.notEqual(btn.props.bg, TEST_THEME.solid, `${label} must not use solid bright bg while disabled`);
    assert.notEqual(btn.props.text_color, TEST_THEME.solid_foreground, `${label} must not use solid_foreground while disabled`);
    assert.ok(
      [TEST_THEME.raised, TEST_THEME.surface, TEST_THEME.background].includes(btn.props.bg),
      `${label} should use a muted/raised background while disabled, got ${btn.props.bg}`,
    );
    assert.ok(
      [TEST_THEME.muted, TEST_THEME.dim].includes(btn.props.text_color),
      `${label} should use muted/dim text while disabled, got ${btn.props.text_color}`,
    );
  }

  function makeHarness({ nextCommand } = {}) {
    let boardMap = {};
    const closedOverlays = [];
    const spawned = [];
    const ProjectTeam = createProjectTeamClass({
      overlayId: 'ov-team-states',
      spaces: () => [
        {
          id: 'sp-a',
          name: 'Project Space',
          active: true,
          machine: null,
          tabs: [{ id: 'tab-1', name: 'Main', active: true }],
        },
      ],
      agents: () => [],
      panes: () => [{ tab: 'tab-1', terminal: 'hermes-a', program: { key: 'hermes' } }],
      terminals: () => [{ address: 'hermes-a', state: 'live', status: { app: 'hermes' } }],
      shared: () => boardMap,
      setShared: (_k, next) => { boardMap = next; },
      closeOverlay: (id) => closedOverlays.push(id),
      nextCommand,
    });

    const cx = {
      focus_handle: () => ({ focus() {}, release() {} }),
      notify: () => {},
      timer: { every: () => {} },
      spawn: (fn) => {
        const p = fn(cx);
        spawned.push(p);
        return p;
      },
    };

    const view = new ProjectTeam();
    view.overlayId = 'ov-team-states';
    view.focus = cx.focus_handle();
    view.spaceId = 'sp-a';
    view.spaceName = 'Project Space';
    view.tabId = 'tab-1';
    view.tabName = 'Main';
    view.parent = 'hermes-a';
    view.folder = 'C:/proj';
    view.plan = null;
    view.planBoard = null;
    view.planKey = null;
    view.busy = null;
    view.done = false;
    view.closed = false;

    const buttons = () => {
      const tree = view.render();
      return {
        review: findElementById(tree, 'project-team-preview'),
        initialize: findElementById(tree, 'project-team-initialize'),
      };
    };

    return { view, cx, spawned, closedOverlays, buttons };
  }

  const workers = (needsTrust = false) => ({
    Athena: { address: 'w-1', name: 'athena-1', reused: false },
    Hephaestus: { address: 'w-2', name: 'hephaestus-1', reused: false },
    Themis: { address: 'w-3', name: 'themis-1', reused: false },
    Argus: { address: 'w-4', name: 'argus-1', reused: false },
    Atlas: { address: 'w-5', name: 'atlas-1', reused: false, needs_trust: needsTrust },
  });

  // 1. Initial state: Review enabled with label "Review"; Initialize disabled and visually grey.
  const h = makeHarness();
  let resolvePlan;
  let resolveApply;
  const provisionCalls = [];
  h.view.runProvision = (mode) => {
    provisionCalls.push(mode);
    if (mode === 'plan') {
      return new Promise((resolve) => { resolvePlan = resolve; });
    }
    return new Promise((resolve) => { resolveApply = resolve; });
  };

  let btns = h.buttons();
  assert.equal(btns.review.props.disabled, false);
  assert.equal(btns.review.items.join(''), 'Review');
  assert.equal(btns.initialize.items.join(''), 'Initialize');
  assertGreyDisabled(btns.initialize, 'initial Initialize');

  // Guard: Initialize before Review does nothing.
  h.view.request('apply', h.cx);
  assert.deepEqual(provisionCalls, []);

  // 2. During Review (plan in flight): both disabled, label "Reviewing…".
  h.view.request('plan', h.cx);
  btns = h.buttons();
  assert.equal(btns.review.props.disabled, true);
  assert.equal(btns.review.items.join(''), 'Reviewing…');
  assertGreyDisabled(btns.initialize, 'Initialize during Review');

  resolvePlan({
    space_id: 'sp-a',
    parent: 'hermes-a',
    folder: 'C:/proj',
    board: 'proj-a',
    roster: { existing: {}, missing: [{ role: 'Athena' }] },
  });
  await Promise.all(h.spawned);

  // 3. After valid Review: Review is disabled ("Review"), Initialize is active (solid bright).
  btns = h.buttons();
  assert.equal(btns.review.props.disabled, true, 'Review must be disabled after a valid plan');
  assert.equal(btns.review.items.join(''), 'Review');
  assert.equal(btns.initialize.props.disabled, false, 'Initialize must be enabled after a valid plan');
  assert.equal(btns.initialize.props.bg, TEST_THEME.solid);
  assert.equal(btns.initialize.props.text_color, TEST_THEME.solid_foreground);

  // Guard: triggering "preview" / request("plan") again when valid Review already exists does not re-run plan.
  h.view.request('plan', h.cx);
  assert.deepEqual(provisionCalls, ['plan']);

  // 4. During apply: both Review and Initialize disabled; Initialize visually grey ("Initializing…").
  h.view.request('apply', h.cx);
  btns = h.buttons();
  assert.equal(btns.review.props.disabled, true);
  assert.equal(btns.initialize.items.join(''), 'Initializing…');
  assertGreyDisabled(btns.initialize, 'Initialize during apply');

  // Guard: neither command runs while busy.
  h.view.request('plan', h.cx);
  h.view.request('apply', h.cx);
  assert.deepEqual(provisionCalls, ['plan', 'apply']);

  // 5. Complete apply with Atlas trust pending -> modal stays open, trust guidance visible, both buttons locked.
  resolveApply({
    space_id: 'sp-a',
    parent: 'hermes-a',
    folder: 'C:/proj',
    board: 'proj-a',
    workers: workers(true),
  });
  await Promise.all(h.spawned);
  assert.equal(h.view.done, true);
  assert.equal(h.view.closed, false);
  assert.deepEqual(h.closedOverlays, []);
  assert.match(h.view.progress.message, /trust/i);

  btns = h.buttons();
  assert.equal(btns.review.props.disabled, true, 'Review stays locked after completion');
  assertGreyDisabled(btns.initialize, 'Initialize stays locked and grey after completion');
  h.view.request('plan', h.cx);
  h.view.request('apply', h.cx);
  assert.deepEqual(provisionCalls, ['plan', 'apply']);

  // 6. Fresh View resets states (Review enabled, Initialize disabled grey) and keeps "preview" command ID.
  const cmdQueue = ['preview'];
  let releaseListen;
  const listenGate = new Promise((resolve) => { releaseListen = resolve; });
  const fresh = makeHarness({
    nextCommand: async () => {
      if (cmdQueue.length) return cmdQueue.shift();
      await listenGate;
      fresh.view.closed = true;
      return null;
    },
  });
  const freshCalls = [];
  fresh.view.runProvision = async (mode) => {
    freshCalls.push(mode);
    return {
      space_id: 'sp-a',
      parent: 'hermes-a',
      folder: 'C:/proj',
      board: 'proj-a',
      roster: { existing: {}, missing: [{ role: 'Athena' }] },
    };
  };
  const freshBtns = fresh.buttons();
  assert.equal(freshBtns.review.props.disabled, false);
  assert.equal(freshBtns.review.items.join(''), 'Review');
  assertGreyDisabled(freshBtns.initialize, 'fresh View Initialize');

  const listenPromise = fresh.view.listen(fresh.cx);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.all(fresh.spawned);
  releaseListen();
  await listenPromise;
  assert.deepEqual(freshCalls, ['plan']);
  assert.equal(fresh.view.error, null);
  assert.equal(fresh.buttons().review.props.disabled, true);

  // 7. Partial failure enables "Retry review" while keeping Initialize disabled & grey; retrying Review works.
  const retry = makeHarness();
  const retryCalls = [];
  retry.view.runProvision = async (mode) => {
    retryCalls.push(mode);
    if (mode === 'plan') {
      return {
        space_id: 'sp-a',
        parent: 'hermes-a',
        folder: 'C:/proj',
        board: 'proj-a',
        roster: { existing: {}, missing: [{ role: 'Athena' }] },
      };
    }
    throw new Error('worker launch failed');
  };
  retry.view.request('plan', retry.cx);
  await Promise.all(retry.spawned);
  retry.view.request('apply', retry.cx);
  await Promise.all(retry.spawned);

  assert.equal(retry.view.done, false);
  assert.equal(retry.view.closed, false);
  assert.match(retry.view.partial, /^Partial failure:/);

  let retryBtns = retry.buttons();
  assert.equal(retryBtns.review.props.disabled, false, 'Retry review must be enabled after partial failure');
  assert.equal(retryBtns.review.items.join(''), 'Retry review');
  assertGreyDisabled(retryBtns.initialize, 'Initialize after partial failure');

  // Re-running Review after partial failure succeeds, disables Review, and re-activates Initialize.
  retry.view.request('plan', retry.cx);
  await Promise.all(retry.spawned);
  assert.deepEqual(retryCalls, ['plan', 'apply', 'plan']);
  assert.equal(retry.view.partial, null);
  retryBtns = retry.buttons();
  assert.equal(retryBtns.review.props.disabled, true);
  assert.equal(retryBtns.initialize.props.disabled, false);
  assert.equal(retryBtns.initialize.props.bg, TEST_THEME.solid);
});
