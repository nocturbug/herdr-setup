import test from 'node:test';
import assert from 'node:assert/strict';

async function loadModel() {
  try {
    return await import('../mods/kanban/model.js');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw err;
  }
}

async function loadClient() {
  try {
    return await import('../mods/kanban/client.js');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw err;
  }
}

const LOCAL_SPACE = { id: 'sp-1', name: 'herdr-layout', machine: null };
const OTHER_SPACE = { id: 'sp-2', name: 'other-proj', machine: null };
const REMOTE_SPACE = { id: 'vps/sp-1', name: 'remote-proj', machine: 'vps' };
const HERMES_BIN = 'C:/Users/example/AppData/Local/hermes/hermes.exe';

function makeTask(overrides = {}) {
  return {
    id: 't-1',
    title: 'Sample task',
    body: null,
    assignee: null,
    status: 'blocked',
    priority: 0,
    tenant: null,
    workspace_kind: 'scratch',
    workspace_path: null,
    branch_name: null,
    project_id: null,
    created_by: 'user',
    created_at: 1735390000,
    started_at: null,
    completed_at: null,
    result: null,
    skills: [],
    max_runtime_seconds: null,
    max_retries: null,
    model_override: null,
    provider_override: null,
    session_id: null,
    workflow_template_id: null,
    current_step_key: null,
    completion_contract: 'local-only',
    last_failure_error: null,
    scheduled_until: null,
    ...overrides,
  };
}

function makeShowPayload(taskOverrides = {}, extra = {}) {
  return {
    task: makeTask(taskOverrides),
    latest_summary: null,
    parents: [],
    children: [],
    comments: [],
    events: [{ kind: 'created', payload: null, created_at: 1735390000, run_id: null }],
    runs: [],
    ...extra,
  };
}

test('team handoff remains locked for delivered or uncertain attempts and shows the specialist', async () => {
  const { teamHandoff } = await loadModel();
  const comment = (body, author = 'herdr-team') => ({ author, body });
  const reserved = comment('[herdr-team:reserved] id=12345678');
  const refused = comment('[herdr-team:refused] id=12345678');
  const delivered = comment('[herdr-team:delivered] id=12345678');
  const routed = comment('[herdr-team:worker] role=Athena address=t3t');
  assert.equal(teamHandoff({ comments: [reserved] }).locked, true);
  assert.equal(teamHandoff({ comments: [reserved, refused] }).locked, false);
  assert.equal(teamHandoff({ comments: [reserved, comment('[herdr-team:refused] id=87654321')] }).locked, true);
  assert.equal(teamHandoff({ comments: [reserved, delivered, refused] }).locked, true);
  assert.equal(teamHandoff({ comments: [reserved, delivered,routed] }).worker, 'Athena · t3t');
  const uncertain = comment('[herdr-team:uncertain] id=12345678');
  const noInput = comment('[herdr-team:no-input] id=12345678 Verified nothing was typed');
  assert.equal(teamHandoff({ comments: [reserved, uncertain, noInput] }).locked, false);
  assert.equal(teamHandoff({ comments: [reserved, delivered, noInput] }).locked, true);
  assert.equal(teamHandoff({ comments: [reserved, uncertain, comment('[herdr-team:worker] id=12345678 role=Athena address=t3t turn=4'), noInput] }).locked, true);
  assert.equal(teamHandoff({ comments: [comment('[herdr-team:delivered] id=12345678', 'user')] }).locked, false);
});

test('Run task forwards the selected board and card through the local team helper and verifies readback', async () => {
  const { runTeamTask } = await loadClient();
  const calls = [];
  const detail = makeShowPayload({ id: 't_abc123', workspace_kind: 'dir', workspace_path: 'C:/proj' }, { comments: [{ author: 'herdr-team', body: '[herdr-team:delivered] Hermes' }] });
  const opts = { space: LOCAL_SPACE, board: 'qa-panel', taskId: 't_abc123', appRoot: 'C:/herdr', python: 'C:/Python/python.exe', exec: async (...args) => {
    calls.push(args);
    return { code: 0, stdout: JSON.stringify({ ok: true, board: 'qa-panel', space_id: LOCAL_SPACE.id, task_id: 't_abc123', detail, status: 'delivered' }) };
  } };
  const result = await runTeamTask(opts);
  assert.deepEqual(calls[0][1], ['-B', 'C:/herdr/mods/kanban/team_run.py', LOCAL_SPACE.id, 'qa-panel', 't_abc123']);
  assert.equal(result.readbackVerified, true);
  assert.equal(result.task.id, 't_abc123');
  await assert.rejects(runTeamTask({ ...opts, space: REMOTE_SPACE }), /local/i);
  await assert.rejects(runTeamTask({ ...opts, taskId: '--help' }), /task/i);
  assert.equal(calls.length, 1);
});

