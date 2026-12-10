import { isTermColor } from '../color.mjs';

const SCOPES = ['session', 'project', 'global'];
const PERMISSIONS = ['deny', 'ask', 'allow'];

function validTerms(terms) {
  if (!Array.isArray(terms)) return false;
  const ids = new Set();
  const names = new Set();
  return terms.every((term) => {
    if (
      !term ||
      typeof term.id !== 'string' ||
      !term.id ||
      typeof term.name !== 'string' ||
      !term.name.trim() ||
      term.name !== term.name.trim() ||
      typeof term.note !== 'string' ||
      (term.color != null && !isTermColor(term.color)) ||
      !Number.isSafeInteger(term.version) ||
      term.version < 1 ||
      !Number.isSafeInteger(term.order) ||
      term.order < 0 ||
      ids.has(term.id) ||
      names.has(term.name)
    )
      return false;
    ids.add(term.id);
    names.add(term.name);
    return true;
  });
}

function validData(data) {
  if (!data || !Number.isSafeInteger(data.revision) || data.revision < 0) return false;
  // A legacy snapshot carries only one library; v0.3 hosts send the scoped
  // shape. Both are accepted so the client can read either generation.
  if (!data.session) {
    return typeof data.expanded === 'boolean' && validTerms(data.terms);
  }
  if (
    typeof data.expanded !== 'boolean' ||
    !PERMISSIONS.includes(data.permission) ||
    !validTerms(data.terms) ||
    !validTerms(data.session?.terms) ||
    !validTerms(data.global?.terms) ||
    !(data.project === null || data.project === undefined || validTerms(data.project.terms)) ||
    !Array.isArray(data.effective) ||
    !data.groups ||
    !Array.isArray(data.groups.session) ||
    !Array.isArray(data.groups.project) ||
    !Array.isArray(data.groups.global) ||
    !Array.isArray(data.all)
  )
    return false;
  const terms = [...data.session.terms, ...data.global.terms, ...(data.project?.terms ?? [])];
  return terms.every((term) => Number.isSafeInteger(term.order));
}

const sorted = (terms) =>
  [...(terms ?? [])].sort((a, b) => a.order - b.order).map((term) => ({ ...term }));

/**
 * Normalize one aggregate snapshot: every term list arrives sorted, and the
 * effective/group/all views are recomputed when the host omits them.
 */
function normalized(state) {
  if (!state.session) {
    // Legacy single-library payload: the whole list is the session layer.
    const terms = sorted(state.terms);
    const effective = terms.map((term) => ({ ...term, scope: 'session', shadowedBy: null }));
    return {
      ...state,
      terms,
      session: { revision: state.revision, terms },
      project: null,
      global: { revision: 0, terms: [] },
      effective,
      groups: { session: effective, project: [], global: [] },
      all: effective,
      permission: state.permission ?? 'deny',
      projectId: null,
      pendingApprovals: Array.isArray(state.pendingApprovals) ? state.pendingApprovals : [],
    };
  }
  const session = { revision: state.session.revision, terms: sorted(state.session.terms) };
  const global = { revision: state.global.revision, terms: sorted(state.global.terms) };
  const project = state.project
    ? { revision: state.project.revision, terms: sorted(state.project.terms) }
    : null;
  return {
    ...state,
    session,
    global,
    project,
    terms: sorted(state.terms ?? state.effective ?? []),
    effective: (state.effective ?? []).map((term) => ({ ...term })),
    groups: {
      session: (state.groups?.session ?? []).map((term) => ({ ...term })),
      project: (state.groups?.project ?? []).map((term) => ({ ...term })),
      global: (state.groups?.global ?? []).map((term) => ({ ...term })),
    },
    all: (state.all ?? []).map((term) => ({ ...term })),
    pendingApprovals: Array.isArray(state.pendingApprovals) ? state.pendingApprovals : [],
  };
}

function acceptableRevision(previous, next) {
  if (!previous) return true;
  if ((previous.projectId ?? null) !== (next.projectId ?? null)) return true;
  return next.revision >= previous.revision;
}

const errorOf = (result) =>
  result?.ok === false
    ? {
        ...(typeof result.error === 'object' && result.error ? result.error : {}),
        code: result.code ?? result.error?.code ?? 'failed',
      }
    : { code: 'invalid' };

const internals = new WeakMap();

/** The library revision a scoped write compares against. */
function revisionOf(data, scope) {
  if (scope === 'global') return data.global?.revision ?? 0;
  if (scope === 'project') return data.project?.revision ?? 0;
  return data.session?.revision ?? data.revision;
}

