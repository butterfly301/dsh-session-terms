import test from 'node:test';
import assert from 'node:assert/strict';
import { withFixture, openHost } from './host-fixture.mjs';

const identity = { time: 1794399990000, text: 'project conversation' };
const MAIN = [
  { id: 'session-A', header: {} },
  { id: 'session-sub', header: { origin: 'subagent' } },
];

async function open(options = {}, openings = new Map()) {
  return withFixture(async (root) => {
    const result = await openHost(root, 'en', openings, options);
    const [mainAgent, subAgent] = result.agents;
    return {
      ...result,
      mainAgent,
      subAgent,
      mainRequest: async (action, payload = {}) =>
        JSON.parse((await result.request(mainAgent, action, payload)).text),
    };
  });
}

test('默认「不给权限」只注册只读查询工具', async () => {
  const host = await open({ agents: MAIN });
  assert.ok(host.tools.has('session-A:session_terms_lookup'));
  assert.equal(host.tools.has('session-A:session_terms_create'), false);
  assert.equal(host.tools.has('session-A:session_terms_update'), false);
  assert.equal(host.tools.has('session-A:session_terms_delete'), false);
  assert.equal(host.tools.has('session-sub:session_terms_lookup'), true);
  assert.equal(host.tools.has('session-sub:session_terms_create'), false);
});

test('切到「每次审批」动态注册写入工具，切回「不给权限」再卸载', async () => {
  const host = await open({ agents: MAIN });
  assert.equal((await host.mainRequest('setPermission', { permission: 'ask' })).ok, true);
  assert.equal(host.tools.has('session-A:session_terms_create'), true);
  assert.equal(host.tools.has('session-A:session_terms_update'), true);
  assert.equal(host.tools.has('session-A:session_terms_delete'), true);
  assert.equal((await host.mainRequest('setPermission', { permission: 'deny' })).ok, true);
  assert.equal(host.tools.has('session-A:session_terms_create'), false);
});

test('子代理即使获得权限也不暴露写入工具', async () => {
  const host = await open({ agents: MAIN }, new Map([['session-sub', identity]]));
  const subRequest = JSON.parse(
    (await host.request(host.subAgent, 'setPermission', { permission: 'allow' })).text,
  );
  assert.equal(subRequest.ok, true);
  assert.equal(host.tools.has('session-sub:session_terms_lookup'), true);
  assert.equal(host.tools.has('session-sub:session_terms_create'), false);
  assert.equal(host.tools.has('session-sub:session_terms_update'), false);
  assert.equal(host.tools.has('session-sub:session_terms_delete'), false);
});

async function pendingFor(host, agent) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const result = JSON.parse((await host.request(agent, 'get', {})).text);
    const pending = result.state?.pendingApprovals ?? [];
    if (pending.length) return pending[0];
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return undefined;
}

const write = (host, agent, name, args) => host.toolFor(agent, name).execute(args, {});

test('每次审批：写入挂起并出现在快照中，同意后落盘', async () => {
  const host = await open({ agents: MAIN }, new Map([['session-A', identity]]));
  assert.equal((await host.mainRequest('setPermission', { permission: 'ask' })).ok, true);
  const writing = write(host, host.mainAgent, 'session_terms_create', {
    scope: 'session',
    items: [{ name: '审批术语', note: '需要同意' }],
  });
  const pending = await pendingFor(host, host.mainAgent);
  assert.ok(pending, 'approval card published');
  assert.equal(pending.action, 'create');
  assert.equal(pending.scope, 'session');
  assert.equal(pending.items.length, 1);
  const resolved = JSON.parse(
    (
      await host.request(host.mainAgent, 'resolveApproval', {
        approvalId: pending.approvalId,
        decision: 'approve',
      })
    ).text,
  );
  assert.equal(resolved.ok, true);
  assert.match(await writing, /审批术语/);
  const state = (await host.mainRequest('get')).state;
  assert.deepEqual(
    state.all.map((term) => term.name),
    ['审批术语'],
  );
});

