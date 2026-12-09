import test from 'node:test';
import assert from 'node:assert/strict';
import { withFixture, openHost } from './host-fixture.mjs';

const identity = { time: 1794399990000, text: 'project conversation' };
const MAIN = [
  { id: 'session-A', header: {} },
  { id: 'session-sub', header: { origin: 'subagent' } },
];

async function open(options = {}, openings = new Map()) {
  let result;
  await withFixture(async (root) => {
    result = await openHost(root, 'en', openings, options);
    const agent = result.agents[0];
    result.mainRequest = async (action, payload = {}) =>
      JSON.parse((await result.request(agent, action, payload)).text);
    result.mainAgent = agent;
    result.subAgent = result.agents[1];
  });
  return result;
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
    state.terms.map((term) => term.name),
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
  assert.deepEqual((await host.mainRequest('get')).state.terms, []);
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
  assert.equal(state.global.terms.length, 1);
  assert.equal(state.permission, 'allow');
});

test('批量新增遇到同名自动跳过并只返回新建项', async () => {
  const host = await open({ agents: MAIN }, new Map([['session-A', identity]]));
  assert.equal((await host.mainRequest('setPermission', { permission: 'allow' })).ok, true);
  await write(host, host.mainAgent, 'session_terms_create', {
    scope: 'session',
    items: [{ name: 'A' }],
  });
  const output = await write(host, host.mainAgent, 'session_terms_create', {
    scope: 'session',
    items: [{ name: 'A' }, { name: 'B' }],
  });
  const lines = output.split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(
    lines.map((line) => line.name),
    ['B'],
  );
});

test('跨项目只读查询与工作区列举返回其他工作区词库', async () => {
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
  assert.match(read, /"name":"P"/);
  assert.match(read, /"scope":"project"/);
});
