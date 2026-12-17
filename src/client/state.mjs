import { validData, normalized } from '../snapshot.mjs';

function acceptableRevision(previous, next) {
  if (!previous) return true;
  if (previous.projectId !== next.projectId) return true;
  return next.revision >= previous.revision;
}

const errorOf = (result) => ({ code: result?.ok === false ? result.code : 'invalid' });

const internals = new WeakMap();

/** Apply a delete locally so the chip or row disappears before the write lands. */
function withoutTerm(data, scope, id) {
  return normalized({
    ...data,
    all: data.all.filter((term) => term.scope !== scope || term.id !== id),
  });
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
    if (
      patch.data &&
      snapshot.undo?.scope === 'project' &&
      patch.data.projectId !== snapshot.data.projectId
    ) {
      cancel(undoTimer);
      undoTimer = undefined;
      patch.undo = null;
    }
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  function accepts(result, previous) {
    return (
      result?.ok === true &&
      validData(result.state) &&
      Array.isArray(result.state.pendingApprovals) &&
      acceptableRevision(previous, result.state)
    );
  }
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
        if (accepts(result, snapshot.data)) {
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
     * Probe the library and approval queue. Any change pulls the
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
          if (
            result?.ok !== true ||
            !Number.isSafeInteger(result.revision) ||
            !Array.isArray(result.approvalIds)
          ) {
            nextProbeAt = Date.now() + PROBE_BASE;
            return false;
          }
          if (
            result.projectId !== snapshot.data.projectId ||
            result.revision !== snapshot.data.revision ||
            result.approvalIds.length !== snapshot.data.pendingApprovals.length ||
            result.approvalIds.some(
              (id, index) => id !== snapshot.data.pendingApprovals[index].approvalId,
            )
          ) {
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
      if (action === 'restore' && scope === 'project' && payload.projectId !== previous.projectId)
        return false;
      const library = previous[scope];
      if (!library) return false;
      const expectedRevision = library.revision;
      writing = true;
      const optimistic =
        action === 'delete' ? { data: withoutTerm(previous, scope, payload.id) } : {};
      publish({ busy: true, error: null, ...optimistic });
      lifecycle();
      try {
        const result = await call(action, {
          ...payload,
          scope,
          expectedRevision,
          ...(scope === 'project' || payload.targetScope === 'project' || action === 'setPermission'
            ? { expectedProjectId: previous.projectId }
            : {}),
        });
        if (!alive) return false;
        if (accepts(result, previous)) {
          publish({ data: normalized(result.state), error: null });
          if (action === 'delete') {
            const index = library.terms.findIndex((term) => term.id === payload.id);
            if (index >= 0) {
              cancel(undoTimer);
              publish({
                undo: {
                  scope,
                  term: library.terms[index],
                  index,
                  ...(scope === 'project' ? { projectId: previous.projectId } : {}),
                },
              });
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
      if (accepts(result, snapshot.data)) publish({ data: normalized(result.state) });
      else {
        publish({ error: errorOf(result) });
        await load(false, true, true);
        return false;
      }
      return true;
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
