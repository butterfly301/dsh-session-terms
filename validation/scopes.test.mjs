import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveScopedTerms } from '../src/scopes.mjs';
import { createScopedTermsRepository } from '../src/repository.mjs';
import { TermsError } from '../src/terms.mjs';

function fakeTable() {
  const records = new Map();
  return {
    records,
    get: (key) => records.get(key),
    async put(key, value) {
      records.set(key, structuredClone(value));
    },
    async delete(key) {
      return records.delete(key);
    },
    async deleteMany(keys) {
      let removed = 0;
      for (const key of keys) removed += records.delete(key) ? 1 : 0;
      return removed;
    },
    keys: () => records.keys(),
    entries: () => records.entries(),
    get size() {
      return records.size;
    },
  };
}

function repositoryFixture() {
  const tables = {
    sessions: fakeTable(),
    projects: fakeTable(),
    globals: fakeTable(),
    settings: fakeTable(),
    moves: fakeTable(),
  };
  return { tables, repository: createScopedTermsRepository(tables) };
}

const term = (id, name, note = '', order = 0, color = null) => ({
  id,
  name,
  note,
  color,
  version: 1,
  order,
});

test('会话优先于项目，项目优先于全局，同名只保留最高层', () => {
  const resolved = resolveScopedTerms({
    sessionTerms: [term('s1', 'Foo', 'session note')],
    projectTerms: [term('p1', 'Foo', 'project note'), term('p2', 'Bar')],
    globalTerms: [term('g1', 'Foo', 'global note'), term('g2', 'Baz')],
  });
  assert.deepEqual(
    resolved.effective.map((entry) => [entry.term.id, entry.scope]),
    [
      ['s1', 'session'],
      ['p2', 'project'],
      ['g2', 'global'],
    ],
  );
  assert.deepEqual(
    resolved.groups.session.map((entry) => entry.term.id),
    ['s1'],
  );
  assert.deepEqual(
    resolved.groups.project.map((entry) => entry.term.id),
    ['p2'],
  );
  assert.deepEqual(
    resolved.groups.global.map((entry) => entry.term.id),
    ['g2'],
  );
});

test('完整列表保留被覆盖词条并标明覆盖层', () => {
  const resolved = resolveScopedTerms({
    sessionTerms: [term('s1', 'Foo')],
    projectTerms: [term('p1', 'Foo'), term('p2', 'Bar')],
    globalTerms: [term('g1', 'Foo'), term('g2', 'Bar'), term('g3', 'Baz')],
  });
  const byId = Object.fromEntries(resolved.all.map((entry) => [entry.term.id, entry]));
  assert.equal(byId.s1.shadowedBy, null);
  assert.equal(byId.p1.shadowedBy, 'session');
  assert.equal(byId.p2.shadowedBy, null);
  assert.equal(byId.g1.shadowedBy, 'session');
  assert.equal(byId.g2.shadowedBy, 'project');
  assert.equal(byId.g3.shadowedBy, null);
});

test('缺少工作区的会话没有项目层且不影响全局', () => {
  const resolved = resolveScopedTerms({
    sessionTerms: [term('s1', 'Foo')],
    projectTerms: [],
    globalTerms: [term('g1', 'Bar')],
  });
  assert.deepEqual(resolved.groups.project, []);
  assert.deepEqual(
    resolved.effective.map((entry) => entry.term.id),
    ['s1', 'g1'],
  );
});

test('三层写入各自独立并按作用域读回', async () => {
  const { repository } = repositoryFixture();
  const context = { sessionKey: 'lineage:abc', projectId: 'ws-1' };
  await repository.call(context, 'create', { scope: 'session', name: 'S', note: 'session' });
  await repository.call(context, 'create', { scope: 'project', name: 'P', note: 'project' });
  await repository.call(context, 'create', { scope: 'global', name: 'G', note: 'global' });
  const snapshot = repository.snapshot(context);
  assert.deepEqual(
    snapshot.all.map((entry) => [entry.name, entry.scope]),
    [
      ['S', 'session'],
      ['P', 'project'],
      ['G', 'global'],
    ],
  );
  assert.equal(snapshot.project.terms.length, 1);
  assert.equal(snapshot.global.terms.length, 1);
  assert.deepEqual(
    repository.snapshot({ sessionKey: 'lineage:abc', projectId: null }).project,
    null,
  );
});

