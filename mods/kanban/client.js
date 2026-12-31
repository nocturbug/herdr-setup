import {
  argvForBoard,
  boardSlug,
  isAbsoluteWorkspacePath,
  isLocalScope,
  normalizeFsPath,
  taskId,
} from './model.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TITLE_LEN = 160;
const MAX_BODY_BYTES = 8192;
const MAX_REASON_LEN = 512;
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function utf8ByteLength(str) {
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(str).length;
  }
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

export function hermesCliPath(homeDir, platform = null) {
  const isWindows = platform === 'windows'
    || (typeof homeDir === 'string' && /^[A-Za-z]:[\\/]/.test(homeDir));
  if (isWindows) {
    if (typeof homeDir !== 'string' || homeDir.trim().length === 0) return null;
    return `${homeDir.replace(/[\\/]+$/, '')}/AppData/Local/hermes/bin/hermes.exe`;
  }
  return 'hermes';
}

function assertHermesPath(hermesPath) {
  if (typeof hermesPath !== 'string' || !hermesPath.trim() || /[\r\n\0]/.test(hermesPath)) {
    throw new Error('Hermes CLI path is unavailable');
  }
}

function assertExec(exec) {
  if (typeof exec !== 'function') {
    throw new Error('Hermes CLI executor is unavailable');
  }
}

function assertScope(space, board) {
  if (!isLocalScope(space)) {
    throw new Error('Kanban requires a local active project space');
  }
  return boardSlug(board);
}

function validateTitle(title) {
  if (typeof title !== 'string') {
    throw new Error('Kanban task title must be text');
  }
  const trimmed = title.trim();
  if (!trimmed) {
    throw new Error('Kanban task title is required');
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error('Kanban task title must be single-line');
  }
  if (trimmed.length > MAX_TITLE_LEN) {
    throw new Error('Kanban task title exceeds 160 characters');
  }
  return trimmed;
}

function validateBody(body) {
  if (body === undefined || body === null) return null;
  if (typeof body !== 'string') {
    throw new Error('Kanban description must be text');
  }
  if (body.includes('\0')) {
    throw new Error('Kanban description contains invalid characters');
  }
  if (utf8ByteLength(body) > MAX_BODY_BYTES) {
    throw new Error('Kanban description exceeds 8 KiB');
  }
  return body;
}