test('boardSlug and taskId accept valid identifiers and reject flags, whitespace, traversal, control chars, and non-strings', async () => {
  const model = await loadModel();
  assert.ok(model, 'expected mods/kanban/model.js to exist');

  assert.equal(model.boardSlug('default'), 'default');
  assert.equal(model.boardSlug('qa-panel'), 'qa-panel');
  assert.equal(model.boardSlug('herdr-layout-2'), 'herdr-layout-2');

  for (const badSlug of [
    '', ' ', 'qa panel', 'QA-Panel', '-qa', 'qa-', 'qa--panel',
    '--help', '-b', '../other', 'a/b', 'a\\b', 'qa\x00panel', 'qa\npanel',
    null, undefined, 42,
  ]) {
    assert.throws(() => model.boardSlug(badSlug), /board/i);
  }

  assert.equal(model.taskId('t1'), 't1');
  assert.equal(model.taskId('task-42_ok'), 'task-42_ok');

  for (const badId of [
    '', ' ', '--help', '-x', '_lead', '../t1', 'a/b', 't 1', 't\n1', 't\x001',
    null, undefined, 99,
  ]) {
    assert.throws(() => model.taskId(badId), /task/i);
  }

  assert.deepEqual(
    model.argvForBoard('qa-panel', ['list', '--json']),
    ['kanban', '--board', 'qa-panel', 'list', '--json'],
  );
  assert.throws(() => model.argvForBoard('--help', ['list']));
});

test('LANES, laneFor, and groupTasksByLane classify statuses faithfully, keep done, and surface unknown without dropping', async () => {
  const model = await loadModel();
  assert.ok(model, 'expected mods/kanban/model.js to exist');

  assert.deepEqual(model.LANES, {
    backlog: ['triage', 'todo'],
    ready: ['ready'],
    running: ['running'],
    attention: ['blocked', 'scheduled', 'review'],
    done: ['done'],
  });

  assert.equal(model.laneFor('triage'), 'backlog');
  assert.equal(model.laneFor('todo'), 'backlog');
  assert.equal(model.laneFor('ready'), 'ready');
  assert.equal(model.laneFor('running'), 'running');
  assert.equal(model.laneFor('blocked'), 'attention');
  assert.equal(model.laneFor('scheduled'), 'attention');
  assert.equal(model.laneFor('review'), 'attention');
  assert.equal(model.laneFor('done'), 'done');
  assert.equal(model.laneFor('archived'), null);
  assert.equal(model.laneFor('mystery_state'), null);

  const empty = model.groupTasksByLane([]);
  assert.deepEqual(empty.lanes, {
    backlog: [],
    ready: [],
    running: [],
    attention: [],
    done: [],
  });
  assert.deepEqual(empty.unknown, []);

  const tasks = [
    makeTask({ id: 't-tri', status: 'triage' }),
    makeTask({ id: 't-blk', status: 'blocked' }),
    makeTask({ id: 't-sch', status: 'scheduled', scheduled_until: '2026-12-30T10:00:00Z' }),
    makeTask({ id: 't-rev', status: 'review' }),
    makeTask({ id: 't-done', status: 'done', completed_at: 1735391000, result: 'Verified' }),
    makeTask({ id: 't-arch', status: 'archived' }),
    makeTask({ id: 't-unk', status: 'future_status' }),
  ];

  const grouped = model.groupTasksByLane(tasks);
  assert.deepEqual(grouped.lanes.backlog.map((t) => t.id), ['t-tri']);
  assert.deepEqual(grouped.lanes.attention.map((t) => t.id), ['t-blk', 't-sch', 't-rev']);
  assert.deepEqual(grouped.lanes.attention.map((t) => t.status), ['blocked', 'scheduled', 'review']);
  assert.deepEqual(grouped.lanes.done.map((t) => t.id), ['t-done']);
  assert.deepEqual(grouped.unknown.map((t) => t.id), ['t-unk']);
  assert.equal(grouped.lanes.done.some((t) => t.id === 't-arch'), false);
});

