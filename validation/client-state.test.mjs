import { sessionWire } from './session-wire.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTermsStore, createTermsRegistry } from '../src/client/state.mjs';
import { changeState, emptyState } from '../src/terms.mjs';

const deferred = () => Promise.withResolvers();
const tick = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
function clock() {
  let time = 0,
    next = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimeout(fn, delay) {
      const id = ++next;
      timers.set(id, { fn, at: time + delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const end = time + ms;
      for (;;) {
        const candidate = [...timers]
          .filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!candidate) break;
        time = candidate[1].at;
        timers.delete(candidate[0]);
        candidate[1].fn();
      }
      time = end;
    },
    get size() {
      return timers.size;
    },
  };
}
function backend() {
  let state = changeState(emptyState(), 'create', { name: 'A', note: 'original' });
  return {
    get state() {
      return state;
    },
    change(action, payload) {
      state = changeState(state, action, payload);
    },
    async request(sessionId, action, payload) {
      try {
        if (action === 'probe')
          return { ok: true, revision: state.revision, projectId: null, approvalIds: [] };
        if (action !== 'get') state = changeState(state, action, payload);
        return { ok: true, state: sessionWire(state) };
      } catch (error) {
        return { ok: false, code: error.code };
      }
    },
  };
}

test('stale editor version fails after load advances the library revision and preserves draft and error', async () => {
  const server = backend(),
    store = createTermsStore('session', server.request);
  await store.load();
  const term = store.getSnapshot().data.session.terms[0];
  const draft = { term, initialName: 'draft' };
  store.openEditor(draft);
  server.change('update', { id: term.id, name: term.name, note: 'remote' });
  await store.load();
  assert.equal(
    await store.mutate('update', {
      id: term.id,
      name: term.name,
      note: 'draft',
      expectedVersion: term.version,
    }),
    false,
  );
  assert.equal(server.state.terms[0].note, 'remote');
  assert.equal(store.getSnapshot().data.session.terms[0].note, 'remote');
  assert.equal(store.getSnapshot().error.code, 'conflict');
  assert.equal(store.getSnapshot().editorRequest, draft);
  assert.equal(store.getSnapshot().busy, false);
  store.dispose();
});

test('revision conflicts refresh latest state while failed refreshes retain the meaningful conflict', async () => {
  const server = backend();
  let failRefresh = false;
  const store = createTermsStore('session', (...args) =>
    args[1] === 'get' && failRefresh ? Promise.reject(Error('offline')) : server.request(...args),
  );
  await store.load();
  const term = store.getSnapshot().data.session.terms[0];
  store.openEditor({ term });
  server.change('create', { name: 'B' });
  assert.equal(
    await store.mutate('update', {
      id: term.id,
      name: term.name,
      note: 'draft',
      expectedVersion: term.version,
    }),
    false,
  );
  assert.equal(store.getSnapshot().data.session.terms.length, 2);
  assert.equal(store.getSnapshot().error.code, 'conflict');
  server.change('create', { name: 'C' });
  failRefresh = true;
  assert.equal(
    await store.mutate('update', {
      id: term.id,
      name: term.name,
      note: 'draft',
      expectedVersion: term.version,
    }),
    false,
  );
  assert.equal(store.getSnapshot().data.session.terms.length, 2);
  assert.equal(store.getSnapshot().error.code, 'conflict');
  assert.equal(store.getSnapshot().editorRequest.term, term);
  assert.equal(store.getSnapshot().loading, false);
  assert.equal(store.getSnapshot().busy, false);
  store.dispose();
});

test('matching original version succeeds after unrelated changes and uses latest revision', async () => {
  const server = backend();
  /** @type {{expectedRevision:number,expectedVersion:number}} */
  let sent;
  const store = createTermsStore('session', async (...args) => {
    if (args[1] === 'update') sent = args[2];
    return server.request(...args);
  });
  await store.load();
  const term = store.getSnapshot().data.session.terms[0];
  server.change('create', { name: 'B' });
  await store.load();
  assert.equal(
    await store.mutate('update', {
      id: term.id,
      name: term.name,
      note: 'edited',
      expectedVersion: term.version,
      expectedRevision: 0,
    }),
    true,
  );
  assert.equal(sent.expectedRevision, 2);
  assert.equal(sent.expectedVersion, 1);
  assert.equal(server.state.terms[0].note, 'edited');
  assert.equal(server.state.terms[1].name, 'B');
  store.dispose();
});