test('跨层迁移保留标识并递增版本，目标同名时拒绝且源库不动', async () => {
  const { repository } = repositoryFixture();
  const context = { sessionKey: 'lineage:abc', projectId: 'ws-1' };
  const created = await repository.call(context, 'create', { scope: 'session', name: 'Foo' });
  const id = created.state.session.terms[0].id;
  await repository.call(context, 'create', { scope: 'global', name: 'Foo' });
  await assert.rejects(
    repository.call(context, 'move', { scope: 'session', targetScope: 'global', id }),
    (error) => error instanceof TermsError && error.code === 'duplicate-name',
  );
  assert.equal(repository.snapshot(context).session.terms.length, 1);
  assert.equal(repository.snapshot(context).global.terms.length, 1);

  await repository.call(context, 'create', { scope: 'global', name: 'Bar' });
  const moved = await repository.call(context, 'move', {
    scope: 'session',
    targetScope: 'global',
    id,
    name: 'Moved',
  });
  assert.equal(moved.moved.scope, 'global');
  assert.equal(repository.snapshot(context).session.terms.length, 0);
  const globalTerm = repository
    .snapshot(context)
    .global.terms.find((entry) => entry.name === 'Moved');
  assert.equal(globalTerm.id, id);
  assert.equal(globalTerm.version, 2);

  const renamed = await repository.call(context, 'move', {
    scope: 'global',
    targetScope: 'session',
    id,
    name: 'Renamed',
  });
  assert.equal(renamed.ok, true);
  assert.equal(
    repository.snapshot(context).session.terms.find((entry) => entry.id === id).name,
    'Renamed',
  );
});

test('相反方向的并发迁移不会死锁且各自生效', async () => {
  const { repository } = repositoryFixture();
  const context = { sessionKey: 'lineage:abc', projectId: 'ws-1' };
  const a = await repository.call(context, 'create', { scope: 'session', name: 'A' });
  const b = await repository.call(context, 'create', { scope: 'global', name: 'B' });
  await Promise.all([
    repository.call(context, 'move', {
      scope: 'session',
      targetScope: 'global',
      id: a.state.session.terms[0].id,
    }),
    repository.call(context, 'move', {
      scope: 'global',
      targetScope: 'session',
      id: b.state.global.terms[0].id,
    }),
  ]);
  const snapshot = repository.snapshot(context);
  assert.equal(
    snapshot.global.terms.some((entry) => entry.name === 'A'),
    true,
  );
  assert.equal(
    snapshot.session.terms.some((entry) => entry.name === 'B'),
    true,
  );
});

test('批量新增跳过目标层已有同名项并保留其余', async () => {
  const { repository } = repositoryFixture();
  const context = { sessionKey: 'lineage:abc', projectId: null };
  await repository.call(context, 'create', { scope: 'global', name: 'Exists' });
  const result = await repository.call(context, 'createMany', {
    scope: 'global',
    items: [
      { name: 'Exists' },
      { name: 'Fresh', note: 'new' },
      { name: 'Fresh' },
      { name: 'Other' },
    ],
  });
  assert.deepEqual(result.created, ['Fresh', 'Other']);
  assert.deepEqual(result.skipped, [
    { name: 'Exists', reason: 'duplicate-name' },
    { name: 'Fresh', reason: 'duplicate-name' },
  ]);
  assert.equal(result.state.global.terms.length, 3);
});

test('权限按项目保存，离开项目后回落到会话权限', async () => {
  const { repository } = repositoryFixture();
  const inProject = { sessionKey: 'lineage:abc', projectId: 'ws-1' };
  await repository.call(inProject, 'setPermission', { permission: 'ask' });
  assert.equal(repository.snapshot(inProject).permission, 'ask');
  const noProject = { sessionKey: 'lineage:abc', projectId: null };
  assert.equal(repository.snapshot(noProject).permission, 'deny');
  await repository.call(noProject, 'setPermission', { permission: 'allow' });
  assert.equal(repository.snapshot(noProject).permission, 'allow');
  const other = { sessionKey: 'lineage:abc', projectId: 'ws-2' };
  assert.equal(repository.snapshot(other).permission, 'deny');
  assert.equal(repository.snapshot(inProject).permission, 'ask');
});