test('每次审批：拒绝后不写入并回传理由', async () => {
  const host = await open({ agents: MAIN }, new Map([['session-A', identity]]));
  assert.equal((await host.mainRequest('setPermission', { permission: 'ask' })).ok, true);
  const writing = write(host, host.mainAgent, 'session_terms_create', {
    scope: 'session',
    items: [{ name: '不要', note: '' }],
  });
  const pending = await pendingFor(host, host.mainAgent);
  assert.ok(pending);
  const resolved = JSON.parse(
    (
      await host.request(host.mainAgent, 'resolveApproval', {
        approvalId: pending.approvalId,
        decision: 'reject',
        reason: '不需要',
      })
    ).text,
  );
  assert.equal(resolved.ok, true);
  const output = await writing;
  assert.match(output, /en:rejected/);
  assert.match(output, /不需要/);
  assert.deepEqual((await host.mainRequest('get')).state.all, []);
});

test('完全权限下直接写入，不再出现审批卡片', async () => {
  const host = await open({ agents: MAIN }, new Map([['session-A', identity]]));
  assert.equal((await host.mainRequest('setPermission', { permission: 'allow' })).ok, true);
  const output = await write(host, host.mainAgent, 'session_terms_create', {
    scope: 'global',
    items: [{ name: '全局词条' }],
  });
  assert.match(output, /全局词条/);
  const state = (await host.mainRequest('get')).state;
  assert.equal(state.pendingApprovals.length, 0);
  assert.equal(state.all.filter((term) => term.scope === 'global').length, 1);
  assert.equal(state.permission, 'allow');
});

test('批量新增遇到同名自动跳过并只返回新建项与跳过项', async () => {
  const host = await open({ agents: MAIN }, new Map([['session-A', identity]]));
  assert.equal((await host.mainRequest('setPermission', { permission: 'allow' })).ok, true);
  await write(host, host.mainAgent, 'session_terms_create', {
    scope: 'session',
    items: [{ name: 'A' }, { name: 'Other' }],
  });
  const output = await write(host, host.mainAgent, 'session_terms_create', {
    scope: 'session',
    items: [{ name: 'A' }, { name: 'B' }],
  });
  const lines = output.split('\n');
  assert.deepEqual(
    lines.filter((line) => !line.startsWith('{')),
    ['B'],
  );
  assert.deepEqual(
    lines.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line)),
    [{ skipped: true, name: 'A', reason: 'duplicate-name' }],
  );

  // When every item is skipped, existing unrelated terms are not dumped back.
  const allDup = await write(host, host.mainAgent, 'session_terms_create', {
    scope: 'session',
    items: [{ name: 'A' }],
  });
  const dupLines = allDup.split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(dupLines, [{ skipped: true, name: 'A', reason: 'duplicate-name' }]);
});

test('跨项目只读查询与工作区列举返回其他工作区词库，不存在工作区返回专用提示', async () => {
  const other = { id: 'ws-2', title: 'Other', path: '/work/other', sessionIds: [] };
  const host = await open(
    { agents: MAIN, workspaces: [other] },
    new Map([['session-A', identity]]),
  );
  // The sidebar channel may write any workspace; the Agent write tool may not.
  assert.equal(
    (
      await host.mainRequest('create', {
        scope: 'project',
        projectId: 'ws-2',
        name: 'P',
        note: 'project note',
      })
    ).ok,
    true,
  );
  assert.deepEqual(
    await host.toolFor(host.mainAgent).execute({ scope: 'project', listProjects: undefined }, {}),
    '',
  );
  const listing = await host.toolFor(host.mainAgent).execute({ listProjects: true }, {});
  const projects = listing.split('\n').map((line) => JSON.parse(line));
  assert.equal(projects[0].projectId, 'ws-2');
  assert.equal(projects[0].termCount, 1);
  const read = await host.toolFor(host.mainAgent).execute({ project: 'ws-2' }, {});
  assert.equal(read, 'P: project note');
  const detailed = await host
    .toolFor(host.mainAgent)
    .execute({ project: 'ws-2', detail: true }, {});
  assert.match(detailed, /"name":"P"/);
  assert.match(detailed, /"scope":"project"/);
  const missingProject = await host.toolFor(host.mainAgent).execute({ project: 'ws-missing' }, {});
  assert.match(missingProject, /en:projectNotFound/);
});

