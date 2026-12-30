export const COLLAPSED_HEIGHT = 36;

export function agentsMode(node) {
  if (!node || node.hidden) return 'hidden';
  return node.size?.px === COLLAPSED_HEIGHT ? 'collapsed' : 'expanded';
}

export const AGENTS_ACTIONS = Object.freeze({
  collapse: [['layout.resize', { id: 'agents', px: COLLAPSED_HEIGHT }]],
  expand: [['layout.show', { id: 'agents' }], ['layout.resize', { id: 'agents', weight: 1 }]],
  hide: [['layout.hide', { id: 'agents' }]],
});