test('首条消息前创建的会话记录迁移到谱系键且幂等', async () => {
  const { repository, tables } = repositoryFixture();
  const early = { sessionKey: 'session:s-1', projectId: null };
  await repository.call(early, 'create', { scope: 'session', name: 'Early' });
  await repository.call(early, 'setPermission', { permission: 'ask' });
  await repository.call(early, 'setExpanded', { expanded: true });
  const migrations = await Promise.all([
    repository.migrateSessionKey('s-1', 'lineage:abc'),
    repository.migrateSessionKey('s-1', 'lineage:abc'),
  ]);
  assert.deepEqual(migrations, [true, false]);
  const moved = { sessionKey: 'lineage:abc', projectId: null };
  const snapshot = repository.snapshot(moved);
  assert.equal(snapshot.session.terms[0].name, 'Early');
  assert.equal(snapshot.expanded, true);
  assert.equal(snapshot.permission, 'ask');
  assert.equal(tables.sessions.size, 1);
  assert.equal(await repository.migrateSessionKey('s-1', 'lineage:abc'), false);
});

test('迁移遇到已有谱系记录时按名称合并，谱系记录优先', async () => {
  const { repository } = repositoryFixture();
  const early = { sessionKey: 'session:s-1', projectId: null };
  const lineage = { sessionKey: 'lineage:abc', projectId: null };
  await repository.call(early, 'create', { scope: 'session', name: 'Same', note: 'early' });
  await repository.call(early, 'create', { scope: 'session', name: 'OnlyEarly' });
  await repository.call(lineage, 'create', { scope: 'session', name: 'Same', note: 'lineage' });
  await repository.migrateSessionKey('s-1', 'lineage:abc');
  const snapshot = repository.snapshot(lineage);
  assert.deepEqual(
    snapshot.session.terms.map((entry) => [entry.name, entry.note]),
    [
      ['Same', 'lineage'],
      ['OnlyEarly', ''],
    ],
  );
});

test('工作区清理只删除已不存在的项目记录', async () => {
  const { repository } = repositoryFixture();
  for (const projectId of ['ws-a', 'ws-b']) {
    await repository.call({ sessionKey: 'lineage:x', projectId }, 'create', {
      scope: 'project',
      name: projectId,
    });
    await repository.call({ sessionKey: 'lineage:x', projectId }, 'setPermission', {
      permission: 'ask',
    });
  }
  const removed = await repository.pruneProjects(new Set(['ws-a']));
  assert.deepEqual(removed.projects, ['ws-b']);
  assert.deepEqual(removed.settings, ['ws-b']);
  assert.equal(repository.workspaceSnapshot('ws-a').project.terms.length, 1);
  assert.equal(repository.workspaceSnapshot('ws-b').project.terms.length, 0);
});

test('工作区列表无效时拒绝清理而不是误删', async () => {
  const { repository } = repositoryFixture();
  await assert.rejects(
    repository.pruneProjects(undefined),
    (error) => error instanceof TermsError && error.code === 'invalid-workspace-list',
  );
});

test('fallback cleanup preserves lineages and live session records', async () => {
  const { repository } = repositoryFixture();
  for (const key of ['lineage:a', 'lineage:b', 'session:live', 'session:gone']) {
    await repository.call({ sessionKey: key, projectId: null }, 'create', {
      scope: 'session',
      name: key,
    });
  }
  const removed = await repository.pruneSessionFallbacks(new Set(['live']));
  assert.deepEqual(removed, ['session:gone']);
  for (const sessionKey of ['lineage:a', 'lineage:b', 'session:live'])
    assert.equal(repository.snapshot({ sessionKey }).all.length, 1);
});

test('迁入会话保留 expanded 字段且颜色统一为小写', async () => {
  const { repository, tables } = repositoryFixture();
  const context = { sessionKey: 'lineage:exp', projectId: 'ws-1' };
  await repository.call(context, 'setExpanded', { expanded: true });
  const created = await repository.call(context, 'create', {
    scope: 'global',
    name: 'GlobalColor',
    color: '#112233',
  });
  const id = created.state.global.terms[0].id;
  const moved = await repository.call(context, 'move', {
    scope: 'global',
    targetScope: 'session',
    id,
    color: '#AABBCC',
  });
  assert.equal(moved.state.expanded, true);
  assert.equal(moved.state.session.terms[0].color, '#aabbcc');
  const stored = [...tables.sessions.records.values()][0];
  assert.equal(stored.expanded, true);
});

