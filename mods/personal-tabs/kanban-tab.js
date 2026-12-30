export function resolveKanbanTab(space, panes = []) {
  if (
    !space
    || typeof space !== 'object'
    || typeof space.id !== 'string'
    || space.id.length === 0
    || space.id.includes('/')
    || space.machine
    || !Array.isArray(space.tabs)
  ) {
    return null;
  }

  const tabIds = new Set(space.tabs.map((t) => t?.id).filter(Boolean));
  const existing = (panes ?? []).find(
    (p) => p && p.mod === 'kanban' && typeof p.tab === 'string' && tabIds.has(p.tab),
  );
  if (existing) {
    return {
      action: 'select',
      command: 'tab.select',
      args: { id: existing.tab },
    };
  }

  return {
    action: 'create',
    command: 'tab.new',
    args: {
      name: 'Kanban',
      space: space.id,
      mod: 'kanban',
      props: { spaceId: space.id },
    },
  };
}