test('pending stale suppression rejects old space, board, or generation responses after context switches', async () => {
  const model = await loadModel();
  assert.ok(model, 'expected mods/kanban/model.js to exist');

  assert.equal(model.canAccessBoard(null, 'qa-panel'), false);
  assert.equal(model.canAccessBoard(REMOTE_SPACE, 'qa-panel'), false);
  assert.equal(model.canAccessBoard(LOCAL_SPACE, ''), false);
  assert.equal(model.canAccessBoard(LOCAL_SPACE, null), false);
  assert.equal(model.canAccessBoard(LOCAL_SPACE, 'qa-panel'), true);

  let active = { spaceId: LOCAL_SPACE.id, board: 'board-a', generation: 1 };
  const reqA = { ...active };

  // Switch to space B / board B before pending response from space A resolves.
  active = { spaceId: OTHER_SPACE.id, board: 'board-b', generation: 2 };
  assert.equal(model.isCurrentRequest(active, reqA), false);

  const reqB = { ...active };
  assert.equal(model.isCurrentRequest(active, reqB), true);

  // Same space & board, newer manual refresh generation invalidates earlier pending request.
  active = { spaceId: OTHER_SPACE.id, board: 'board-b', generation: 3 };
  assert.equal(model.isCurrentRequest(active, reqB), false);
});

test('live board read uses one read-only snapshot helper, not a list or dispatch command', async () => {
  const client = await loadClient();
  const task = { id: 't_1234', title: 'QA', status: 'blocked' };
  const snapshot = { board: { slug: 'qa-panel', default_workdir: 'C:/qa' }, tasks: [task], flow: { [task.id]: { state: 'working' } }, activity: {} };
  const calls = [];
  const result = await client.getBoardActivity({
    space: LOCAL_SPACE, board: 'qa-panel',
    appRoot: 'C:/herdr', python: 'C:/python.exe',
    exec: async (exe, argv) => { calls.push([exe, argv]); return { code: 0, stdout: JSON.stringify(snapshot) }; },
  });
  assert.deepEqual(result, snapshot);
  assert.deepEqual(calls, [['C:/python.exe', ['-B', 'C:/herdr/mods/kanban/run_status.py', '--bound-board', 'qa-panel']]]);
});

test('listBoards and listTasks parse real Hermes JSON shapes and send exact argv without shell', async () => {
  const client = await loadClient();
  assert.ok(client, 'expected mods/kanban/client.js to exist');

  const calls = [];
  const boardsJson = [
    { slug: 'default', name: 'Default', is_current: true, counts: { blocked: 1 }, total: 1 },
    { slug: 'herdr-layout', name: 'Herdr Layout', is_current: false, counts: { ready: 2, done: 1 }, total: 3 },
  ];
  const tasksJson = [
    makeTask({ id: 't-1', title: 'First task', status: 'blocked' }),
    makeTask({ id: 't-2', title: 'Completed task', status: 'done', result: 'All good' }),
  ];

  const fakeExec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (args[1] === 'boards') {
      return { code: 0, stdout: JSON.stringify(boardsJson), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify(tasksJson), stderr: '' };
  };

  const boards = await client.listBoards({ exec: fakeExec, hermesPath: HERMES_BIN });
  assert.equal(boards.length, 2);
  assert.equal(boards[1].slug, 'herdr-layout');
  assert.equal(boards[1].total, 3);

  const tasks = await client.listTasks({
    space: LOCAL_SPACE,
    board: 'herdr-layout',
    exec: fakeExec,
    hermesPath: HERMES_BIN,
  });
  assert.equal(tasks.length, 2);
  assert.equal(tasks[1].status, 'done');

  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, HERMES_BIN);
  assert.deepEqual(calls[0].args, ['kanban', 'boards', 'list', '--json']);
  assert.notEqual(calls[0].opts?.shell, true);

  assert.equal(calls[1].cmd, HERMES_BIN);
  assert.deepEqual(calls[1].args, ['kanban', '--board', 'herdr-layout', 'list', '--json']);
  assert.notEqual(calls[1].opts?.shell, true);
});

