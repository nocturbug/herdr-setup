import test from 'node:test';
import assert from 'node:assert/strict';

async function loadPresentation() {
  try {
    return await import('../mods/personal-agents/presentation.js');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') {
      return null;
    }
    throw err;
  }
}

test('expanded for weight', async () => {
  const mod = await loadPresentation();
  assert.ok(mod, 'expected mods/personal-agents/presentation.js to exist');
  assert.equal(mod.COLLAPSED_HEIGHT, 36);
  assert.equal(mod.agentsMode({ id: 'agents', size: { weight: 1 } }), 'expanded');
  assert.equal(mod.agentsMode({ id: 'agents', size: { weight: 2 }, hidden: false }), 'expanded');
  assert.equal(mod.agentsMode({ id: 'agents', size: { px: 120 } }), 'expanded');
});

test('collapsed at minimum', async () => {
  const mod = await loadPresentation();
  assert.ok(mod, 'expected mods/personal-agents/presentation.js to exist');
  assert.equal(mod.agentsMode({ id: 'agents', size: { px: 36 } }), 'collapsed');
  assert.equal(mod.agentsMode({ id: 'agents', size: { px: mod.COLLAPSED_HEIGHT }, hidden: false }), 'collapsed');
});

test('hidden takes precedence', async () => {
  const mod = await loadPresentation();
  assert.ok(mod, 'expected mods/personal-agents/presentation.js to exist');
  assert.equal(mod.agentsMode({ id: 'agents', hidden: true, size: { px: 36 } }), 'hidden');
  assert.equal(mod.agentsMode({ id: 'agents', hidden: true, size: { weight: 1 } }), 'hidden');
  assert.equal(mod.agentsMode(null), 'hidden');
  assert.equal(mod.agentsMode(undefined), 'hidden');
});

test('commands only target agents', async () => {
  const mod = await loadPresentation();
  assert.ok(mod, 'expected mods/personal-agents/presentation.js to exist');
  assert.deepEqual(mod.AGENTS_ACTIONS, {
    collapse: [['layout.resize', { id: 'agents', px: 36 }]],
    expand: [
      ['layout.show', { id: 'agents' }],
      ['layout.resize', { id: 'agents', weight: 1 }],
    ],
    hide: [['layout.hide', { id: 'agents' }]],
  });

  const allowedCommands = new Set(['layout.show', 'layout.hide', 'layout.resize']);
  for (const commands of Object.values(mod.AGENTS_ACTIONS)) {
    for (const [cmd, args] of commands) {
      assert.ok(allowedCommands.has(cmd), `unexpected layout command: ${cmd}`);
      assert.equal(args?.id, 'agents');
    }
  }
});