test('load deduplicates, guards writes, and ignores a disposed late response', async () => {
  const pending = deferred();
  let calls = 0;
  const store = createTermsStore('session', () => {
    calls++;
    return pending.promise;
  });
  const before = store.getSnapshot();
  const first = store.load();
  assert.equal(first, store.load());
  assert.equal(await store.mutate('clear'), false);
  await tick();
  assert.equal(calls, 1);
  store.dispose();
  const disposedSnapshot = store.getSnapshot();
  pending.resolve({ ok: true, state: sessionWire(emptyState()) });
  assert.equal(await first, false);
  assert.equal(store.getSnapshot(), disposedSnapshot);
  assert.equal(before.data, null);
});

test('direct subscriptions have stable references and refresh cached state after remount', async () => {
  const server = backend();
  let gets = 0;
  const store = createTermsStore('session', (...args) => {
    gets++;
    return server.request(...args);
  });
  const subscribe = store.subscribe,
    getSnapshot = store.getSnapshot;
  const off = subscribe(() => {});
  await store.load();
  const offSecond = subscribe(() => {});
  assert.equal(gets, 1);
  off();
  offSecond();
  server.change('create', { name: 'B' });
  const offRemount = subscribe(() => {});
  await store.load();
  assert.equal(gets, 2);
  assert.equal(getSnapshot().data.session.terms.length, 2);
  assert.equal(store.subscribe, subscribe);
  assert.equal(store.getSnapshot, getSnapshot);
  const snapshot = getSnapshot();
  assert.equal(getSnapshot(), snapshot);
  offRemount();
  store.dispose();
});

test('transport and malformed states fail safely without publishing partial data', async () => {
  const server = backend();
  let response;
  const store = createTermsStore('session', (...args) =>
    response ? response(...args) : server.request(...args),
  );
  await store.load();
  const before = store.getSnapshot().data;
  const patchTerm = (patch) => ({
    ...before,
    all: [{ ...before.all[0], ...patch }],
  });
  for (const patch of [
    emptyState(),
    { ...before, revision: 1.5 },
    { ...before, revision: Number.MAX_SAFE_INTEGER + 1 },
    patchTerm({ order: 0.5 }),
    patchTerm({ order: -1 }),
    patchTerm({ version: Infinity }),
  ]) {
    response = async () => ({ ok: true, state: patch });
    assert.equal(await store.load(), false);
    assert.equal(store.getSnapshot().data, before);
    assert.equal(store.getSnapshot().error.code, 'invalid');
  }
  response = async () => {
    throw Error('network');
  };
  assert.equal(await store.load(), false);
  assert.equal(await store.mutate('delete', { id: before.session.terms[0].id }), false);
  assert.equal(store.getSnapshot().data, before);
  assert.equal(store.getSnapshot().error.code, 'transport');
  assert.equal(store.getSnapshot().busy, false);
  assert.equal(store.getSnapshot().loading, false);
  store.dispose();
});

test('optimistic delete rolls back failed writes, preserves undo on failure, and expires after eight seconds', async () => {
  const server = backend(),
    timer = clock();
  let fail = false,
    pending;
  server.change('create', { name: 'B' });
  const store = createTermsStore(
    'session',
    (...args) =>
      pending ? pending.promise : fail ? Promise.reject(Error('offline')) : server.request(...args),
    timer,
  );
  await store.load();
  const first = store.getSnapshot().data.session.terms[0];
  assert.equal(await store.mutate('delete', { id: first.id }), true);
  const undo = store.getSnapshot().undo,
    before = store.getSnapshot().data;
  pending = deferred();
  const deletion = store.mutate('delete', { id: before.session.terms[0].id });
  assert.equal(store.getSnapshot().data.session.terms.length, 0);
  assert.equal(await store.mutate('clear'), false);
  pending.resolve({ ok: false, code: 'failed' });
  await deletion;
  pending = null;
  assert.equal(store.getSnapshot().data, before);
  assert.equal(store.getSnapshot().undo, undo);
  fail = true;
  assert.equal(await store.mutate('restore', undo), false);
  assert.equal(store.getSnapshot().undo, undo);
  assert.equal(await store.mutate('deleteMany', { ids: [before.session.terms[0].id] }), false);
  assert.equal(store.getSnapshot().undo, undo);
  timer.advance(7999);
  assert.equal(store.getSnapshot().undo, undo);
  timer.advance(1);
  assert.equal(store.getSnapshot().undo, null);
  fail = false;
  assert.equal(await store.mutate('delete', { id: before.session.terms[0].id }), true);
  assert.ok(store.getSnapshot().undo);
  assert.equal(await store.mutate('deleteMany', { ids: [first.id] }), false);
  // A successful batch clears the prior single-delete undo.
  server.change('create', { name: 'C' });
  await store.load();
  assert.equal(await store.mutate('deleteMany', { ids: [server.state.terms[0].id] }), true);
  assert.equal(store.getSnapshot().undo, null);
  store.dispose();
  assert.equal(timer.size, 0);
});