test('每次审批：部分勾选只写入选中项，resolveApproval 返回已落盘快照', async () => {
  const host = await open({ agents: MAIN }, new Map([['session-A', identity]]));
  assert.equal((await host.mainRequest('setPermission', { permission: 'ask' })).ok, true);
  const writing = write(host, host.mainAgent, 'session_terms_create', {
    scope: 'session',
    items: [
      { name: 'Keep', note: 'k', color: '#112233' },
      { name: 'Skip', note: 's', color: '#445566' },
    ],
  });
  const pending = await pendingFor(host, host.mainAgent);
  assert.equal(pending.items[0].color, '#112233');
  const resolved = JSON.parse(
    (
      await host.request(host.mainAgent, 'resolveApproval', {
        approvalId: pending.approvalId,
        decision: 'approve',
        selectedIndexes: [0],
      })
    ).text,
  );
  assert.equal(resolved.ok, true);
  assert.deepEqual(
    resolved.state.all.map((term) => term.name),
    ['Keep'],
  );
  const output = await writing;
  assert.match(output, /Keep/);
  assert.doesNotMatch(output, /Skip/);
});

test('session_terms_update 支持默认色重置、空格修剪、跨会话影响提示且阻止越权写入其他工作区', async () => {
  const cur = { id: 'ws-1', title: 'Cur', path: '/work/cur', sessionIds: ['session-A'] };
  const other = { id: 'ws-secret', title: 'Secret', path: '/work/secret', sessionIds: [] };
  const host = await open(
    { agents: MAIN, workspaces: [cur, other] },
    new Map([['session-A', identity]]),
  );
  assert.equal((await host.mainRequest('setPermission', { permission: 'allow' })).ok, true);
  await write(host, host.mainAgent, 'session_terms_create', {
    scope: 'session',
    items: [{ name: 'Colored', note: 'n', color: '#123456' }],
  });
  const updated = await write(host, host.mainAgent, 'session_terms_update', {
    scope: 'session',
    name: 'Colored',
    newName: '  Trimmed  ',
    color: null,
  });
  assert.match(updated, /^Trimmed: n$/);
  const parsed = JSON.parse(
    await host
      .toolFor(host.mainAgent, 'session_terms_lookup')
      .execute({ names: ['Trimmed'], scope: 'session', detail: true }, {}),
  );
  assert.equal(parsed.name, 'Trimmed');
  assert.equal(parsed.color, undefined);

  // Attempt to smuggle targetProjectId into another workspace must not write to ws-secret.
  await write(host, host.mainAgent, 'session_terms_update', {
    scope: 'session',
    name: 'Trimmed',
    targetScope: 'project',
    targetProjectId: 'ws-secret',
  });
  const secretState = JSON.parse(
    (await host.request(host.mainAgent, 'getWorkspace', { projectId: 'ws-secret' })).text,
  ).state;
  assert.equal(secretState.project.terms.length, 0);

  // Moving from session -> global under ask must show global cross-session impact.
  assert.equal((await host.mainRequest('setPermission', { permission: 'ask' })).ok, true);
  const moving = write(host, host.mainAgent, 'session_terms_update', {
    scope: 'project',
    name: 'Trimmed',
    targetScope: 'global',
  });
  const pending = await pendingFor(host, host.mainAgent);
  assert.equal(pending.action, 'move');
  assert.match(pending.impact, /en:impactGlobal/);
  await host.request(host.mainAgent, 'resolveApproval', {
    approvalId: pending.approvalId,
    decision: 'approve',
  });
  const movedOut = await moving;
  assert.match(movedOut, /^Trimmed: n$/);
});

test('session_terms_delete 审批、取消信号与缺少 scope 校验', async () => {
  const host = await open({ agents: MAIN }, new Map([['session-A', identity]]));
  assert.equal((await host.mainRequest('setPermission', { permission: 'ask' })).ok, true);
  await host.mainRequest('create', { scope: 'session', name: 'ToDelete' });

  const controller = new AbortController();
  const abortedRun = host
    .toolFor(host.mainAgent, 'session_terms_delete')
    .execute({ scope: 'session', name: 'ToDelete' }, { signal: controller.signal });
  const pending = await pendingFor(host, host.mainAgent);
  assert.equal(pending.action, 'delete');
  controller.abort();
  await assert.rejects(abortedRun, { code: 'approval-cancelled' });
  assert.equal((await host.mainRequest('get')).state.pendingApprovals.length, 0);

  await assert.rejects(
    write(host, host.mainAgent, 'session_terms_create', { name: 'MissingScope' }),
    { code: 'unknown-scope' },
  );

  const deleting = write(host, host.mainAgent, 'session_terms_delete', {
    scope: 'session',
    name: 'ToDelete',
  });
  const pendingDel = await pendingFor(host, host.mainAgent);
  await host.request(host.mainAgent, 'resolveApproval', {
    approvalId: pendingDel.approvalId,
    decision: 'approve',
  });
  assert.match(await deleting, /en:deletedOne/);
  assert.equal((await host.mainRequest('get')).state.all.length, 0);
});

