const STATUS_WORDS = new Set(['working', 'blocked', 'done', 'idle']);
const WORKER_NAME_LABEL = 'personal.worker-name';
export const PARKED_WORKERS_KEY = 'personal.workers.parked.v1';
const BACKGROUND_TAB = 'background';
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;

function explicitWorkerName(terminal) {
  const raw = terminal?.labels?.[WORKER_NAME_LABEL];
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32) return null;
  return trimmed;
}

function normalizeStatus(status) {
  if (STATUS_WORDS.has(status)) return status;
  if (status === 'error') return 'blocked';
  return 'unknown';
}

export function workersInSpace(space, agents = [], panes = [], terminals = [], parked = null) {
  if (!space || !Array.isArray(space.tabs)) return [];

  const live = new Map(
    (terminals ?? [])
      .filter((t) => t && t.state === 'live' && typeof t.address === 'string')
      .map((t) => [t.address, t]),
  );
  const tabs = new Set(space.tabs.map((t) => t.id));
  const allAgents = new Map(
    (agents ?? [])
      .filter((a) => a && typeof a.address === 'string')
      .map((a) => [a.address, a]),
  );
  const allPanes = new Map(
    (panes ?? [])
      .filter((p) => p && typeof p.terminal === 'string' && p.terminal.length > 0)
      .map((p) => [p.terminal, p]),
  );

  const belong = new Map();
  const directSeeds = new Set();

  for (const a of agents ?? []) {
    if (a && a.space === space.id && tabs.has(a.tab) && live.has(a.address)) {
      belong.set(a.address, a.tab);
      directSeeds.add(a.address);
    }
  }
  for (const p of panes ?? []) {
    if (p && p.terminal && tabs.has(p.tab) && p.program?.agent && live.has(p.terminal)) {
      if (!belong.has(p.terminal)) belong.set(p.terminal, p.tab);
      directSeeds.add(p.terminal);
    }
  }

  const background = new Map();
  for (const [address, t] of live) {
    const record = parked?.[address];
    if (!allPanes.has(address) && Number.isFinite(t.created_ms) && record?.created === t.created_ms) {
      background.set(address, record);
      if (record.space === space.id) {
        belong.set(address, BACKGROUND_TAB);
        directSeeds.add(address);
      }
    }
  }

  // Explicit membership in another space/tab wins over parent chains.
  const isExternal = (address) =>
    (allAgents.has(address) && allAgents.get(address).space !== space.id)
    || (allPanes.has(address) && !tabs.has(allPanes.get(address).tab))
    || (background.has(address) && background.get(address).space !== space.id);

  let changed = true;
  while (changed) {
    changed = false;
    for (const [address, t] of live) {
      if (!belong.has(address) && !isExternal(address) && t.parent && belong.has(t.parent)) {
        belong.set(address, belong.get(t.parent));
        changed = true;
      }
    }
  }

  const out = [];
  for (const [address, tab] of belong) {
    const t = live.get(address);
    const a = allAgents.get(address);
    const p = allPanes.get(address);
    const record = background.get(address);

    const rawParent = t?.parent;
    const hasRealParent =
      typeof rawParent === 'string'
      && rawParent.length > 0
      && rawParent !== address
      && (!directSeeds.has(address) || !belong.has(rawParent) || directSeeds.has(rawParent));

    const parent = hasRealParent && belong.get(rawParent) === tab ? rawParent : null;
    const kind = hasRealParent ? 'delegated' : 'direct';
    const rawStatus = a?.status ?? p?.status ?? t?.status;
    const fallbackName = p?.name || a?.pane_name || record?.name || t?.name || a?.program?.name || p?.program?.name || t?.program?.name || address;
    const delegatedName = kind === 'delegated' ? explicitWorkerName(t) : null;

    out.push({
      address,
      tab,
      pane: p?.pane ?? null,
      parked: Boolean(record),
      created: t.created_ms,
      parent,
      kind,
      status: normalizeStatus(rawStatus),
      since: a?.since ?? null,
      name: delegatedName ?? fallbackName,
      title: a?.title || p?.title || t?.title || '',
      app: a?.app ?? record?.app ?? null,
      program: a?.program ?? p?.program ?? t?.program ?? record?.program ?? null,
      cwd: p?.cwd ?? t?.foreground?.cwd ?? null,
    });
  }

  return out;
}