test('createBacklogTask holds task safely via --initial-status blocked, --completion-contract local-only, --idempotency-key, and -- before quoted/multiline/hyphen title & body', async () => {
  const client = await loadClient();
  assert.ok(client, 'expected mods/kanban/client.js to exist');

  const trickyTitle = '--help "quoted" title';
  const trickyBody = '--force first line\n"second" line with \'quotes\' & $(no-shell)';
  const calls = [];

  const fakeExec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return {
      code: 0,
      stdout: JSON.stringify(makeTask({
        id: 't-new',
        title: trickyTitle,
        body: trickyBody,
        status: 'blocked',
        completion_contract: 'local-only',
      })),
      stderr: '',
    };
  };

  const created = await client.createBacklogTask({
    space: LOCAL_SPACE,
    board: 'herdr-layout',
    title: trickyTitle,
    body: trickyBody,
    idempotencyKey: 'draft-1735390000-abc',
    exec: fakeExec,
    hermesPath: HERMES_BIN,
  });

  assert.equal(created.id, 't-new');
  assert.equal(created.status, 'blocked');
  assert.equal(created.title, trickyTitle);

  assert.equal(calls.length, 1);
  const { cmd, args, opts } = calls[0];
  assert.equal(cmd, HERMES_BIN);
  assert.notEqual(opts?.shell, true);
  assert.equal(args[0], 'kanban');
  assert.equal(args[1], '--board');
  assert.equal(args[2], 'herdr-layout');
  assert.equal(args[3], 'create');

  const initialIdx = args.indexOf('--initial-status');
  assert.notEqual(initialIdx, -1);
  assert.equal(args[initialIdx + 1], 'blocked');

  const contractIdx = args.indexOf('--completion-contract');
  assert.notEqual(contractIdx, -1);
  assert.equal(args[contractIdx + 1], 'local-only');

  const keyIdx = args.indexOf('--idempotency-key');
  assert.notEqual(keyIdx, -1);
  assert.equal(args[keyIdx + 1], 'draft-1735390000-abc');

  assert.ok(args.includes('--json'));
  assert.ok(args.includes(`--body=${trickyBody}`));

  const dashDashIdx = args.indexOf('--');
  assert.notEqual(dashDashIdx, -1);
  assert.equal(args[dashDashIdx + 1], trickyTitle);
});

test('editTask, commentTask, unblockTask (blocked -> ready), assignTask, and showTask record explicit --board calls and verify show readback', async () => {
  const client = await loadClient();
  assert.ok(client, 'expected mods/kanban/client.js to exist');

  const calls = [];
  let state = makeShowPayload({ id: 't-42', title: 'Initial', body: 'Orig', status: 'blocked', assignee: null });

  const fakeExec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    assert.equal(cmd, HERMES_BIN);
    assert.notEqual(opts?.shell, true);
    assert.equal(args[0], 'kanban');
    assert.equal(args[1], '--board');
    assert.equal(args[2], 'herdr-layout');

    const verb = args[3];
    if (verb === 'edit') {
      const titleArg = args.find((a) => a.startsWith('--title='));
      const bodyArg = args.find((a) => a.startsWith('--body='));
      if (titleArg) state.task.title = titleArg.slice('--title='.length);
      if (bodyArg) state.task.body = bodyArg.slice('--body='.length);
      return { code: 0, stdout: 'Edited t-42\n', stderr: '' };
    }
    if (verb === 'comment') {
      const dashIdx = args.indexOf('--');
      const commentBody = dashIdx >= 0 ? args[dashIdx + 1] : args[5];
      state = {
        ...state,
        comments: [...state.comments, { author: 'user', body: commentBody, created_at: 1735390100 }],
      };
      return { code: 0, stdout: 'Comment added to t-42\n', stderr: '' };
    }
    if (verb === 'unblock') {
      state.task.status = 'ready';
      return { code: 0, stdout: 'Unblocked t-42\n', stderr: '' };
    }
    if (verb === 'assign') {
      state.task.assignee = args[5];
      return { code: 0, stdout: 'Assigned t-42 to coder\n', stderr: '' };
    }
    if (verb === 'show') {
      return { code: 0, stdout: JSON.stringify(state), stderr: '' };
    }
    throw new Error(`Unexpected verb: ${verb}`);
  };

  const edited = await client.editTask({
    space: LOCAL_SPACE,
    board: 'herdr-layout',
    taskId: 't-42',
    title: '--updated "title"',
    body: 'Line 1\n- Line 2',
    exec: fakeExec,
    hermesPath: HERMES_BIN,
  });
  assert.equal(edited.task.title, '--updated "title"');
  assert.equal(edited.task.body, 'Line 1\n- Line 2');

  const commented = await client.commentTask({
    space: LOCAL_SPACE,
    board: 'herdr-layout',
    taskId: 't-42',
    text: '- leading hyphen comment\nwith newline',
    exec: fakeExec,
    hermesPath: HERMES_BIN,
  });
  assert.equal(commented.comments.at(-1).body, '- leading hyphen comment\nwith newline');

  const unblocked = await client.unblockTask({
    space: LOCAL_SPACE,
    board: 'herdr-layout',
    taskId: 't-42',
    reason: 'Scope verified',
    exec: fakeExec,
    hermesPath: HERMES_BIN,
  });
  assert.equal(unblocked.task.status, 'ready');

  const assigned = await client.assignTask({
    space: LOCAL_SPACE,
    board: 'herdr-layout',
    taskId: 't-42',
    profile: 'coder',
    exec: fakeExec,
    hermesPath: HERMES_BIN,
  });
  assert.equal(assigned.task.assignee, 'coder');

  const shown = await client.showTask({
    space: LOCAL_SPACE,
    board: 'herdr-layout',
    taskId: 't-42',
    exec: fakeExec,
    hermesPath: HERMES_BIN,
  });
  assert.equal(shown.task.id, 't-42');
  assert.equal(shown.task.status, 'ready');
  assert.equal(shown.task.assignee, 'coder');

  assert.deepEqual(
    calls.map((c) => c.args[3]),
    ['edit', 'show', 'comment', 'show', 'unblock', 'show', 'assign', 'show', 'show'],
  );

  // Check comment uses -- before text so leading hyphen stays text.
  const commentCall = calls[2].args;
  const commentDash = commentCall.indexOf('--');
  assert.notEqual(commentDash, -1);
  assert.equal(commentCall[commentDash + 1], '- leading hyphen comment\nwith newline');

  // Check unblock passes --reason=...
  assert.ok(calls[4].args.includes('--reason=Scope verified'));
});

