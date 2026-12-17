import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { React, mount, click, button, html } from './dom.mjs';
import { wireState } from '../src/snapshot.mjs';
import { createScopedTermsRepository } from '../src/repository.mjs';
import { createTermsStore } from '../src/client/state.mjs';
import { createUiPrimitives } from '../src/client/common.mjs';
import { createTermEditor } from '../src/client/editor.mjs';
import { createManager } from '../src/client/manager.mjs';
import { createDock } from '../src/client/dock.mjs';
import { createSidebar } from '../src/client/sidebar.mjs';
import { createApprovalCards } from '../src/client/approval.mjs';
import { collectSelection } from '../src/client/interactions.mjs';
import zh from '../locale/zh.json' with { type: 'json' };

function fakeTable() {
  const records = new Map();
  return {
    get: (key) => records.get(key),
    async put(key, value) {
      records.set(key, structuredClone(value));
    },
    async delete(key) {
      return records.delete(key);
    },
    keys: () => records.keys(),
  };
}

function makeTranslator() {
  return (key) => {
    assert.equal(typeof key, 'string', `Expected translation key string, got ${key}`);
    return zh.ui[key] ?? (key.startsWith('errors.') ? zh.errors[key.slice(7)] : key);
  };
}

function setupHarness(initialProjectId = 'ws-1') {
  const t = makeTranslator();
  const tables = {
    sessions: fakeTable(),
    projects: fakeTable(),
    globals: fakeTable(),
    settings: fakeTable(),
    moves: fakeTable(),
  };
  const repository = createScopedTermsRepository(tables);
  const context = { sessionKey: 'lineage:ui', projectId: initialProjectId };
  const workspaces = [
    { projectId: 'ws-1', title: 'Workspace 1', directory: '/w1' },
    { projectId: 'ws-2', title: 'Workspace 2', directory: '/w2' },
  ];
  const calls = [];
  const request = async (_sessionId, action, payload = {}) => {
    calls.push({ action, payload });
    if (action === 'probe')
      return {
        ok: true,
        revision: repository.revision(context),
        projectId: context.projectId,
        approvalIds: [],
      };
    if (action === 'listWorkspaces') {
      return {
        ok: true,
        workspaces: workspaces.map((workspace) => {
          const snap = repository.workspaceSnapshot(workspace.projectId);
          return {
            ...workspace,
            termCount: snap.project.terms.length,
            permission: snap.permission,
          };
        }),
      };
    }
    try {
      const result = await repository.call(context, action, payload);
      if (action !== 'getWorkspace')
        result.state = { ...wireState(result.state), pendingApprovals: [] };
      return result;
    } catch (error) {
      return { ok: false, code: error.code ?? 'failed' };
    }
  };
  const store = createTermsStore('s1', request);
  const useTerms = () => [
    React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot),
    store,
  ];
  const ui = createUiPrimitives(React, Object.keys(zh.errors));
  const TermEditor = createTermEditor({ React, useTerms, ui });
  const Manager = createManager({ React, useTerms, ui, TermEditor });
  const { TermsDock } = createDock({
    React,
    useTerms,
    ui,
    TermEditor,
    Manager,
    focusInput() {},
  });
  const Sidebar = createSidebar({ React, ui });
  const ApprovalList = createApprovalCards({ React, ui });
  return {
    t,
    repository,
    context,
    calls,
    request,
    store,
    TermEditor,
    Manager,
    TermsDock,
    Sidebar,
    ApprovalList,
  };
}

const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 15)));