export function workerRows(space, workers = [], filter = 'all') {
  const counts = {
    total: workers.length,
    working: 0,
    blocked: 0,
    done: 0,
    idle: 0,
    unknown: 0,
    attention: 0,
  };
  for (const w of workers) {
    if (w.status in counts) counts[w.status] += 1;
    else counts.unknown += 1;
  }
  counts.attention = counts.blocked + counts.done;

  const visible = workers.filter((w) => {
    if (filter === 'working') return w.status === 'working';
    if (filter === 'attention') return w.status === 'blocked' || w.status === 'done';
    return true;
  });

  const tabMeta = new Map((space?.tabs ?? []).map((t, i) => [t.id, { tab: t, order: i }]));
  const byTab = new Map();
  for (const w of visible) {
    if (!byTab.has(w.tab)) byTab.set(w.tab, []);
    byTab.get(w.tab).push(w);
  }

  const orderedTabs = [...byTab.keys()].sort((a, b) => {
    const oa = tabMeta.get(a)?.order ?? Number.MAX_SAFE_INTEGER;
    const ob = tabMeta.get(b)?.order ?? Number.MAX_SAFE_INTEGER;
    return oa - ob || a.localeCompare(b);
  });

  const groups = [];
  for (const tabId of orderedTabs) {
    const items = byTab.get(tabId).slice().sort((a, b) => a.address.localeCompare(b.address));
    const visibleSet = new Set(items.map((w) => w.address));
    const children = new Map();
    const roots = [];

    for (const w of items) {
      if (w.parent && visibleSet.has(w.parent) && w.parent !== w.address) {
        if (!children.has(w.parent)) children.set(w.parent, []);
        children.get(w.parent).push(w);
      } else {
        roots.push(w);
      }
    }

    const rows = [];
    const visited = new Set();
    const visit = (worker, depth) => {
      if (visited.has(worker.address)) return;
      visited.add(worker.address);
      const kids = children.get(worker.address) ?? [];
      rows.push({ worker, depth, hasChildren: kids.length > 0 });
      for (const kid of kids) visit(kid, depth + 1);
    };

    for (const root of roots) visit(root, 0);
    // Any remaining workers were part of a visible cycle; emit flat without false edges.
    for (const w of items) {
      if (!visited.has(w.address)) visit(w, 0);
    }

    const tab = tabId === BACKGROUND_TAB
      ? { id: tabId, name: 'Background', named: true }
      : tabMeta.get(tabId)?.tab ?? { id: tabId, name: tabId, named: false };
    groups.push({ tab, rows });
  }

  return { counts, groups };
}

export function activeTabIdOf(space) {
  return space?.tabs?.find((t) => t?.active)?.id ?? null;
}

function isCanonicalHermes(worker) {
  if (!worker || typeof worker !== 'object') return false;
  const programKey = typeof worker.program?.key === 'string'
    ? worker.program.key.trim().toLowerCase()
    : '';
  const oscApp = typeof worker.app === 'string'
    ? worker.app.trim().toLowerCase()
    : '';
  return programKey === 'hermes' || oscApp === 'hermes';
}

export function resolveWorkerAction(action, selectedAddress, selectionSpaceId, activeSpace, agents = [], panes = [], terminals = [], parked = null) {
  if (!activeSpace || !selectedAddress || activeSpace.id !== selectionSpaceId) {
    return { ok: false, reason: 'stale' };
  }
  const current = workersInSpace(activeSpace, agents, panes, terminals, parked);
  const target = current.find((w) => w.address === selectedAddress);
  if (!target) {
    return { ok: false, reason: 'missing' };
  }
  if (workerActions(target, activeTabIdOf(activeSpace)).length === 0) {
    return { ok: false, reason: 'already-open' };
  }
  if (action === 'open') {
    return {
      ok: true,
      command: target.pane ? 'pane.focus' : target.parked ? 'terminal.keep' : 'terminal.peek',
      args: { terminal: target.address },
      target,
    };
  }
  if (action === 'peek') {
    return {
      ok: true,
      command: 'terminal.peek',
      args: { terminal: target.address },
      target,
    };
  }
  if (action === 'close' && target.parked) {
    return { ok: true, command: 'terminal.kill', args: { terminal: target.address }, target };
  }
  return { ok: false, reason: 'unsupported' };
}

export function workerActions(worker, activeTabId = null) {
  if (!worker || typeof worker !== 'object') return [];
  if (worker.parked) {
    return [
      { id: 'open', label: 'Open terminal' },
      { id: 'peek', label: 'Peek' },
      { id: 'close', label: 'Close agent' },
    ];
  }
  if (
    worker.kind === 'direct'
    && Boolean(worker.pane)
    && typeof activeTabId === 'string'
    && activeTabId.length > 0
    && worker.tab === activeTabId
    && isCanonicalHermes(worker)
  ) {
    return [];
  }
  if (worker.pane) {
    return [
      { id: 'open', label: 'Open terminal' },
      { id: 'peek', label: 'Peek' },
    ];
  }
  return [{ id: 'peek', label: 'Peek' }];
}