function libraryOf(data, scope) {
  if (scope === 'global') return data.global;
  if (scope === 'project') return data.project;
  return data.session ?? { revision: data.revision, terms: data.terms };
}

/** Apply a delete locally so the chip or row disappears before the write lands. */
function withoutTerm(data, scope, id) {
  if (!data?.session) {
    return { ...data, terms: (data?.terms ?? []).filter((term) => term.id !== id) };
  }
  const drop = (terms) => (terms ?? []).filter((term) => term.id !== id);
  return {
    ...data,
    terms: drop(data.terms),
    effective: drop(data.effective),
    all: drop(data.all),
    groups: {
      session: drop(data.groups?.session),
      project: drop(data.groups?.project),
      global: drop(data.groups?.global),
    },
    session:
      scope === 'session' ? { ...data.session, terms: drop(data.session.terms) } : data.session,
    project:
      scope === 'project' && data.project
        ? { ...data.project, terms: drop(data.project.terms) }
        : data.project,
    global: scope === 'global' ? { ...data.global, terms: drop(data.global.terms) } : data.global,
  };
}

export function createTermsStore(sessionId, request, options = {}) {
  return makeStore(sessionId, request, options, () => {});
}

function makeStore(sessionId, request, options, lifecycle) {
  const schedule = options.setTimeout ?? globalThis.setTimeout;
  const cancel = options.clearTimeout ?? globalThis.clearTimeout;
  let snapshot = {
    data: null,
    loading: false,
    busy: false,
    error: null,
    undo: null,
    editorRequest: null,
  };
  let alive = true,
    pendingLoad = null,
    pendingPoll = null,
    queuedRefresh = null,
    writing = false,
    undoTimer;
  const listeners = new Set();
  const publish = (patch) => {
    if (!alive) return;
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  const call = async (action, payload) => {
    try {
      return await request(sessionId, action, payload);
    } catch {
      return { ok: false, code: 'transport' };
    }
  };
  function load(allowWrite = false, preserveError = false) {
    if (!alive) return Promise.resolve(false);
    if (writing && !allowWrite) {
      if (!queuedRefresh) {
        let resolve;
        const promise = new Promise((done) => {
          resolve = done;
        });
        queuedRefresh = { promise, resolve };
      }
      return queuedRefresh.promise;
    }
    if (pendingLoad) return pendingLoad;
    pendingLoad = Promise.resolve().then(async () => {
      try {
        const result = await call('get', {});
        if (!alive) return false;
        if (
          result?.ok === true &&
          validData(result.state) &&
          acceptableRevision(snapshot.data, result.state)
        ) {
          publish({ data: normalized(result.state), ...(preserveError ? {} : { error: null }) });
          return true;
        }
        if (!preserveError) publish({ error: errorOf(result) });
        return false;
      } finally {
        pendingLoad = null;
        publish({ loading: false });
        lifecycle();
      }
    });
    publish({ loading: true, ...(preserveError ? {} : { error: null }) });
    lifecycle();
    return pendingLoad;
  }
  function clearUndo() {
    cancel(undoTimer);
    undoTimer = undefined;
    publish({ undo: null });
  }
  const store = {
    getSnapshot: () => snapshot,
    active: () => listeners.size > 0,
    subscribe(listener) {
      if (!alive) return () => {};
      const first = listeners.size === 0;
      listeners.add(listener);
      lifecycle();
      if (first) void load();
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        listeners.delete(listener);
        lifecycle();
      };
    },
    load: () => load(),
    poll() {
      if (!alive || writing || pendingLoad || pendingPoll || !snapshot.data)
        return Promise.resolve(false);
      pendingPoll = Promise.resolve().then(async () => {
        try {
          const result = await call('get', {});
          if (!alive || writing || !snapshot.data) return false;
          if (
            result?.ok === true &&
            validData(result.state) &&
            acceptableRevision(snapshot.data, result.state)
          ) {
            const next = normalized(result.state);
            if (JSON.stringify(next) !== JSON.stringify(snapshot.data)) {
              publish({ data: next });
            }
            return true;
          }
          return false;
        } finally {
          pendingPoll = null;
          lifecycle();
        }
      });
      lifecycle();
      return pendingPoll;
    },
    async mutate(action, payload = {}) {
      if (!alive || writing || pendingLoad || !snapshot.data) return false;
      const previous = snapshot.data;
      const scope = payload.scope ?? 'session';
      const expectedRevision = revisionOf(previous, scope);
      writing = true;
      const optimistic =
        action === 'delete' && libraryOf(previous, scope)
          ? { data: withoutTerm(previous, scope, payload.id) }
          : {};
      publish({ busy: true, error: null, ...optimistic });
      lifecycle();
      try {
        const result = await call(action, { ...payload, scope, expectedRevision });
        if (!alive) return false;
        if (
          result?.ok === true &&
          validData(result.state) &&
          acceptableRevision(previous, result.state)
        ) {
          publish({ data: normalized(result.state), error: null });
          if (action === 'delete') {
            const library = libraryOf(previous, scope);
            const index = library?.terms.findIndex((term) => term.id === payload.id) ?? -1;
            if (index >= 0) {
              cancel(undoTimer);
              publish({ undo: { scope, term: library.terms[index], index } });
              undoTimer = schedule(() => {
                undoTimer = undefined;
                publish({ undo: null });
              }, options.undoTTL ?? 8000);
            }
          } else if (['restore', 'clear', 'deleteMany'].includes(action)) clearUndo();
          return true;
        }
        const error = errorOf(result);
        publish({ data: previous, error });
        if (error.code === 'conflict') await load(true, true);
        return false;
      } finally {
        writing = false;
        if (queuedRefresh) {
          const queued = queuedRefresh;
          queuedRefresh = null;
          void load(false, snapshot.error !== null).then(queued.resolve);
        }
        publish({ busy: false });
        lifecycle();
      }
    },
    /** Answer one pending approval card, then publish the refreshed snapshot. */
    async resolveApproval(payload) {
      if (!alive) return false;
      const result = await call('resolveApproval', payload);
      if (!alive) return false;
      if (result?.ok === true && validData(result.state))
        publish({ data: normalized(result.state) });
      else publish({ error: errorOf(result) });
      return result?.ok === true;
    },
    openEditor: (editorRequest) => publish({ editorRequest, error: null }),
    closeEditor: () => publish({ editorRequest: null }),
    setError: (error) => publish({ error }),
    dispose() {
      alive = false;
      queuedRefresh?.resolve(false);
      queuedRefresh = null;
      cancel(undoTimer);
      listeners.clear();
    },
  };
  internals.set(store, {
    pending: () =>
      writing || pendingLoad !== null || pendingPoll !== null || queuedRefresh !== null,
  });
  return store;
}