test('跨项目相反方向并发迁移不会死锁', async () => {
  const { repository, tables } = repositoryFixture();
  const origPut = tables.projects.put;
  tables.projects.put = async (key, value) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return origPut(key, value);
  };
  const ctxA = { sessionKey: 'lineage:p', projectId: 'ws-a' };
  const ctxB = { sessionKey: 'lineage:p', projectId: 'ws-b' };
  const a = await repository.call(ctxA, 'create', { scope: 'project', name: 'FromA' });
  const b = await repository.call(ctxB, 'create', { scope: 'project', name: 'FromB' });
  const outcome = await Promise.race([
    Promise.all([
      repository.call(ctxA, 'move', {
        scope: 'project',
        projectId: 'ws-a',
        targetScope: 'project',
        targetProjectId: 'ws-b',
        id: a.state.project.terms[0].id,
      }),
      repository.call(ctxB, 'move', {
        scope: 'project',
        projectId: 'ws-b',
        targetScope: 'project',
        targetProjectId: 'ws-a',
        id: b.state.project.terms[0].id,
      }),
    ]).then(() => 'ok'),
    new Promise((resolve) => setTimeout(() => resolve('deadlock'), 500)),
  ]);
  assert.equal(outcome, 'ok');
  assert.equal(repository.workspaceSnapshot('ws-a').project.terms[0].name, 'FromB');
  assert.equal(repository.workspaceSnapshot('ws-b').project.terms[0].name, 'FromA');
});

test('workspaceSnapshot 缺少工作区标识时拒绝', () => {
  const { repository } = repositoryFixture();
  assert.throws(
    () => repository.workspaceSnapshot(null),
    (error) => error instanceof TermsError && error.code === 'no-project',
  );
});

test('a stale move never selects another term by its new name', async () => {
  const { repository } = repositoryFixture();
  const context = { sessionKey: 'session:stale' };
  const { state } = await repository.call(context, 'create', { name: 'B' });
  await assert.rejects(
    repository.call(context, 'update', {
      scope: 'session',
      targetScope: 'global',
      id: 'deleted',
      expectedVersion: 1,
      name: 'B',
    }),
    { code: 'missing-term' },
  );
  assert.deepEqual(repository.snapshot(context), state);
});

test('a cross-scope update validates the note before writing either library', async () => {
  const { repository } = repositoryFixture();
  const context = { sessionKey: 'session:invalid' };
  const { state } = await repository.call(context, 'create', { name: 'A' });
  await assert.rejects(
    repository.call(context, 'update', {
      scope: 'session',
      targetScope: 'global',
      id: state.session.terms[0].id,
      note: 123,
    }),
    { code: 'invalid-note' },
  );
  assert.deepEqual(repository.snapshot(context), state);
});

test('a failed source write rolls back new and existing targets without publishing the staged move', async () => {
  for (const existing of [true, false]) {
    const { repository, tables } = repositoryFixture();
    const context = { sessionKey: 'session:move' };
    if (existing) await repository.call(context, 'create', { scope: 'global', name: 'other' });
    const { state } = await repository.call(context, 'create', { name: 'A' });
    const move = { scope: 'session', targetScope: 'global', id: state.session.terms[0].id };
    const put = tables.sessions.put;
    tables.sessions.put = async () => {
      assert.deepEqual(repository.snapshot(context), state);
      assert.equal(repository.revision(context), state.revision);
      throw Error('source failed');
    };
    await assert.rejects(repository.call(context, 'move', move), /source failed/);
    assert.deepEqual(repository.snapshot(context), state);
    assert.equal(tables.globals.size, Number(existing));
    tables.sessions.put = put;
    await repository.call(context, 'move', move);
    assert.equal(repository.snapshot(context).session.terms.length, 0);
  }
});