test('client rejects invalid project scope, remote spaces, invalid IDs, empty required text, nonzero exit (without leaking body), and invalid JSON', async () => {
  const client = await loadClient();
  assert.ok(client, 'expected mods/kanban/client.js to exist');

  let called = 0;
  const shouldNotRun = async () => {
    called += 1;
    return { code: 0, stdout: '{}', stderr: '' };
  };

  // Invalid / missing / remote scope on read, create, and release (unblock/assign).
  await assert.rejects(() => client.listTasks({ space: null, board: 'qa-panel', exec: shouldNotRun, hermesPath: HERMES_BIN }));
  await assert.rejects(() => client.listTasks({ space: REMOTE_SPACE, board: 'qa-panel', exec: shouldNotRun, hermesPath: HERMES_BIN }));
  await assert.rejects(() => client.listTasks({ space: LOCAL_SPACE, board: '', exec: shouldNotRun, hermesPath: HERMES_BIN }));
  await assert.rejects(() => client.unblockTask({ space: null, board: 'qa-panel', taskId: 't-1', exec: shouldNotRun, hermesPath: HERMES_BIN }));
  await assert.rejects(() => client.unblockTask({ space: REMOTE_SPACE, board: 'qa-panel', taskId: 't-1', exec: shouldNotRun, hermesPath: HERMES_BIN }));
  await assert.rejects(() => client.unblockTask({ space: LOCAL_SPACE, board: '--bad', taskId: 't-1', exec: shouldNotRun, hermesPath: HERMES_BIN }));
  await assert.rejects(() => client.assignTask({ space: REMOTE_SPACE, board: 'qa-panel', taskId: 't-1', profile: 'coder', exec: shouldNotRun, hermesPath: HERMES_BIN }));

  // Invalid IDs and empty/invalid required text.
  await assert.rejects(() => client.showTask({ space: LOCAL_SPACE, board: 'qa-panel', taskId: '--help', exec: shouldNotRun, hermesPath: HERMES_BIN }));
  await assert.rejects(() => client.createBacklogTask({ space: LOCAL_SPACE, board: 'qa-panel', title: '   ', idempotencyKey: 'k1', exec: shouldNotRun, hermesPath: HERMES_BIN }));
  await assert.rejects(() => client.createBacklogTask({ space: LOCAL_SPACE, board: 'qa-panel', title: 123, idempotencyKey: 'k1', exec: shouldNotRun, hermesPath: HERMES_BIN }));
  await assert.rejects(() => client.createBacklogTask({ space: LOCAL_SPACE, board: 'qa-panel', title: 'Valid', idempotencyKey: '', exec: shouldNotRun, hermesPath: HERMES_BIN }));
  await assert.rejects(() => client.commentTask({ space: LOCAL_SPACE, board: 'qa-panel', taskId: 't-1', text: '   ', exec: shouldNotRun, hermesPath: HERMES_BIN }));
  await assert.rejects(() => client.editTask({ space: LOCAL_SPACE, board: 'qa-panel', taskId: 't-1', exec: shouldNotRun, hermesPath: HERMES_BIN }));
  await assert.rejects(() => client.assignTask({ space: LOCAL_SPACE, board: 'qa-panel', taskId: 't-1', profile: '--bad', exec: shouldNotRun, hermesPath: HERMES_BIN }));

  assert.equal(called, 0, 'invalid scope, ID, or required text must fail before invoking exec');

  // Nonzero exit code must reject and must not leak sensitive body text in error message.
  const secretBody = 'SENSITIVE_SECRET_BODY_DO_NOT_LEAK';
  const failExec = async () => ({ code: 2, stdout: '', stderr: 'board not found' });
  await assert.rejects(
    () => client.createBacklogTask({
      space: LOCAL_SPACE,
      board: 'qa-panel',
      title: 'Test failure',
      body: secretBody,
      idempotencyKey: 'k-fail',
      exec: failExec,
      hermesPath: HERMES_BIN,
    }),
    (err) => !String(err?.message ?? '').includes(secretBody),
  );

  // Invalid JSON must reject cleanly.
  const badJsonExec = async () => ({ code: 0, stdout: 'not valid json{', stderr: '' });
  await assert.rejects(() => client.listTasks({
    space: LOCAL_SPACE,
    board: 'qa-panel',
    exec: badJsonExec,
    hermesPath: HERMES_BIN,
  }));
  await assert.rejects(() => client.showTask({
    space: LOCAL_SPACE,
    board: 'qa-panel',
    taskId: 't-1',
    exec: badJsonExec,
    hermesPath: HERMES_BIN,
  }));
});