test('disposed writes never publish late results', async () => {
  const server = backend(),
    pending = deferred();
  let writing = false;
  const store = createTermsStore('session', (...args) =>
    writing ? pending.promise : server.request(...args),
  );
  await store.load();
  writing = true;
  const mutation = store.mutate('clear');
  store.dispose();
  const snapshot = store.getSnapshot();
  pending.resolve({ ok: true, state: sessionWire({ revision: 2, expanded: false, terms: [] }) });
  assert.equal(await mutation, false);
  assert.equal(store.getSnapshot(), snapshot);
});

test('registry expires inactive entries including never-subscribed entries and supports StrictMode resubscribe', async () => {
  const server = backend(),
    timer = clock();
  let gets = 0;
  const registry = createTermsRegistry(
    (...args) => {
      gets++;
      return server.request(...args);
    },
    { ...timer, idleTTL: 60 },
  );
  const store = registry.forSession('A');
  let off = store.subscribe(() => {});
  await store.load();
  off();
  timer.advance(30);
  off = store.subscribe(() => {});
  await store.load();
  timer.advance(100);
  assert.equal(registry.forSession('A'), store);
  assert.equal(registry.size, 1);
  assert.equal(gets, 2);
  registry.forSession('unused');
  timer.advance(60);
  assert.equal(registry.size, 1);
  off();
  timer.advance(60);
  assert.equal(registry.size, 0);
  assert.notEqual(registry.forSession('A'), store);
  registry.dispose();
  assert.equal(timer.size, 0);
});

test('registry defers TTL eviction for pending loads and writes, resubscribe preserves the write', async () => {
  const server = backend(),
    timer = clock();
  let blocked = deferred(),
    block = true;
  const registry = createTermsRegistry(
    (...args) => (block ? blocked.promise : server.request(...args)),
    { ...timer, idleTTL: 60 },
  );
  const store = registry.forSession('A');
  let off = store.subscribe(() => {});
  const loading = store.load();
  off();
  timer.advance(60);
  assert.equal(registry.size, 1);
  off = store.subscribe(() => {});
  blocked.resolve({ ok: true, state: sessionWire(server.state) });
  await loading;
  block = true;
  blocked = deferred();
  const writing = store.mutate('clear');
  off();
  timer.advance(100);
  assert.equal(registry.size, 1);
  off = store.subscribe(() => {});
  assert.equal(registry.forSession('A'), store);
  blocked.resolve({ ok: true, state: sessionWire({ revision: 2, expanded: false, terms: [] }) });
  assert.equal(await writing, true);
  await store.load();
  assert.equal(store.getSnapshot().data.session.terms.length, 0);
  off();
  timer.advance(60);
  assert.equal(registry.size, 0);
  block = false;
  registry.dispose();
});

test('first subscription during a write queues one refresh shared with foreground loads', async () => {
  const server = backend(),
    write = deferred();
  let gets = 0;
  const store = createTermsStore('session', (...args) => {
    if (args[1] !== 'get') return write.promise;
    gets++;
    return server.request(...args);
  });
  await store.load();
  const mutation = store.mutate('create', { name: 'B' });
  server.change('create', { name: 'B' });
  const response = structuredClone(server.state);
  const off = store.subscribe(() => {});
  const first = store.load();
  assert.equal(store.load(), first);
  assert.equal(gets, 1);
  write.resolve({ ok: true, state: sessionWire(response) });
  server.change('create', { name: 'C' });
  assert.equal(await mutation, true);
  assert.equal(await first, true);
  assert.equal(gets, 2);
  assert.equal(store.getSnapshot().data.revision, 3);
  assert.deepEqual(
    store.getSnapshot().data.session.terms.map((term) => term.name),
    ['A', 'B', 'C'],
  );
  off();
  store.dispose();
});

