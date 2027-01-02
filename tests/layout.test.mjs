import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function loadPersonalLayout() {
  const url = new URL('../layouts/personal.json', import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8'));
}

function collectNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectNodes(child, out);
  }
  return out;
}

test('personal layout has unique DFS node IDs', () => {
  const root = loadPersonalLayout();
  const nodes = collectNodes(root);
  const ids = nodes.map((n) => n.id);
  assert.ok(ids.length > 0);
  assert.equal(new Set(ids).size, ids.length);
});

test('sidebar places quota block before sidebar-footer', () => {
  const root = loadPersonalLayout();
  const nodes = collectNodes(root);
  const sidebar = nodes.find((n) => n.id === 'sidebar');
  assert.ok(sidebar && Array.isArray(sidebar.children));

  const quotaIdx = sidebar.children.findIndex((c) => c.id === 'quota');
  const footerIdx = sidebar.children.findIndex((c) => c.id === 'sidebar-footer');

  assert.notEqual(quotaIdx, -1, 'expected quota node in sidebar.children');
  assert.notEqual(footerIdx, -1, 'expected sidebar-footer node in sidebar.children');
  assert.ok(quotaIdx < footerIdx, 'expected quota before sidebar-footer');

  const quota = sidebar.children[quotaIdx];
  assert.equal(quota.type, 'block');
  assert.equal(quota.content?.mod, 'router-quota');
});

test('panel-body includes workers alongside intact files and changes stacks', () => {
  const root = loadPersonalLayout();
  const nodes = collectNodes(root);
  const panelBody = nodes.find((n) => n.id === 'panel-body');
  assert.ok(panelBody && Array.isArray(panelBody.children));
  assert.equal(panelBody.type, 'stack');
  assert.equal(panelBody.active, 'files');

  const files = panelBody.children.find((c) => c.id === 'files');
  const changes = panelBody.children.find((c) => c.id === 'changes');
  const workers = panelBody.children.find((c) => c.id === 'workers');

  assert.equal(files?.content?.mod, 'files');
  assert.equal(changes?.content?.mod, 'changes');
  assert.ok(workers, 'expected workers node in panel-body');
  assert.equal(workers.type, 'block');
  assert.equal(workers.content?.mod, 'workers');
  assert.equal(workers.content?.props?.bare, true);
});

test('tabs uses personal-tabs mod and main terminal block stays intact', () => {
  const root = loadPersonalLayout();
  const nodes = collectNodes(root);

  const tabs = nodes.find((n) => n.id === 'tabs');
  assert.ok(tabs);
  assert.equal(tabs.type, 'block');
  assert.equal(tabs.content?.mod, 'personal-tabs');

  const main = nodes.find((n) => n.id === 'main');
  assert.ok(main);
  assert.equal(main.type, 'block');
  assert.equal(main.content?.tab, 'active');
  assert.equal(main.content?.pane?.header?.content?.mod, 'personal-pane');
});

test('left sidebar agents node uses personal-agents with min 36 while spaces, sidebar-top, and sidebar-footer keep sheet-side', () => {
  const root = loadPersonalLayout();
  const sidebar = root.children?.find((c) => c.id === 'sidebar');
  assert.ok(sidebar && Array.isArray(sidebar.children), 'expected sidebar node');

  const sidebarTop = sidebar.children.find((c) => c.id === 'sidebar-top');
  const sidebarLists = sidebar.children.find((c) => c.id === 'sidebar-lists');
  const sidebarFooter = sidebar.children.find((c) => c.id === 'sidebar-footer');

  assert.ok(sidebarLists && Array.isArray(sidebarLists.children), 'expected sidebar-lists node');

  const spaces = sidebarLists.children.find((c) => c.id === 'spaces');
  const agents = sidebarLists.children.find((c) => c.id === 'agents');

  assert.ok(agents, 'expected agents node at sidebar -> sidebar-lists -> agents');
  assert.equal(agents.content?.mod, 'personal-agents');
  assert.equal(agents.content?.props?.part, 'agents');
  assert.equal(agents.min, 36);
  assert.deepEqual(agents.size, { weight: 1 });

  assert.equal(spaces?.content?.mod, 'sheet-side');
  assert.equal(spaces?.content?.props?.part, 'spaces');
  assert.equal(sidebarTop?.content?.mod, 'sheet-side');
  assert.equal(sidebarTop?.content?.props?.part, 'top');
  assert.equal(sidebarFooter?.content?.mod, 'sheet-side');
  assert.equal(sidebarFooter?.content?.props?.part, 'foot');
});
