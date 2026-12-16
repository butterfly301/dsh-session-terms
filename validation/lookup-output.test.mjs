import test from 'node:test';
import assert from 'node:assert/strict';
import { withFixture, openHost } from './host-fixture.mjs';

const identity = { time: 1794399990000, text: 'project conversation' };
const MAIN = [{ id: 'session-A', header: {} }];
const workspace = { id: 'ws-1', title: 'Cur', path: '/work/cur', sessionIds: ['session-A'] };

async function open(options = {}) {
  return withFixture(async (root) => {
    const result = await openHost(root, 'en', new Map([['session-A', identity]]), {
      agents: MAIN,
      workspaces: [workspace],
      ...options,
    });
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

const lines = (value) => (value === '' ? [] : value.split('\n'));

test('简要档一条一行名称与备注，详细档才带层级和颜色', async () => {
  const host = await open();
  assert.equal((await host.mainRequest('setPermission', { permission: 'allow' })).ok, true);
  await host.mainRequest('create', { scope: 'session', name: '长条', note: '设置列表的整行' });
  await host.mainRequest('create', {
    scope: 'project',
    name: '白框',
    note: '悬浮描边层',
    color: '#ABCDEF',
  });
  const tool = host.toolFor(host.mainAgent);
  assert.deepEqual(lines(await tool.execute({}, {})).sort(), [
    '白框: 悬浮描边层',
    '长条: 设置列表的整行',
  ]);

  const detailed = lines(await tool.execute({ detail: true }, {})).map((line) => JSON.parse(line));
  const byName = Object.fromEntries(detailed.map((entry) => [entry.name, entry]));
  assert.deepEqual(byName['长条'], { name: '长条', note: '设置列表的整行', scope: 'session' });
  assert.deepEqual(byName['白框'], {
    name: '白框',
    note: '悬浮描边层',
    scope: 'project',
    color: '#abcdef',
  });
});

test('简要档压平换行并在超长备注后截断', async () => {
  const host = await open();
  assert.equal((await host.mainRequest('setPermission', { permission: 'allow' })).ok, true);
  await host.mainRequest('create', {
    scope: 'session',
    name: '多行',
    note: `第一行\n第二行\n${'x'.repeat(500)}`,
  });
  const output = await host.toolFor(host.mainAgent).execute({}, {});
  const [line] = lines(output);
  assert.ok(line.startsWith('多行: 第一行 / 第二行 / xxxx'));
  assert.ok(line.endsWith('…'));
  assert.ok(line.length < 430);
});

test('limit 截断后汇总剩余条数，query 逐词匹配', async () => {
  const host = await open();
  assert.equal((await host.mainRequest('setPermission', { permission: 'allow' })).ok, true);
  for (const [name, note] of [
    ['长条', '设置列表的整行'],
    ['列表条', '右侧的下拉框'],
    ['外扩', '越出可见边沿'],
  ])
    await host.mainRequest('create', { scope: 'session', name, note });

  const tool = host.toolFor(host.mainAgent);
  const limited = lines(await tool.execute({ limit: 2 }, {}));
  assert.equal(limited.length, 3);
  assert.equal(limited[2], 'en:moreResults 1');

  assert.deepEqual(lines(await tool.execute({ query: '长条 设置' }, {})), ['长条: 设置列表的整行']);
  assert.deepEqual(lines(await tool.execute({ query: '长条 下拉框' }, {})), []);
});

test('scope all 与详细档标出被覆盖的同名项', async () => {
  const host = await open();
  assert.equal((await host.mainRequest('setPermission', { permission: 'allow' })).ok, true);
  await host.mainRequest('create', { scope: 'project', name: '白框', note: '项目定义' });
  await host.mainRequest('create', { scope: 'session', name: '白框', note: '会话定义' });

  const tool = host.toolFor(host.mainAgent);
  assert.deepEqual(lines(await tool.execute({}, {})), ['白框: 会话定义']);
  const all = lines(await tool.execute({ scope: 'all', detail: true }, {})).map((line) =>
    JSON.parse(line),
  );
  assert.deepEqual(
    all.map((entry) => [entry.scope, entry.shadowedBy ?? null]),
    [
      ['session', null],
      ['project', 'session'],
    ],
  );
});

test('会话层新建覆盖同名项目词条时，回执注明覆盖关系', async () => {
  const host = await open();
  assert.equal((await host.mainRequest('setPermission', { permission: 'allow' })).ok, true);
  await host.mainRequest('create', { scope: 'project', name: '白框', note: '项目定义' });
  const output = await host
    .toolFor(host.mainAgent, 'session_terms_create')
    .execute({ scope: 'session', name: '白框', note: '会话定义' }, {});
  assert.deepEqual(lines(output), [
    '白框: 会话定义',
    '{"overrode":{"name":"白框","scope":"project"}}',
  ]);
});

test('目标层没有该名称时返回其他层的同名候选', async () => {
  const host = await open();
  assert.equal((await host.mainRequest('setPermission', { permission: 'allow' })).ok, true);
  await host.mainRequest('create', { scope: 'session', name: '白框', note: '会话定义' });
  const updated = await host
    .toolFor(host.mainAgent, 'session_terms_update')
    .execute({ scope: 'project', name: '白框', note: '改成项目级' }, {});
  assert.deepEqual(JSON.parse(updated), {
    missing: true,
    scope: 'project',
    name: '白框',
    candidates: [{ scope: 'session', shadowedBy: null }],
  });
});

test('审批通过后批量写入立即回包，不再空等五秒', async () => {
  const host = await open();
  assert.equal((await host.mainRequest('setPermission', { permission: 'ask' })).ok, true);
  const writing = host
    .toolFor(host.mainAgent, 'session_terms_create')
    .execute({ scope: 'session', items: [{ name: 'Keep' }, { name: 'Skip' }] }, {});
  let pending;
  for (let attempt = 0; attempt < 40 && pending === undefined; attempt += 1) {
    pending = (await host.mainRequest('get')).state.pendingApprovals[0];
    if (pending === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(pending.items.length, 2);
  const started = Date.now();
  const resolved = await host.mainRequest('resolveApproval', {
    approvalId: pending.approvalId,
    decision: 'approve',
    selectedIndexes: [0],
  });
  const elapsed = Date.now() - started;
  assert.equal(resolved.ok, true);
  assert.ok(elapsed < 1000, `resolveApproval waited ${elapsed}ms`);
  assert.equal(await writing, 'Keep');
  assert.deepEqual(
    resolved.state.all.map((term) => term.name),
    ['Keep'],
  );
});

test('浏览器上报的语言决定宿主结果文案', async () => {
  const host = await open();
  assert.equal((await host.mainRequest('setPermission', { permission: 'allow' })).ok, true);
  await host.request(host.mainAgent, 'get', {}, 'zh');
  const tool = host.toolFor(host.mainAgent);
  assert.deepEqual(tool.output.render({}, ''), [{ type: 'text', text: 'zh:noMatches' }]);

  for (const name of ['A', 'B', 'C']) await host.mainRequest('create', { scope: 'session', name });
  const limited = lines(await tool.execute({ limit: 1 }, {}));
  assert.equal(limited[1], 'zh:moreResults 2');
});