test('internal conflict refresh bypasses the external write queue without deadlock', async () => {
  const server = backend(),
    write = deferred(),
    internalRead = deferred();
  let gets = 0;
  const store = createTermsStore('session', (...args) => {
    if (args[1] !== 'get') return write.promise;
    gets++;
    return gets === 2 ? internalRead.promise : server.request(...args);
  });
  await store.load();
  const term = store.getSnapshot().data.session.terms[0];
  store.openEditor({ term });
  const mutation = store.mutate('update', {
    id: term.id,
    name: term.name,
    note: 'draft',
    expectedVersion: term.version,
  });
  const queued = store.load();
  write.resolve({ ok: false, code: 'conflict' });
  await tick();
  assert.equal(gets, 2);
  assert.equal(store.load(), queued);
  server.change('create', { name: 'B' });
  internalRead.resolve({ ok: true, state: sessionWire(server.state) });
  server.change('create', { name: 'C' });
  assert.equal(await mutation, false);
  assert.equal(await queued, true);
  assert.equal(gets, 3);
  assert.equal(store.getSnapshot().data.revision, 3);
  assert.equal(store.getSnapshot().error.code, 'conflict');
  assert.equal(store.getSnapshot().editorRequest.term, term);
  store.dispose();
});

test('dispose resolves queued refresh waiters false without waiting for a late write', async () => {
  const server = backend(),
    write = deferred();
  let gets = 0;
  const store = createTermsStore('session', (...args) => {
    if (args[1] !== 'get') return write.promise;
    gets++;
    return server.request(...args);
  });
  await store.load();
  const mutation = store.mutate('clear');
  const queued = store.load();
  store.dispose();
  assert.equal(await queued, false);
  write.resolve({ ok: true, state: sessionWire({ revision: 2, expanded: false, terms: [] }) });
  assert.equal(await mutation, false);
  assert.equal(gets, 1);
});

test('expired registry entries keep a queued refresh alive until the read settles', async () => {
  const server = backend(),
    timer = clock(),
    write = deferred(),
    refresh = deferred();
  let gets = 0;
  const registry = createTermsRegistry(
    (...args) => {
      if (args[1] !== 'get') return write.promise;
      gets++;
      return gets === 1 ? server.request(...args) : refresh.promise;
    },
    { ...timer, idleTTL: 60 },
  );
  const store = registry.forSession('A');
  await store.load();
  const mutation = store.mutate('clear');
  const queued = store.load();
  timer.advance(100);
  write.resolve({ ok: true, state: sessionWire({ revision: 2, expanded: false, terms: [] }) });
  assert.equal(await mutation, true);
  assert.equal(registry.size, 1);
  refresh.resolve({ ok: true, state: sessionWire({ revision: 3, expanded: true, terms: [] }) });
  assert.equal(await queued, true);
  assert.equal(store.getSnapshot().data.revision, 3);
  assert.equal(registry.size, 0);
  registry.dispose();
  assert.equal(timer.size, 0);
});

test('registry disposal waits for pending writes to settle and refreshActive only loads active stores', async () => {
  const server = backend(),
    timer = clock(),
    pending = deferred();
  let block = false,
    gets = 0;
  const registry = createTermsRegistry((...args) => {
    if (args[1] === 'get') gets++;
    return block ? pending.promise : server.request(...args);
  }, timer);
  registry.forSession('unused');
  const store = registry.forSession('A');
  store.subscribe(() => {});
  await store.load();
  await registry.refreshActive();
  assert.equal(gets, 2);
  block = true;
  const mutation = store.mutate('clear');
  registry.dispose();
  assert.equal(registry.size, 1);
  assert.throws(() => registry.forSession('new'), /disposed/);
  pending.resolve({ ok: true, state: sessionWire({ revision: 2, expanded: false, terms: [] }) });
  assert.equal(await mutation, true);
  assert.equal(registry.size, 0);
  assert.equal(timer.size, 0);
});