for (const action of ['update', 'move', 'delete', 'revoke']) {
  test('approval conflicts after a concurrent change: ' + action, async () => {
    const host = await open({ agents: MAIN }, new Map([['session-A', identity]]));
    await host.mainRequest('setPermission', { permission: 'ask' });
    const { state } = await host.mainRequest('create', { name: 'A', note: 'original' });
    const id = state.all[0].id;
    const tool = action === 'revoke' ? 'create' : action === 'delete' ? 'delete' : 'update';
    const args =
      tool === 'create'
        ? { scope: 'session', name: 'B' }
        : {
            scope: 'session',
            id,
            ...(tool === 'update' ? { note: 'agent' } : {}),
            ...(action === 'move' ? { targetScope: 'global' } : {}),
          };
    const writing = write(host, host.mainAgent, 'session_terms_' + tool, args);
    const pending = await pendingFor(host, host.mainAgent);
    if (action === 'revoke') await host.mainRequest('setPermission', { permission: 'deny' });
    else await host.mainRequest('update', { id, name: 'A', note: 'latest' });
    const failed = assert.rejects(writing, { code: 'conflict' });
    const resolved = await host.mainRequest('resolveApproval', {
      approvalId: pending.approvalId,
      decision: 'approve',
    });
    await failed;
    assert.deepEqual(resolved, { ok: false, code: 'conflict' });
    const current = (await host.mainRequest('get')).state;
    assert.deepEqual(current.pendingApprovals, []);
    assert.deepEqual(
      current.all.map((term) => [term.scope, term.note]),
      [['session', action === 'revoke' ? 'original' : 'latest']],
    );
  });
}

test('a stale project operation conflicts even before the next poll', async () => {
  const workspaces = [
    { id: 'A', sessionIds: ['session-A'] },
    { id: 'B', sessionIds: [] },
  ];
  const host = await open({ agents: MAIN, workspaces });
  const previous = (await host.mainRequest('get')).state;
  workspaces[0].sessionIds = [];
  workspaces[1].sessionIds = ['session-A'];
  const probe = await host.mainRequest('probe');
  assert.equal(probe.projectId, 'B');
  assert.equal(probe.revision, previous.revision);
  const result = await host.mainRequest('create', {
    scope: 'project',
    name: 'stale',
    expectedProjectId: previous.projectId,
  });
  assert.deepEqual(result, { ok: false, code: 'conflict' });
  assert.deepEqual((await host.mainRequest('get')).state.all, []);
});

test('session cleanup retries a failed startup listing and stops after success', async () => {
  let calls = 0;
  const host = await open({
    agents: MAIN,
    sessionPersistence: {
      async list() {
        calls++;
        if (calls === 1) throw Error('not ready');
        return [{ id: 'session-A' }];
      },
    },
  });
  await host.mainRequest('get');
  await host.mainRequest('get');
  assert.equal(calls, 2);
});

test('only the initiating session can answer a card and invalid selections leave it pending', async () => {
  const host = await open({ agents: MAIN }, new Map([['session-A', identity]]));
  await host.mainRequest('setPermission', { permission: 'ask' });
  const writing = write(host, host.mainAgent, 'session_terms_create', {
    scope: 'session',
    items: [{ name: 'A' }, { name: 'B' }],
  });
  const { approvalId } = await pendingFor(host, host.mainAgent);
  const payload = { approvalId, decision: 'approve' };
  const other = JSON.parse((await host.request(host.subAgent, 'resolveApproval', payload)).text);
  assert.equal(other.code, 'missing-approval');
  for (const selectedIndexes of ['0', [0, 2], [-1]]) {
    assert.equal(
      (await host.mainRequest('resolveApproval', { ...payload, selectedIndexes })).code,
      'invalid-request',
    );
  }
  assert.deepEqual((await host.mainRequest('probe')).approvalIds, [approvalId]);
  assert.equal(
    (await host.mainRequest('resolveApproval', { ...payload, selectedIndexes: [0] })).ok,
    true,
  );
  await writing;
  assert.deepEqual(
    (await host.mainRequest('get')).state.all.map((term) => term.name),
    ['A'],
  );
});