test('hermesCliPath, workspaceMatchesSpace, boardWorkspace, one-to-one binding, createBoard --default-workdir, listAssignees, and uncertain readback handling', async () => {
  const model = await loadModel();
  const client = await loadClient();
  assert.ok(model && client);

  assert.equal(client.hermesCliPath('C:\\Users\\example', 'windows'), 'C:\\Users\\example/AppData/Local/hermes/bin/hermes.exe');
  assert.equal(client.hermesCliPath('', 'windows'), null);
  assert.equal(client.hermesCliPath('/Users/example', 'macos'), 'hermes');

  const spaceWithTempFolder = { id: 'sp-1', name: 'herdr-layout', machine: null, folder: 'C:\\Users\\example\\AppData\\Local\\Temp\\x' };
  const boardMeta = { slug: 'herdr-layout', name: 'Herdr Layout', default_workdir: 'F:\\Projects\\example' };
  const boardWithoutWorkdir = { slug: 'legacy-board', name: 'Legacy' };

  assert.equal(model.boardWorkspace(boardMeta), 'F:\\Projects\\example');
  assert.equal(model.boardWorkspace(boardWithoutWorkdir), null);
  assert.equal(model.boardWorkspace({ slug: 'rel', default_workdir: 'relative/path' }), null);

  // Task workspace must match explicit board default_workdir, never SpaceInfo.folder.
  assert.equal(
    model.workspaceMatchesSpace({ workspace_kind: 'dir', workspace_path: 'F:/Projects/example/' }, boardMeta),
    true,
  );
  assert.equal(
    model.workspaceMatchesSpace({ workspace_kind: 'dir', workspace_path: spaceWithTempFolder.folder }, boardMeta),
    false,
  );
  assert.equal(
    model.workspaceMatchesSpace({ workspace_kind: 'dir', workspace_path: 'F:/Projects/example' }, boardWithoutWorkdir),
    false,
  );
  assert.equal(
    model.workspaceMatchesSpace({ workspace_kind: 'scratch', workspace_path: null }, boardMeta),
    false,
  );

  // One-to-one space <-> board binding check.
  const map = { 'sp-1': 'herdr-layout' };
  assert.equal(model.spaceBoardSlug(map, spaceWithTempFolder), 'herdr-layout');
  assert.equal(model.spaceBoardSlug({ 'sp-1': '--bad' }, spaceWithTempFolder), null);
  assert.equal(model.canBindBoardToSpace(map, 'sp-1', 'herdr-layout'), true);
  assert.equal(model.canBindBoardToSpace(map, 'sp-2', 'herdr-layout'), false);
  assert.equal(model.canBindBoardToSpace(map, 'sp-2', 'other-board'), true);

  const calls = [];
  let createdOnServer = false;
  const fakeExec = async (cmd, args) => {
    calls.push({ cmd, args });
    if (args[1] === 'boards' && args[2] === 'create') {
      createdOnServer = true;
      return { code: 0, stdout: 'Board created\n', stderr: '' };
    }
    if (args[1] === 'boards' && args[2] === 'list') {
      const boards = createdOnServer
        ? [
            { slug: 'existing-proj', name: 'Existing', default_workdir: 'F:/other', counts: {}, total: 0 },
            { slug: 'new-proj', name: 'New Proj', default_workdir: 'F:/Projects/example', counts: {}, total: 0 },
          ]
        : [{ slug: 'existing-proj', name: 'Existing', default_workdir: 'F:/other', counts: {}, total: 0 }];
      return { code: 0, stdout: JSON.stringify(boards), stderr: '' };
    }
    if (args[3] === 'assignees') {
      return {
        code: 0,
        stdout: JSON.stringify([
          { name: 'coder', on_disk: true, counts: {} },
          { name: 'ghost', on_disk: false, counts: { done: 1 } },
        ]),
        stderr: '',
      };
    }
    return {
      code: 0,
      stdout: JSON.stringify(makeTask({ id: 't-ws', workspace_kind: 'dir', workspace_path: 'F:/Projects/example' })),
      stderr: '',
    };
  };

  // createBoard requires absolute defaultWorkdir and rejects duplicate slugs.
  await assert.rejects(() => client.createBoard({ slug: 'new-proj', defaultWorkdir: 'relative/path', exec: fakeExec, hermesPath: HERMES_BIN }));
  await assert.rejects(() => client.createBoard({ slug: 'existing-proj', defaultWorkdir: 'F:/Projects/example', exec: fakeExec, hermesPath: HERMES_BIN }));

  const board = await client.createBoard({
    slug: 'new-proj',
    name: 'New Proj',
    defaultWorkdir: 'F:/Projects/example',
    exec: fakeExec,
    hermesPath: HERMES_BIN,
  });
  assert.equal(board.slug, 'new-proj');
  assert.equal(board.default_workdir, 'F:/Projects/example');
  const createBoardCall = calls.find((c) => c.args[2] === 'create');
  assert.deepEqual(createBoardCall.args, [
    'kanban', 'boards', 'create', 'new-proj',
    '--default-workdir=F:/Projects/example',
    '--name=New Proj',
  ]);
  assert.equal(createBoardCall.args.includes('--switch'), false);

  const profiles = await client.listAssignees({ space: spaceWithTempFolder, board: 'new-proj', exec: fakeExec, hermesPath: HERMES_BIN });
  assert.deepEqual(profiles, ['coder']);

  await client.createBacklogTask({
    space: spaceWithTempFolder,
    board: 'new-proj',
    title: 'Scoped task',
    idempotencyKey: 'k-ws',
    workspaceDir: board.default_workdir,
    exec: fakeExec,
    hermesPath: HERMES_BIN,
  });
  assert.ok(calls.at(-1).args.includes('--workspace=dir:F:/Projects/example'));

  // Uncertain readback after successful comment write must NOT re-post comment or throw retryable error.
  let commentCount = 0;
  const flakyReadbackExec = async (_cmd, args) => {
    if (args[3] === 'comment') {
      commentCount += 1;
      return { code: 0, stdout: 'Comment added\n', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'transient read error' };
  };
  const ack = await client.commentTask({
    space: spaceWithTempFolder,
    board: 'new-proj',
    taskId: 't-ws',
    text: 'One-shot comment',
    exec: flakyReadbackExec,
    hermesPath: HERMES_BIN,
  });
  assert.equal(commentCount, 1);
  assert.equal(ack.writeAcknowledged, true);
  assert.equal(ack.readbackVerified, false);
});
