export const LANES = Object.freeze({
  backlog: ['triage', 'todo'],
  ready: ['ready'],
  running: ['running'],
  attention: ['blocked', 'scheduled', 'review'],
  done: ['done'],
});

export const BOARD_MAP_SHARED_KEY = 'personal.kanban.boards.v1';

const BOARD_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function boardSlug(slug) {
  if (typeof slug !== 'string' || !BOARD_SLUG_RE.test(slug)) {
    throw new Error('Choose a valid Kanban board');
  }
  return slug;
}

export function taskId(id) {
  if (typeof id !== 'string' || !TASK_ID_RE.test(id)) {
    throw new Error('Choose a valid Kanban task ID');
  }
  return id;
}

// Manual team handoffs keep the native Kanban status unchanged to avoid gateway dispatch.
export function teamHandoff(detail) {
  let phase = null;
  let id = null;
  let worker = null;
  for (const c of detail?.comments ?? []) {
    if (c?.author !== 'herdr-team' || typeof c.body !== 'string') continue;
    const resolution = /^\[herdr-team:no-input\] id=([0-9a-f]{8,})[ \t]+\S/.exec(c.body);
    if (resolution?.[1] === id && phase === 'uncertain' && !worker) {
      id = null;
      phase = null;
      continue;
    }
    const match = /^\[herdr-team:(reserved|delivered|uncertain|refused)\] id=([0-9a-f]{8,})\b/.exec(c.body);
    if (match?.[1] === 'reserved' && !id) {
      id = match[2];
      phase = 'reserved';
    } else if (match && id === match[2] && phase === 'reserved') {
      if (match[1] === 'delivered' || match[1] === 'uncertain') phase = match[1];
      if (match[1] === 'refused' && !worker) {
        phase = 'refused';
        id = null;
      }
    }
    const routed = /^\[herdr-team:worker\] (?:id=([0-9a-f]{8,}) )?role=(Athena|Hephaestus|Themis|Argus|Atlas) address=(t[a-z0-9]+)\b/.exec(c.body);
    if (routed && id && (!routed[1] || routed[1] === id)) worker ??= `${routed[2]} · ${routed[3]}`;
  }
  return { locked: ['reserved', 'delivered', 'uncertain'].includes(phase), phase, worker };
}

/** @param {string} status @returns {keyof typeof LANES | null} */
export function laneFor(status) {
  if (typeof status !== 'string') return null;
  return /** @type {(keyof typeof LANES)[]} */ (Object.keys(LANES)).find((lane) => LANES[lane].includes(status)) ?? null;
}

/** @typedef {{state: string, reason?: string | null, worker?: string | null}} ManualCardState */
/** @type {Record<string, keyof typeof LANES>} */
const MANUAL_LANES = Object.freeze({
  backlog: 'backlog', ready: 'ready', reserved: 'ready', delivered: 'ready',
  accepted: 'running', working: 'running', review: 'running', attention: 'attention', uncertain: 'attention',
});

/** @param {{id: string, status: string}[]} tasks @param {Record<string, ManualCardState>} flow */
export function groupTasksByLane(tasks = [], flow = {}) {
  const lanes = {
    backlog: [],
    ready: [],
    running: [],
    attention: [],
    done: [],
  };
  const unknown = [];

  for (const task of tasks ?? []) {
    if (!task || typeof task !== 'object') continue;
    if (task.status === 'archived') continue;
    const lane = (task.status === 'blocked' && MANUAL_LANES[flow[task.id]?.state ?? '']) || laneFor(task.status);
    if (lane) {
      lanes[lane].push(task);
    } else {
      unknown.push(task);
    }
  }

  return { lanes, unknown };
}

export function argvForBoard(slug, args = []) {
  return ['kanban', '--board', boardSlug(slug), ...(Array.isArray(args) ? args : [])];
}

export function isLocalScope(space) {
  return Boolean(
    space
    && typeof space === 'object'
    && typeof space.id === 'string'
    && space.id.length > 0
    && !space.id.includes('/')
    && !space.machine,
  );
}

export function canAccessBoard(space, slug) {
  if (!isLocalScope(space)) return false;
  try {
    boardSlug(slug);
    return true;
  } catch {
    return false;
  }
}

export function isCurrentRequest(active, captured) {
  return Boolean(
    active
    && captured
    && active.spaceId === captured.spaceId
    && active.board === captured.board
    && active.generation === captured.generation,
  );
}

export function readBoardMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [spaceId, slug] of Object.entries(raw)) {
    if (typeof spaceId !== 'string' || !spaceId || spaceId.includes('/')) continue;
    try {
      out[spaceId] = boardSlug(slug);
    } catch {}
  }
  return out;
}

export function spaceBoardSlug(rawMap, space) {
  if (!isLocalScope(space)) return null;
  const map = readBoardMap(rawMap);
  return map[space.id] ?? null;
}

export function canBindBoardToSpace(rawMap, spaceId, slug) {
  if (typeof spaceId !== 'string' || !spaceId || spaceId.includes('/')) return false;
  let valid;
  try {
    valid = boardSlug(slug);
  } catch {
    return false;
  }
  const map = readBoardMap(rawMap);
  for (const [otherSpaceId, boundSlug] of Object.entries(map)) {
    if (boundSlug === valid && otherSpaceId !== spaceId) {
      return false;
    }
  }
  return true;
}

export function isAbsoluteWorkspacePath(p) {
  if (typeof p !== 'string') return false;
  const s = p.trim();
  if (!s || /[\r\n\0]/.test(s)) return false;
  return /^[A-Za-z]:[\\/]/.test(s) || /^\\\\[^\\]+\\[^\\]+/.test(s) || s.startsWith('/');
}

export function normalizeFsPath(p) {
  if (!isAbsoluteWorkspacePath(p)) return '';
  let s = p.trim().replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(s)) {
    s = s.replace(/\/+$/, '');
    if (/^[A-Za-z]:$/.test(s)) s += '/';
    return s.toLowerCase();
  }
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s;
}

export function boardWorkspace(boardMeta) {
  if (!boardMeta || typeof boardMeta !== 'object') return null;
  const dir = boardMeta.default_workdir;
  return isAbsoluteWorkspacePath(dir) ? dir.trim() : null;
}

export function workspaceMatchesSpace(task, boardOrWorkdir) {
  if (!task || typeof task !== 'object') return false;
  if (task.workspace_kind !== 'dir') return false;
  const expected = typeof boardOrWorkdir === 'string'
    ? (isAbsoluteWorkspacePath(boardOrWorkdir) ? boardOrWorkdir.trim() : null)
    : boardWorkspace(boardOrWorkdir);
  if (!expected) return false;
  const taskDir = normalizeFsPath(task.workspace_path);
  const boardDir = normalizeFsPath(expected);
  return Boolean(taskDir && boardDir && taskDir === boardDir);
}