test('scoped wire snapshot derives groups, effective and layer lists from all', async () => {
  const wire = {
    revision: 7,
    expanded: true,
    permission: 'ask',
    projectId: 'ws-1',
    all: [
      {
        id: 's1',
        name: '白框',
        note: '会话',
        color: '#123456',
        version: 2,
        order: 0,
        scope: 'session',
        shadowedBy: null,
      },
      {
        id: 'p1',
        name: '白框',
        note: '项目',
        color: null,
        version: 1,
        order: 0,
        scope: 'project',
        shadowedBy: 'session',
      },
      {
        id: 'p2',
        name: '长条',
        note: '项目二',
        color: null,
        version: 1,
        order: 1,
        scope: 'project',
        shadowedBy: null,
      },
      {
        id: 'g1',
        name: '列表条',
        note: '全局',
        color: null,
        version: 1,
        order: 0,
        scope: 'global',
        shadowedBy: null,
      },
      {
        id: 'g2',
        name: '白框',
        note: '全局被盖',
        color: null,
        version: 1,
        order: 1,
        scope: 'global',
        shadowedBy: 'session',
      },
    ],
    session: { revision: 3 },
    project: { revision: 2 },
    global: { revision: 2 },
    pendingApprovals: [],
  };
  const store = createTermsStore('session', async () => ({
    ok: true,
    state: structuredClone(wire),
  }));
  await store.load();
  const data = store.getSnapshot().data;
  assert.deepEqual(
    data.groups.session.map((term) => term.name),
    ['白框'],
  );
  assert.deepEqual(
    data.groups.project.map((term) => term.name),
    ['长条'],
  );
  assert.deepEqual(
    data.groups.global.map((term) => term.name),
    ['列表条'],
  );
  assert.deepEqual(
    data.effective.map((term) => term.name),
    ['白框', '长条', '列表条'],
  );
  assert.deepEqual(
    data.session.terms.map((term) => [term.name, term.id]),
    [['白框', 's1']],
  );
  assert.deepEqual(
    data.project.terms.map((term) => term.name),
    ['白框', '长条'],
  );
  assert.deepEqual(
    data.global.terms.map((term) => term.name),
    ['列表条', '白框'],
  );
  assert.equal(data.session.revision, 3);
  assert.equal(data.project.revision, 2);
  assert.equal(data.global.revision, 2);
  assert.equal(data.session.terms[0].scope, undefined);
  store.dispose();
});

test('poll probes the revision, backs off while unchanged and reloads on change', async () => {
  const server = backend();
  const calls = [];
  const store = createTermsStore('session', (sessionId, action, payload) => {
    calls.push(action);
    return server.request(sessionId, action, payload);
  });
  const originalNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    await store.load();
    assert.deepEqual(calls, ['get']);
    const revision = store.getSnapshot().data.revision;

    // The first twenty unchanged probes keep the base cadence.
    for (let index = 0; index < 20; index += 1) {
      now += 3000;
      assert.equal(await store.poll(), true);
    }
    assert.equal(calls.filter((action) => action === 'probe').length, 20);
    assert.equal(calls.filter((action) => action === 'get').length, 1);

    // Past twenty quiet probes the store waits ten seconds between probes.
    now += 3000;
    assert.equal(await store.poll(), false);
    now += 7000;
    assert.equal(await store.poll(), true);

    // A changed revision pulls the full snapshot once and resets the cadence.
    server.change('create', { name: 'Later' });
    now += 10_000;
    assert.equal(await store.poll(), true);
    assert.equal(calls.at(-1), 'get');
    assert.notEqual(store.getSnapshot().data.revision, revision);

    // A forced probe ignores the backoff window.
    calls.length = 0;
    assert.equal(await store.poll(true), true);
    assert.deepEqual(calls, ['probe']);
  } finally {
    Date.now = originalNow;
    store.dispose();
  }
});

test('poll detects approval changes even at equal revision and card count', async () => {
  let approvalIds = [];
  let loads = 0;
  const store = createTermsStore('test', async (_, action) => {
    if (action === 'probe') return { ok: true, revision: 0, projectId: null, approvalIds };
    loads++;
    return {
      ok: true,
      state: {
        ...sessionWire(emptyState()),
        pendingApprovals: approvalIds.map((approvalId) => ({ approvalId })),
      },
    };
  });
  await store.load();
  for (const ids of [['a'], ['b'], ['b'], []]) {
    approvalIds = ids;
    await store.poll(true);
    assert.deepEqual(
      store.getSnapshot().data.pendingApprovals.map((card) => card.approvalId),
      ids,
    );
  }
  assert.equal(loads, 4);
  store.dispose();
});