test('move reports both errors when compensation fails and releases the locks', async () => {
  const { repository, tables } = repositoryFixture();
  const context = { sessionKey: 'session:fail' };
  const { state } = await repository.call(context, 'create', { name: 'A' });
  tables.sessions.put = async () => {
    throw Error('source');
  };
  const remove = tables.globals.delete;
  tables.globals.delete = async () => {
    throw Error('rollback');
  };
  await assert.rejects(
    repository.call(context, 'move', {
      scope: 'session',
      targetScope: 'global',
      id: state.session.terms[0].id,
    }),
    (e) =>
      e instanceof AggregateError && e.errors.map((x) => x.message).join() === 'source,rollback',
  );
  assert.equal(repository.snapshot(context).global.terms.length, 1);
  assert.equal(tables.moves.size, 1);
  const reopened = createScopedTermsRepository(tables);
  await assert.rejects(reopened.recoverMoves(), /rollback/);
  assert.equal(tables.moves.size, 1);
  tables.globals.delete = remove;
  await reopened.recoverMoves();
  assert.deepEqual(reopened.snapshot(context), state);
  assert.equal(tables.moves.size, 0);
  await repository.call(context, 'clear', { scope: 'global' });
});

test('fallback cleanup handles settings-only records and leaves live sessions and lineages intact', async () => {
  const { repository } = repositoryFixture();
  for (const sessionKey of ['session:gone', 'session:live', 'lineage:stable'])
    await repository.call({ sessionKey }, 'setPermission', { permission: 'ask' });
  assert.deepEqual(await repository.pruneSessionFallbacks(new Set(['live'])), ['session:gone']);
  assert.equal(repository.permissionOf({ sessionKey: 'session:gone' }).agentPermission, 'deny');
  for (const sessionKey of ['session:live', 'lineage:stable'])
    assert.equal(repository.permissionOf({ sessionKey }).agentPermission, 'ask');
});

test('bulk creation keeps per-item revisions and commits nothing on invalid input', async () => {
  const { repository } = repositoryFixture();
  const context = { sessionKey: 'session:bulk' };
  const items = Array.from({ length: 1000 }, (_, i) => ({ name: String(i) }));
  await assert.rejects(
    repository.call(context, 'createMany', { items: [...items, { name: 'bad', note: 1 }] }),
    { code: 'invalid-note' },
  );
  assert.equal(repository.revision(context), 0);
  const { state } = await repository.call(context, 'createMany', { items });
  assert.equal(state.revision, items.length);
  assert.equal(state.session.terms.at(-1).order, 999);
});

test('restart recovers a durable move at each write boundary without replaying a completed move', async () => {
  for (const existed of [false, true]) {
    const { repository, tables } = repositoryFixture();
    const context = { sessionKey: 'lineage:restart', projectId: 'one' };
    if (existed) await repository.call(context, 'create', { scope: 'project', name: 'keep' });
    const { state: before } = await repository.call(context, 'create', {
      name: 'moving',
      note: 'private note',
    });
    const images = [];
    for (const table of [tables.moves, tables.projects, tables.sessions]) {
      const put = table.put;
      table.put = async (key, value) => {
        await put(key, value);
        images.push(
          Object.fromEntries(
            Object.entries(tables).map(([name, t]) => [name, structuredClone(t.records)]),
          ),
        );
      };
    }
    const { state: after } = await repository.call(context, 'move', {
      id: before.session.terms[0].id,
      scope: 'session',
      targetScope: 'project',
      name: 'renamed',
    });
    assert.equal(images.length, 3);
    assert.equal(tables.moves.size, 0);
    for (const [index, image] of images.entries()) {
      const fresh = repositoryFixture();
      for (const [name, records] of Object.entries(image))
        for (const [key, value] of records) fresh.tables[name].records.set(key, value);
      assert.equal(fresh.tables.moves.size, 1);
      assert.ok(!JSON.stringify([...fresh.tables.moves.records.values()]).includes('private note'));
      await fresh.repository.recoverMoves();
      await fresh.repository.recoverMoves();
      assert.deepEqual(fresh.repository.snapshot(context), index === 2 ? after : before);
      assert.equal(fresh.tables.moves.size, 0);
      assert.equal(fresh.tables.projects.size, Number(existed || index === 2));
    }
  }
});

test('a journal write failure leaves both libraries unchanged', async () => {
  const { repository, tables } = repositoryFixture();
  const context = { sessionKey: 'session:journal' };
  const { state } = await repository.call(context, 'create', { name: 'A' });
  tables.moves.put = async () => {
    throw Error('journal unavailable');
  };
  await assert.rejects(
    repository.call(context, 'move', {
      scope: 'session',
      targetScope: 'global',
      id: state.session.terms[0].id,
    }),
    /journal unavailable/,
  );
  assert.deepEqual(repository.snapshot(context), state);
});