test('Dock 展开搜索有匹配时不显示无结果提示，无匹配时显示', async () => {
  const { t, repository, context, store, TermsDock } = setupHarness();
  await repository.call(context, 'create', { scope: 'session', name: 'Alpha', note: 's' });
  await repository.call(context, 'create', { scope: 'global', name: 'OnlyGlobal', note: 'g' });
  await repository.call(context, 'setExpanded', { expanded: true });

  const mounted = await mount(
    React.createElement(TermsDock, { sessionId: 's1', inputActions: {}, t }),
  );
  await flush();

  assert.ok(mounted.container.querySelector('.st-groups'));
  const css = readFileSync(new URL('../src/client/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.st-root\s*\{[^}]*flex:\s*none;/s);
  assert.match(css, /\.st-root\s*\{[^}]*overflow:\s*visible;/s);
  assert.match(css, /:focus\s*\{\s*outline:\s*none;/s);
  assert.doesNotMatch(
    css,
    /(?:outline|border(?:-color)?)\s*:[^;]*(?:label-primary|#000\b|#111\b|#222\b|#333\b|\bblack\b)/i,
  );
  assert.doesNotMatch(css, /\.st-perm-dot\b/);
  assert.equal(zh.ui.permissionDeny, '仅可查看');
  assert.ok(mounted.container.querySelector('.st-perm-btn svg.st-perm-icon'));

  const search = mounted.container.querySelector('input[type="search"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(
      search,
      'OnlyGlobal',
    );
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.deepEqual(
    [...mounted.container.querySelectorAll('.st-chip')].map((chip) => chip.textContent),
    ['OnlyGlobal'],
  );
  assert.equal(mounted.container.querySelector('.st-muted'), null);

  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(
      search,
      'MissingTerm',
    );
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.equal(mounted.container.querySelector('.st-muted')?.textContent, zh.ui.noResults);

  await mounted.unmount();
  store.dispose();
});

test('Manager 单层标签页正确显示来源、覆盖标记、支持编辑删除与清空影响提示', async () => {
  const { t, repository, context, store, Manager } = setupHarness();
  await repository.call(context, 'create', { scope: 'session', name: 'Overlap', note: 's-note' });
  await repository.call(context, 'create', { scope: 'global', name: 'Overlap', note: 'g-note' });
  await repository.call(context, 'create', { scope: 'global', name: 'OnlyGlobal', note: 'g2' });

  const mounted = await mount(React.createElement(Manager, { sessionId: 's1', onClose() {}, t }));
  await flush();

  const tabs = [...mounted.container.querySelectorAll('[role="tab"]')];
  const globalTab = tabs.find((tab) => tab.textContent === zh.ui.tabGlobal);
  await click(globalTab);
  let rows = [...mounted.container.querySelectorAll('.st-row')];
  assert.equal(rows.length, 2);
  // A single-layer tab already names the layer, so rows do not repeat it.
  assert.deepEqual(
    rows.map((row) => row.querySelector('.st-row-scope')?.textContent ?? null),
    [null, null],
  );
  assert.deepEqual(
    rows.map((row) => row.querySelector('.st-shadowed')?.textContent ?? null),
    [zh.ui.shadowed, null],
  );

  // The mixed 全部 view labels each row's source layer.
  const allTab = tabs.find((tab) => tab.textContent === zh.ui.tabAll);
  await click(allTab);
  rows = [...mounted.container.querySelectorAll('.st-row')];
  assert.equal(rows.length, 3);
  assert.deepEqual(
    [...mounted.container.querySelectorAll('.st-group-heading .st-group-label')].map(
      (label) => label.textContent,
    ),
    [zh.ui.scopeSession, zh.ui.scopeGlobal],
  );
  assert.deepEqual(
    rows.map((row) => row.querySelector('.st-row-scope')?.textContent ?? null),
    [null, null, null],
  );
  await click(globalTab);
  rows = [...mounted.container.querySelectorAll('.st-row')];

  // Edit button opens editor with global term.
  await click(rows[1].querySelector('button[aria-label*="编辑"]'));
  assert.equal(mounted.container.querySelectorAll('dialog').length, 2);
  await click(mounted.container.querySelectorAll('dialog')[1].querySelector('button'));

  // Delete button removes global term.
  await click(rows[1].querySelector('button[aria-label*="删除"]'));
  await flush();
  assert.equal(repository.snapshot(context).global.terms.length, 1);

  // Clear shows localized global impact warning.
  const clearBtn = [...mounted.container.querySelectorAll('button')].find(
    (btn) => btn.textContent === zh.ui.clear,
  );
  await click(clearBtn);
  assert.equal(
    mounted.container.querySelector('.st-approval-impact')?.textContent,
    zh.ui.impactGlobal,
  );

  await mounted.unmount();
  store.dispose();
});

test('Editor 跨层迁移同名冲突保留草稿并提示错误；收录底层词条跳转编辑原词条', async () => {
  const { t, repository, context, store, TermsDock } = setupHarness();
  await repository.call(context, 'create', { scope: 'session', name: 'Overlap', note: 's-note' });
  await repository.call(context, 'create', { scope: 'global', name: 'Overlap', note: 'g-note' });
  await repository.call(context, 'create', { scope: 'global', name: 'OnlyGlobal', note: 'g2' });

  const mounted = await mount(
    React.createElement(TermsDock, { sessionId: 's1', inputActions: {}, t }),
  );
  await flush();

  // Attempt moving session 'Overlap' to global where 'Overlap' already exists.
  const sessionOverlap = store.getSnapshot().data.session.terms[0];
  await act(async () => {
    store.openEditor({ term: { ...sessionOverlap, scope: 'session' } });
  });
  const select = mounted.container.querySelector('select.st-select');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(
      select,
      'global',
    );
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => {
    mounted.container
      .querySelector('dialog form')
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  assert.equal(
    mounted.container.querySelector('dialog')?.querySelector('textarea')?.value,
    's-note',
  );
  assert.equal(store.getSnapshot().error?.code, 'duplicate-name');

  // Collect lower term -> Edit original opens the flat global term intact.
  await act(async () => {
    collectSelection({ readText: () => 'OnlyGlobal', clearSelection() {}, dismiss() {} }, store);
  });
  const editOriginalBtn = [...mounted.container.querySelectorAll('button')].find(
    (btn) => btn.textContent === zh.ui.editOriginal,
  );
  await click(editOriginalBtn);
  assert.equal(store.getSnapshot().editorRequest?.term?.name, 'OnlyGlobal');
  assert.equal(store.getSnapshot().editorRequest?.term?.note, 'g2');
  assert.equal(store.getSnapshot().editorRequest?.term?.scope, 'global');

  await mounted.unmount();
  store.dispose();
});

test('sidebar lists fill remaining height and leave empty states centered', async (testContext) => {
  const { t, repository, context, request, store, Sidebar } = setupHarness();
  const style = document.createElement('style');
  style.textContent = readFileSync(new URL('../src/client/styles.css', import.meta.url), 'utf8');
  document.head.append(style);
  testContext.after(() => style.remove());
  testContext.after(() => store.dispose());
  await repository.call(context, 'create', { scope: 'global', name: 'rcd' });
  const mounted = await mount(React.createElement(Sidebar, { sessionId: 's1', request, t }));
  testContext.after(() => mounted.unmount());
  await flush();
  const list = mounted.container.querySelector('.st-sidebar-main .st-list');
  assert.match(list.textContent, /rcd/);
  const layout = window.getComputedStyle(list);
  assert.equal(layout.flexGrow, '1');
  assert.ok(!layout.maxHeight || layout.maxHeight === 'none');
  assert.equal(layout.overflow, 'auto');
  await click(mounted.container.querySelectorAll('.st-sidebar-item')[1]);
  await flush();
  assert.equal(window.getComputedStyle(list).display, 'none');
});

test('Sidebar 删除、全局排序、保存后刷新、跨工作区迁移与影响提示', async () => {
  const { t, repository, context, request, store, Sidebar } = setupHarness();
  await repository.call(context, 'create', { scope: 'global', name: 'G1', note: 'n1' });
  await repository.call(context, 'create', { scope: 'global', name: 'G2', note: 'n2' });
  let changed = 0;

  const mounted = await mount(
    React.createElement(Sidebar, {
      sessionId: 's1',
      request,
      onChanged: () => {
        changed += 1;
      },
      t,
    }),
  );
  await flush();

  assert.equal(mounted.container.querySelectorAll('.st-row').length, 2);
  // Reorder global terms.
  const upBtn = mounted.container.querySelectorAll('.st-row button[aria-label*="↓"]')[0];
  await click(upBtn);
  await flush();
  assert.deepEqual(
    repository.snapshot(context).global.terms.map((term) => term.name),
    ['G2', 'G1'],
  );

  // Move G1 from global to ws-2 via Sidebar Editor.
  const editBtns = mounted.container.querySelectorAll(`.st-row button[title="${zh.ui.edit}"]`);
  await click(editBtns[1]);
  const select = mounted.container.querySelector('dialog select.st-select');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(
      select,
      'ws-2',
    );
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => {
    mounted.container
      .querySelector('dialog form')
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await flush();
  assert.deepEqual(
    repository.snapshot(context).global.terms.map((term) => term.name),
    ['G2'],
  );
  assert.deepEqual(
    repository.workspaceSnapshot('ws-2').project.terms.map((term) => term.name),
    ['G1'],
  );
  assert.ok(changed >= 2);

  // Single-term delete on Global shows global impact warning and deletes G2.
  const delBtn = mounted.container.querySelector(`.st-row button[title="${zh.ui.remove}"]`);
  await click(delBtn);
  assert.equal(
    mounted.container.querySelector('.st-approval-impact')?.textContent,
    zh.ui.impactGlobal,
  );
  const confirmBtn = [...mounted.container.querySelectorAll('button')].find(
    (btn) => btn.textContent === zh.ui.confirmDelete,
  );
  await click(confirmBtn);
  await flush();
  assert.equal(repository.snapshot(context).global.terms.length, 0);

  await mounted.unmount();
  store.dispose();
});

test('Store poll 静默刷新不闪烁 loading、不清空错误，且切换工作区允许更小修订号', async () => {
  const { repository, context, store, calls } = setupHarness();
  await repository.call(context, 'create', { scope: 'project', name: 'P1' });
  await repository.call(context, 'create', { scope: 'project', name: 'P2' });
  const states = [];
  const off = store.subscribe(() => states.push(store.getSnapshot()));
  await store.load();
  states.length = 0;
  store.setError({ code: 'conflict' });

  // An unchanged revision answers from the probe alone and publishes nothing.
  states.length = 0;
  calls.length = 0;
  assert.equal(await store.poll(), true);
  assert.deepEqual(
    calls.map((item) => item.action),
    ['probe'],
  );
  assert.equal(states.length, 0);

  await repository.call(context, 'create', { scope: 'global', name: 'G1' });
  states.length = 0;
  calls.length = 0;
  await store.poll(true);
  assert.deepEqual(
    calls.map((item) => item.action),
    ['probe', 'get'],
  );
  assert.equal(
    states.some((item) => item.loading),
    false,
  );
  assert.equal(store.getSnapshot().error?.code, 'conflict');
  assert.equal(store.getSnapshot().data.global.terms.length, 1);

  // Switch session off its workspace so aggregate revision decreases.
  context.projectId = null;
  assert.equal(await store.poll(), true);
  assert.equal(store.getSnapshot().data.project, null);

  off();
  store.dispose();
});

test('ApprovalList 渲染颜色、支持全选切换且提交期间禁用按钮', async () => {
  const { t, ApprovalList } = setupHarness();
  let resolveCall;
  const store = {
    async resolveApproval(payload) {
      return new Promise((resolve) => {
        resolveCall = () => resolve(true);
      });
    },
  };
  const approvals = [
    {
      approvalId: 'a1',
      action: 'create',
      scope: 'global',
      scopeLabel: '全局',
      impact: zh.ui.impactGlobal,
      items: [
        { name: 'One', note: 'n1', color: '#112233' },
        { name: 'Two', note: 'n2', color: '#445566' },
      ],
    },
  ];
  const mounted = await mount(React.createElement(ApprovalList, { approvals, store, t }));
  const firstName = html(mounted.container, '.st-approval-name');
  assert.equal(firstName.style.color, 'rgb(17, 34, 51)');

  const toggleAll = [...mounted.container.querySelectorAll('button')].find(
    (btn) => btn.textContent === zh.ui.deselectAll,
  );
  assert.ok(toggleAll);
  await click(toggleAll);
  const approveBtn = [...mounted.container.querySelectorAll('button')].find(
    (btn) => btn.textContent === zh.ui.approvalApprove,
  );
  assert.equal(approveBtn.disabled, true);

  await act(async () => {
    [...mounted.container.querySelectorAll('button')]
      .find((btn) => btn.textContent === zh.ui.approvalSelectAll)
      .click();
  });
  await click(approveBtn);
  assert.equal(approveBtn.disabled, true);
  await act(async () => {
    resolveCall();
  });

  await mounted.unmount();
});

test('project change at equal revision refreshes the terms and invalidates project undo', async () => {
  const { repository, context, store } = setupHarness();
  const { state } = await repository.call(context, 'create', { scope: 'project', name: 'A' });
  await store.load();
  await store.mutate('delete', { scope: 'project', id: state.project.terms[0].id });
  const undo = store.getSnapshot().undo;
  assert.equal(undo.projectId, 'ws-1');
  context.projectId = 'ws-2';
  await repository.call(context, 'createMany', {
    scope: 'project',
    items: [{ name: 'B' }, { name: 'C' }],
  });
  assert.equal(repository.revision(context), store.getSnapshot().data.revision);
  await store.poll(true);
  assert.equal(store.getSnapshot().undo, null);
  assert.equal(await store.mutate('restore', undo), false);
  assert.deepEqual(
    store.getSnapshot().data.project.terms.map((t) => t.name),
    ['B', 'C'],
  );
  store.dispose();
});

test('sidebar discards a late response after switching projects', async () => {
  const { t, repository, context, request, store, Sidebar } = setupHarness();
  await repository.call(context, 'create', {
    scope: 'project',
    projectId: 'ws-1',
    name: 'FirstOnly',
  });
  await repository.call(context, 'create', {
    scope: 'project',
    projectId: 'ws-2',
    name: 'SecondOnly',
  });
  const slow = Promise.withResolvers();
  const mounted = await mount(
    React.createElement(Sidebar, {
      sessionId: 's1',
      t,
      request: (id, action, payload) =>
        action === 'getWorkspace' && payload.projectId === 'ws-1'
          ? slow.promise
          : request(id, action, payload),
    }),
  );
  try {
    await flush();
    const [, first, second] = mounted.container.querySelectorAll('.st-sidebar-item');
    await click(first);
    await click(second);
    await act(async () => slow.resolve(await request('s1', 'getWorkspace', { projectId: 'ws-1' })));
    await flush();
    const list = mounted.container.querySelector('.st-list').textContent;
    assert.match(list, /SecondOnly/);
    assert.doesNotMatch(list, /FirstOnly/);
  } finally {
    await mounted.unmount();
    store.dispose();
  }
});

test('sidebar clear stays bound to the revision shown before focus refresh', async (testContext) => {
  testContext.mock.getter(document, 'visibilityState', () => 'visible');
  const { t, repository, context, request, store, Sidebar } = setupHarness();
  await repository.call(context, 'create', { scope: 'global', name: 'Original' });
  const mounted = await mount(React.createElement(Sidebar, { sessionId: 's1', request, t }));
  try {
    await flush();
    await click(button(mounted.container, t('clear')));
    await repository.call(context, 'create', { scope: 'global', name: 'New' });
    await act(async () => {
      window.dispatchEvent(new window.Event('focus'));
    });
    await flush();
    assert.equal(mounted.container.querySelectorAll('.st-row').length, 2);
    await click(button(mounted.container, t('confirmDelete')));
    assert.equal(repository.snapshot(context).global.terms.length, 2);
    assert.equal(mounted.container.querySelector('dialog'), null);
  } finally {
    await mounted.unmount();
    store.dispose();
  }
});