function validateRequiredText(value, label, maxBytes) {
  if (typeof value !== 'string') {
    throw new Error(`Kanban ${label} must be text`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Kanban ${label} is required`);
  }
  if (trimmed.includes('\0')) {
    throw new Error(`Kanban ${label} contains invalid characters`);
  }
  if (utf8ByteLength(trimmed) > maxBytes) {
    throw new Error(`Kanban ${label} exceeds maximum length`);
  }
  return trimmed;
}

function validateIdentifier(value, label) {
  if (typeof value !== 'string') {
    throw new Error(`Kanban ${label} is required`);
  }
  const trimmed = value.trim();
  if (!trimmed || !IDENTIFIER_RE.test(trimmed)) {
    throw new Error(`Invalid Kanban ${label}`);
  }
  return trimmed;
}

async function runHermes(exec, hermesPath, argv, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  assertExec(exec);
  assertHermesPath(hermesPath);

  const opts = { timeout: timeoutMs };
  if (typeof cwd === 'string' && cwd.length > 0) {
    opts.cwd = cwd;
  }

  let res;
  try {
    res = await exec(hermesPath, argv, opts);
  } catch {
    throw new Error('Kanban CLI execution failed');
  }

  if (!res || typeof res !== 'object' || res.code !== 0) {
    const code = typeof res?.code === 'number' ? res.code : 'unknown';
    throw new Error(`Kanban CLI command failed (exit ${code})`);
  }
  return typeof res.stdout === 'string' ? res.stdout : '';
}

function parseJson(stdout, actionLabel) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    throw new Error(`Kanban ${actionLabel} returned empty output`);
  }
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`Kanban ${actionLabel} returned invalid JSON`);
  }
}

async function readbackAfterWrite(opts) {
  try {
    const detail = await showTask(opts);
    return { ...detail, readbackVerified: true, writeAcknowledged: true };
  } catch {
    return {
      task: null,
      taskId: opts.taskId,
      readbackVerified: false,
      writeAcknowledged: true,
    };
  }
}

/** @typedef {{id: string, title: string, status: string, body?: string, assignee?: string|null, workspace_kind?: string, workspace_path?: string, result?: string, last_comment?: number|null, last_event?: number|null}} BoardCard */
/** @param {{space?: {id: string, machine?: string | null}, board?: string, appRoot?: string, python?: string, exec?: Function}} options
 * @returns {Promise<{board: {slug: string, default_workdir?: string|null}, tasks: BoardCard[], activity: Record<string, string>, flow: Record<string, import('./model.js').ManualCardState>}>} */
export async function getBoardActivity({ space, board, appRoot, python, exec } = {}) {
  const slug = assertScope(space, board);
  if (!appRoot || !python || ![appRoot, python].every(isAbsoluteWorkspacePath) || typeof exec !== 'function') {
    throw new Error('Project Team status is unavailable');
  }
  const helper = `${appRoot.replace(/[\\/]+$/, '')}/mods/kanban/run_status.py`;
  const res = await exec(python, ['-B', helper, '--bound-board', slug], { timeout: 4000 });
  if (res?.code !== 0) throw new Error(`Could not read bound Kanban board "${slug}"`);
  const data = parseJson(res.stdout, 'board activity');
  if (data?.board?.slug !== slug || !Array.isArray(data.tasks) || !data.activity || !data.flow || Array.isArray(data.activity) || Array.isArray(data.flow)
      || typeof data.activity !== 'object' || typeof data.flow !== 'object') {
    throw new Error('Kanban board activity returned unexpected payload');
  }
  return data;
}

export async function runTeamTask({ space, board, taskId: rawId, appRoot, python, exec } = {}) {
  const slug = assertScope(space, board);
  const id = taskId(rawId);
  if (!/^t_[0-9a-f]+$/i.test(id)) throw new Error('Invalid Kanban task ID');
  if (!isAbsoluteWorkspacePath(appRoot) || !isAbsoluteWorkspacePath(python)) throw new Error('Project Team Python configuration is unavailable');
  const res = await exec(python, ['-B', `${appRoot.replace(/[\\/]+$/, '')}/mods/kanban/team_run.py`, space.id, slug, id], { timeout: 90_000 });
  let out;
  try { out = JSON.parse(res.stdout); } catch { throw new Error('Team delivery could not be confirmed. Refresh the card and inspect Hermes before retrying.'); }
  if (res.code !== 0 || !out?.ok) throw new Error(typeof out?.error === 'string' ? out.error.slice(0, 400) : 'Team delivery was not confirmed. Inspect the card before retrying.');
  if (out.status !== 'delivered' || out.space_id !== space.id || out.board !== slug || out.task_id !== id || out.detail?.task?.id !== id) {
    throw new Error('Team delivery readback did not match the selected card. Inspect Hermes before retrying.');
  }
  return { ...out.detail, writeAcknowledged: true, readbackVerified: true };
}

export async function listBoards({ exec, hermesPath, cwd, timeoutMs } = {}) {
  const stdout = await runHermes(exec, hermesPath, ['kanban', 'boards', 'list', '--json'], { cwd, timeoutMs });
  const data = parseJson(stdout, 'boards list');
  if (!Array.isArray(data)) {
    throw new Error('Kanban boards list returned unexpected payload');
  }
  return data;
}

export async function listTasks({ space, board, exec, hermesPath, cwd, timeoutMs } = {}) {
  const slug = assertScope(space, board);
  const argv = argvForBoard(slug, ['list', '--json']);
  const stdout = await runHermes(exec, hermesPath, argv, { cwd, timeoutMs });
  const data = parseJson(stdout, 'task list');
  if (!Array.isArray(data)) {
    throw new Error('Kanban task list returned unexpected payload');
  }
  return data;
}

export async function showTask({ space, board, taskId: rawId, exec, hermesPath, cwd, timeoutMs } = {}) {
  const slug = assertScope(space, board);
  const id = taskId(rawId);
  const argv = argvForBoard(slug, ['show', id, '--json']);
  const stdout = await runHermes(exec, hermesPath, argv, { cwd, timeoutMs });
  const data = parseJson(stdout, 'task show');
  if (!data || typeof data !== 'object' || Array.isArray(data) || !data.task || data.task.id !== id) {
    throw new Error('Kanban task readback returned unexpected payload');
  }
  return data;
}

export async function createBacklogTask({
  space,
  board,
  title,
  body,
  idempotencyKey,
  workspaceDir,
  project,
  exec,
  hermesPath,
  cwd,
  timeoutMs,
} = {}) {
  const slug = assertScope(space, board);
  const cleanTitle = validateTitle(title);
  const cleanBody = validateBody(body);
  const cleanKey = validateIdentifier(idempotencyKey, 'idempotency key');

  const args = [
    'create',
    '--initial-status',
    'blocked',
    '--completion-contract',
    'local-only',
    '--idempotency-key',
    cleanKey,
    '--json',
  ];
  if (cleanBody !== null && cleanBody.length > 0) {
    args.push(`--body=${cleanBody}`);
  }
  if (workspaceDir !== undefined && workspaceDir !== null && workspaceDir !== '') {
    if (!isAbsoluteWorkspacePath(workspaceDir)) {
      throw new Error('Kanban workspace folder must be an absolute path');
    }
    args.push(`--workspace=dir:${workspaceDir.trim()}`);
  }
  if (project !== undefined && project !== null && project !== '') {
    args.push(`--project=${validateIdentifier(project, 'project')}`);
  }
  args.push('--', cleanTitle);

  const stdout = await runHermes(exec, hermesPath, argvForBoard(slug, args), { cwd, timeoutMs });
  const data = parseJson(stdout, 'task create');
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.id !== 'string' || !data.id) {
    throw new Error('Kanban task create returned unexpected payload');
  }
  return data;
}

export async function createBoard({ slug, name, defaultWorkdir, exec, hermesPath, cwd, timeoutMs } = {}) {
  const validSlug = boardSlug(slug);
  if (!isAbsoluteWorkspacePath(defaultWorkdir)) {
    throw new Error('Board creation requires an absolute workspace folder');
  }
  const cleanWorkdir = defaultWorkdir.trim();

  const existing = await listBoards({ exec, hermesPath, cwd, timeoutMs });
  if (existing.some((b) => b && b.slug === validSlug)) {
    throw new Error(`Kanban board "${validSlug}" already exists`);
  }

  const args = ['kanban', 'boards', 'create', validSlug, `--default-workdir=${cleanWorkdir}`];
  if (name !== undefined && name !== null && String(name).trim() !== '') {
    if (typeof name !== 'string' || /[\r\n\0]/.test(name) || name.trim().length > 80) {
      throw new Error('Invalid Kanban board name');
    }
    args.push(`--name=${name.trim()}`);
  }

  await runHermes(exec, hermesPath, args, { cwd, timeoutMs });
  const boards = await listBoards({ exec, hermesPath, cwd, timeoutMs });
  const found = boards.find((b) => b && b.slug === validSlug);
  if (!found || normalizeFsPath(found.default_workdir) !== normalizeFsPath(cleanWorkdir)) {
    throw new Error('Kanban board creation could not be verified');
  }
  return found;
}

export async function listAssignees({ space, board, exec, hermesPath, cwd, timeoutMs } = {}) {
  const slug = assertScope(space, board);
  const stdout = await runHermes(exec, hermesPath, argvForBoard(slug, ['assignees', '--json']), { cwd, timeoutMs });
  const data = parseJson(stdout, 'assignees');
  if (!Array.isArray(data)) {
    throw new Error('Kanban assignees returned unexpected payload');
  }
  return data
    .filter((entry) => entry && entry.on_disk === true && typeof entry.name === 'string' && entry.name.trim().length > 0)
    .map((entry) => entry.name.trim());
}

export async function editTask({ space, board, taskId: rawId, title, body, exec, hermesPath, cwd, timeoutMs } = {}) {
  const slug = assertScope(space, board);
  const id = taskId(rawId);

  const args = ['edit', id];
  if (title !== undefined) {
    args.push(`--title=${validateTitle(title)}`);
  }
  if (body !== undefined) {
    const cleanBody = validateBody(body);
    if (cleanBody !== null) {
      args.push(`--body=${cleanBody}`);
    }
  }
  if (args.length === 2) {
    throw new Error('Kanban edit requires title or body');
  }

  await runHermes(exec, hermesPath, argvForBoard(slug, args), { cwd, timeoutMs });
  return readbackAfterWrite({ space, board: slug, taskId: id, exec, hermesPath, cwd, timeoutMs });
}

export async function commentTask({ space, board, taskId: rawId, text, exec, hermesPath, cwd, timeoutMs } = {}) {
  const slug = assertScope(space, board);
  const id = taskId(rawId);
  const cleanText = validateRequiredText(text, 'comment', MAX_BODY_BYTES);

  await runHermes(exec, hermesPath, argvForBoard(slug, ['comment', id, '--', cleanText]), { cwd, timeoutMs });
  return readbackAfterWrite({ space, board: slug, taskId: id, exec, hermesPath, cwd, timeoutMs });
}

export async function unblockTask({ space, board, taskId: rawId, reason, exec, hermesPath, cwd, timeoutMs } = {}) {
  const slug = assertScope(space, board);
  const id = taskId(rawId);

  const args = ['unblock'];
  if (reason !== undefined && reason !== null) {
    if (typeof reason !== 'string') {
      throw new Error('Kanban unblock reason must be text');
    }
    const cleanReason = reason.trim();
    if (cleanReason) {
      if (/[\r\n\0]/.test(cleanReason) || cleanReason.length > MAX_REASON_LEN) {
        throw new Error('Invalid Kanban unblock reason');
      }
      args.push(`--reason=${cleanReason}`);
    }
  }
  args.push('--', id);

  await runHermes(exec, hermesPath, argvForBoard(slug, args), { cwd, timeoutMs });
  return readbackAfterWrite({ space, board: slug, taskId: id, exec, hermesPath, cwd, timeoutMs });
}

export async function assignTask({ space, board, taskId: rawId, profile, exec, hermesPath, cwd, timeoutMs } = {}) {
  const slug = assertScope(space, board);
  const id = taskId(rawId);
  const cleanProfile = validateIdentifier(profile, 'assignee profile');

  await runHermes(exec, hermesPath, argvForBoard(slug, ['assign', id, cleanProfile]), { cwd, timeoutMs });
  return readbackAfterWrite({ space, board: slug, taskId: id, exec, hermesPath, cwd, timeoutMs });
}

export async function promoteTask({
  space,
  board,
  taskId: rawId,
  reason,
  dryRun = false,
  exec,
  hermesPath,
  cwd,
  timeoutMs,
} = {}) {
  const slug = assertScope(space, board);
  const id = taskId(rawId);

  const args = ['promote', id];
  if (dryRun) args.push('--dry-run');
  args.push('--json');
  if (reason !== undefined && reason !== null) {
    if (typeof reason !== 'string') {
      throw new Error('Kanban promote reason must be text');
    }
    const cleanReason = reason.trim();
    if (cleanReason) {
      if (/[\r\n\0]/.test(cleanReason) || cleanReason.length > MAX_REASON_LEN) {
        throw new Error('Invalid Kanban promote reason');
      }
      args.push('--', cleanReason);
    }
  }

  const stdout = await runHermes(exec, hermesPath, argvForBoard(slug, args), { cwd, timeoutMs });
  return parseJson(stdout, 'task promote');
}