export function createTermsRegistry(request, options = {}) {
  const entries = new Map();
  const now = options.now ?? Date.now;
  const schedule = options.setTimeout ?? globalThis.setTimeout;
  const cancel = options.clearTimeout ?? globalThis.clearTimeout;
  const idleTTL = options.idleTTL ?? 60000;
  let disposed = false;
  function remove(entry) {
    cancel(entry.timer);
    entry.timer = undefined;
    entry.store.dispose();
    if (entries.get(entry.sessionId) === entry) entries.delete(entry.sessionId);
  }
  function reconcile(entry) {
    cancel(entry.timer);
    entry.timer = undefined;
    if (disposed) {
      if (!internals.get(entry.store).pending()) remove(entry);
      return;
    }
    if (entry.store.active()) {
      entry.idleSince = null;
      return;
    }
    entry.idleSince ??= now();
    const remaining = idleTTL - (now() - entry.idleSince);
    if (remaining <= 0) {
      if (!internals.get(entry.store).pending()) remove(entry);
      return;
    }
    entry.timer = schedule(() => {
      entry.timer = undefined;
      reconcile(entry);
    }, remaining);
    entry.timer?.unref?.();
  }
  return {
    forSession(sessionId) {
      if (disposed) throw new Error('Terms registry is disposed');
      let entry = entries.get(sessionId);
      if (!entry) {
        entry = { sessionId, idleSince: now(), timer: undefined, store: null };
        entry.store = makeStore(sessionId, request, options, () => reconcile(entry));
        entries.set(sessionId, entry);
        reconcile(entry);
      }
      return entry.store;
    },
    refreshActive() {
      if (disposed) return Promise.resolve([]);
      return Promise.all(
        [...entries.values()]
          .filter((entry) => entry.store.active())
          .map((entry) => entry.store.load()),
      );
    },
    pollActive() {
      if (disposed) return Promise.resolve([]);
      return Promise.all(
        [...entries.values()]
          .filter((entry) => entry.store.active())
          .map((entry) =>
            entry.store.getSnapshot().data ? entry.store.poll() : entry.store.load(),
          ),
      );
    },
    dispose() {
      disposed = true;
      for (const entry of entries.values()) reconcile(entry);
    },
    get size() {
      return entries.size;
    },
  };
}

export { SCOPES };
