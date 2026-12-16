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
  // A legacy snapshot carries only one library; newer hosts send scoped layers.
  if (!data.session) {
    return typeof data.expanded === 'boolean' && validTerms(data.terms);
  }
  if (
    typeof data.expanded !== 'boolean' ||
    !PERMISSIONS.includes(data.permission) ||
    !Number.isSafeInteger(data.session?.revision) ||
    !Number.isSafeInteger(data.global?.revision) ||
    !(
      data.project === null ||
      data.project === undefined ||
      Number.isSafeInteger(data.project.revision)
    )
  )
    return false;
  // The scoped wire shapes: either the complete list alone, or that list beside
  // the grouped view, without the per-layer term copies the client derives.
  if (data.all !== undefined) {
    return (
      Array.isArray(data.all) &&
      data.all.every((term) => SCOPES.includes(term.scope) && Number.isSafeInteger(term.order)) &&
      (data.groups === undefined ||
        (Array.isArray(data.groups.session) &&
          Array.isArray(data.groups.project) &&
          Array.isArray(data.groups.global) &&
          validTerms(data.groups.session) &&
          validTerms(data.groups.project) &&
          validTerms(data.groups.global)))
    );
  }
  // A host that still ships the full scoped snapshot.
  return (
    validTerms(data.terms) &&
    validTerms(data.session.terms) &&
    validTerms(data.global.terms) &&
    (data.project === null || data.project === undefined || validTerms(data.project.terms)) &&
    Array.isArray(data.effective) &&
    Array.isArray(data.all)
  );
}

const sorted = (terms) =>
  [...(terms ?? [])].sort((a, b) => a.order - b.order).map((term) => ({ ...term }));

const bare = (term) => {
  const { scope, shadowedBy, ...rest } = term;
  return { ...rest };
};

/**
 * Normalize one aggregate snapshot into the client's full shape: every term
 * list arrives sorted, and a trimmed payload re-derives the effective, group and
 * per-layer lists from `groups` and `all`.
 */
export function normalized(state) {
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
  const all = Array.isArray(state.all) ? state.all.map((term) => ({ ...term })) : [];
  // `all` already orders session, project, global and each layer by order; a
  // shadowed entry is exactly one the effective view omits.
  const groups = state.groups
    ? {
        session: (state.groups.session ?? []).map((term) => ({ ...term })),
        project: (state.groups.project ?? []).map((term) => ({ ...term })),
        global: (state.groups.global ?? []).map((term) => ({ ...term })),
      }
    : {
        session: all.filter((term) => term.scope === 'session').map((term) => ({ ...term })),
        project: all
          .filter((term) => term.scope === 'project' && term.shadowedBy === null)
          .map((term) => ({ ...term })),
        global: all
          .filter((term) => term.scope === 'global' && term.shadowedBy === null)
          .map((term) => ({ ...term })),
      };
  const effective = Array.isArray(state.effective)
    ? state.effective.map((term) => ({ ...term }))
    : all.filter((term) => !term.shadowedBy).map((term) => ({ ...term }));
  const layer = (scope, record) => {
    if (Array.isArray(record?.terms))
      return { revision: record.revision, terms: sorted(record.terms) };
    return {
      revision: record?.revision ?? 0,
      terms: sorted(all.filter((term) => term.scope === scope)).map(bare),
    };
  };
  return {
    ...state,
    session: layer('session', state.session),
    project: state.project ? layer('project', state.project) : null,
    global: layer('global', state.global),
    terms: Array.isArray(state.terms) ? sorted(state.terms) : sorted(effective).map(bare),
    effective,
    groups,
    all,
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
    undoTimer,
    probeStreak = 0,
    nextProbeAt = 0;
  /** A quiet conversation probes slowly; any change or focus resets the cadence. */
  const PROBE_BASE = 3000;
  const PROBE_IDLE = 10000;
  const PROBE_SLOW = 30000;
  const PROBE_IDLE_AFTER = 20;
  const PROBE_SLOW_AFTER = 80;
  const probeDelay = (streak) =>
    streak >= PROBE_SLOW_AFTER ? PROBE_SLOW : streak >= PROBE_IDLE_AFTER ? PROBE_IDLE : PROBE_BASE;
  function resetProbe() {
    probeStreak = 0;
    nextProbeAt = 0;
  }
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
  function load(allowWrite = false, preserveError = false, silent = false) {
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
          resetProbe();
          publish({ data: normalized(result.state), ...(preserveError ? {} : { error: null }) });
          return true;
        }
        if (!preserveError) publish({ error: errorOf(result) });
        return false;
      } finally {
        pendingLoad = null;
        if (!silent) publish({ loading: false });
        lifecycle();
      }
    });
    if (!silent) publish({ loading: true, ...(preserveError ? {} : { error: null }) });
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
    /**
     * Ask the host for the library revision only. A changed revision pulls the
     * full snapshot; an unchanged one costs one small reply.
     * @param {boolean} [force] - probe now even when the backoff window is open.
     */
    poll(force = false) {
      if (!alive || writing || pendingLoad || pendingPoll || !snapshot.data)
        return Promise.resolve(false);
      pendingPoll = Promise.resolve().then(async () => {
        try {
          if (!force && Date.now() < nextProbeAt) return false;
          const result = await call('probe', {});
          if (!alive || writing || !snapshot.data) return false;
          if (result?.ok !== true || !Number.isSafeInteger(result.revision)) {
            nextProbeAt = Date.now() + PROBE_BASE;
            return false;
          }
          if (result.revision !== snapshot.data.revision) {
            resetProbe();
            return await load(false, true, true);
          }
          probeStreak += 1;
          nextProbeAt = Date.now() + probeDelay(probeStreak);
          return true;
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
    pollActive(force = false) {
      if (disposed) return Promise.resolve([]);
      return Promise.all(
        [...entries.values()]
          .filter((entry) => entry.store.active())
          .map((entry) =>
            entry.store.getSnapshot().data ? entry.store.poll(force) : entry.store.load(),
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
