/**
 * The scoped terms repository.
 *
 * Three libraries share one storage domain: the conversation library, one
 * library per workspace, and one global library. Reads are synchronous from the
 * storage tables; writes are serialized per stored record, and a cross-scope
 * move acquires its two records in a fixed order so two opposing moves cannot
 * deadlock.
 *
 * This module knows nothing about DSH services: the caller supplies four table
 * handles and a context describing which conversation and workspace the call
 * belongs to.
 */

import { emptyLibrary, changeState, recordKey, logicalKeyOf, TermsError } from './terms.mjs';
import { resolveScopedTerms } from './scopes.mjs';
import { isTermColor } from './color.mjs';

export const GLOBAL_KEY = 'global:default';
export const PERMISSION_LEVELS = ['deny', 'ask', 'allow'];
const LAYER_RANK = { globals: 0, projects: 1, sessions: 2, settings: 3 };

function readRecord(table, key, fallback) {
  const record = table.get(recordKey(key));
  return record === undefined ? fallback() : structuredClone(record);
}
function readLibrary(table, key) {
  return readRecord(table, key, emptyLibrary);
}
function readSessionLibrary(sessions, sessionKey) {
  return readRecord(sessions, sessionKey, () => ({ revision: 0, expanded: false, terms: [] }));
}
function readSettings(table, key) {
  return readRecord(table, key, () => ({ revision: 0, agentPermission: 'deny' }));
}
function ordered(terms) {
  return [...terms].sort((a, b) => a.order - b.order);
}
function flatten(entry) {
  return { ...entry.term, scope: entry.scope, shadowedBy: entry.shadowedBy ?? null };
}

/** Build the serialized write queues shared by every call on this repository. */
function createLockSet() {
  const queues = new Map();
  function acquire(id) {
    const preceding = queues.get(id) ?? Promise.resolve();
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const tail = preceding.catch(() => {}).then(() => held);
    queues.set(id, tail);
    return preceding
      .catch(() => {})
      .then(() => () => {
        if (queues.get(id) === tail) queues.delete(id);
        release();
      });
    // The caller awaits the previous holder first; a rejection there must not
    // strand the lock, so it is absorbed above.
  }
  return async function withLocks(ids, run) {
    const unique = [...new Set(ids)].sort(
      (a, b) => LAYER_RANK[a.split(':')[0]] - LAYER_RANK[b.split(':')[0]] || a.localeCompare(b),
    );
    const releases = [];
    try {
      for (const id of unique) releases.push(await acquire(id));
      return await run();
    } finally {
      for (const release of releases) release();
    }
  };
}

/**
 * @param {{
 *   sessions: any, projects: any, globals: any, settings: any,
 * }} tables - the four storage table handles of the terms domain.
 */
export function createScopedTermsRepository({ sessions, projects, globals, settings }) {
  const withLocks = createLockSet();

  const idOf = (name, key) => `${name}:${recordKey(key)}`;

  /** Resolve one scope to its table, logical key and lock id. */
  function targetOf(context, scope, projectId) {
    if (scope === 'global')
      return { scope, table: globals, key: GLOBAL_KEY, id: idOf('globals', GLOBAL_KEY) };
    if (scope === 'project') {
      const id = projectId ?? context.projectId;
      if (!id) throw new TermsError('no-project');
      return {
        scope,
        table: projects,
        key: `project:${id}`,
        projectId: id,
        id: idOf('projects', `project:${id}`),
      };
    }
    if (scope === 'session') {
      if (!context.sessionKey) throw new TermsError('invalid-session');
      return {
        scope,
        table: sessions,
        key: context.sessionKey,
        id: idOf('sessions', context.sessionKey),
      };
    }
    throw new TermsError('unknown-scope');
  }

  function libraryOf(target) {
    if (target.scope === 'session') return readSessionLibrary(sessions, target.key);
    return readLibrary(target.table, target.key);
  }

  function permissionTarget(context, projectId) {
    const id = projectId ?? context.projectId;
    if (id) return { key: `project:${id}`, projectId: id };
    if (!context.sessionKey) throw new TermsError('invalid-session');
    return { key: context.sessionKey, projectId: null };
  }

  function permissionOf(context, projectId) {
    return readSettings(settings, permissionTarget(context, projectId).key);
  }

  /**
   * The snapshot revision only. A client poll asks for this instead of the whole
   * library, so an idle page costs one small record read per tick.
   */
  function revision(context) {
    const session = readSessionLibrary(sessions, context.sessionKey);
    const project = context.projectId
      ? readLibrary(projects, `project:${context.projectId}`)
      : null;
    const global = readLibrary(globals, GLOBAL_KEY);
    const permission = permissionOf(context);
    return session.revision + (project?.revision ?? 0) + global.revision + permission.revision;
  }

  /**
   * Aggregate snapshot consumed by the dock, the manager and the command client.
   *
   * `terms` stays the effective term list for backward compatibility, while
   * `effective`, `groups` and `all` carry the scope metadata v0.3 exposes.
   */
  function snapshot(context) {
    const session = readSessionLibrary(sessions, context.sessionKey);
    const project = context.projectId
      ? readLibrary(projects, `project:${context.projectId}`)
      : null;
    const global = readLibrary(globals, GLOBAL_KEY);
    const permission = permissionOf(context);
    const resolved = resolveScopedTerms({
      sessionTerms: session.terms,
      projectTerms: project?.terms ?? [],
      globalTerms: global.terms,
    });
    return {
      revision: session.revision + (project?.revision ?? 0) + global.revision + permission.revision,
      expanded: session.expanded,
      terms: resolved.effective.map((entry) => ({ ...entry.term })),
      effective: resolved.effective.map(flatten),
      groups: {
        session: resolved.groups.session.map(flatten),
        project: resolved.groups.project.map(flatten),
        global: resolved.groups.global.map(flatten),
      },
      all: resolved.all.map(flatten),
      permission: permission.agentPermission,
      projectId: context.projectId ?? null,
      session: { revision: session.revision, terms: ordered(session.terms) },
      project: project ? { revision: project.revision, terms: ordered(project.terms) } : null,
      global: { revision: global.revision, terms: ordered(global.terms) },
    };
  }

  /** Read one workspace library and its permission for the sidebar. */
  function workspaceSnapshot(projectId) {
    if (!projectId) throw new TermsError('no-project');
    const project = readLibrary(projects, `project:${projectId}`);
    const permission = readSettings(settings, `project:${projectId}`);
    return {
      projectId,
      revision: project.revision + permission.revision,
      project: { revision: project.revision, terms: ordered(project.terms) },
      permission: permission.agentPermission,
    };
  }

  async function writeLibrary(target, next) {
    await target.table.put(recordKey(target.key), next);
  }

  async function mutate(context, scope, payload, action) {
    const target = targetOf(context, scope, payload.projectId);
    if (action === 'setExpanded' && target.scope !== 'session')
      throw new TermsError('unsupported-action');
    return withLocks([target.id], async () => {
      const before = libraryOf(target);
      const after = changeState(before, action, payload);
      if (after !== before) await writeLibrary(target, after);
      return { ok: true, state: snapshot(context) };
    });
  }

  async function createMany(context, scope, payload) {
    const target = targetOf(context, scope, payload.projectId);
    const items = Array.isArray(payload.items) ? payload.items : [payload];
    if (!items.length) throw new TermsError('invalid-request');
    return withLocks([target.id], async () => {
      const before = libraryOf(target);
      let draft = before;
      const created = [];
      const skipped = [];
      for (const item of items) {
        const name = typeof item?.name === 'string' ? item.name.trim() : '';
        if (!name) throw new TermsError('invalid-name');
        if (draft.terms.some((term) => term.name === name)) {
          skipped.push({ name, reason: 'duplicate-name' });
          continue;
        }
        draft = changeState(draft, 'create', {
          name: item.name,
          note: item.note ?? '',
          color: item.color,
        });
        created.push(name);
      }
      if (draft !== before) await writeLibrary(target, draft);
      return {
        ok: true,
        state: snapshot(context),
        created,
        skipped,
      };
    });
  }

  async function moveTerm(context, payload) {
    const fromScope = payload.fromScope ?? payload.scope;
    const toScope = payload.targetScope ?? payload.toScope;
    if (!fromScope || !toScope) throw new TermsError('invalid-request');
    const from = targetOf(context, fromScope, payload.fromProjectId ?? payload.projectId);
    const toId = payload.toProjectId ?? payload.projectId;
    const to = targetOf(context, toScope, toId);
    if (from.id === to.id) throw new TermsError('invalid-move');
    return withLocks([from.id, to.id], async () => {
      const source = libraryOf(from);
      const target = libraryOf(to);
      const term =
        source.terms.find((term) => term.id === payload.id) ??
        (typeof payload.name === 'string'
          ? source.terms.find((term) => term.name === payload.name)
          : undefined);
      if (!term) throw new TermsError('missing-term');
      if (payload.expectedVersion !== undefined && payload.expectedVersion !== term.version)
        throw new TermsError('conflict');
      const name =
        typeof payload.newName === 'string'
          ? payload.newName.trim()
          : typeof payload.name === 'string'
            ? payload.name.trim()
            : term.name;
      if (!name) throw new TermsError('invalid-name');
      if (payload.color !== undefined && payload.color !== null && !isTermColor(payload.color))
        throw new TermsError('invalid-color');
      if (target.terms.some((existing) => existing.name === name))
        throw new TermsError('duplicate-name');
      const moved = {
        id: term.id,
        name,
        note: payload.note ?? term.note,
        color:
          payload.color === undefined
            ? (term.color ?? null)
            : payload.color === null
              ? null
              : payload.color.toLowerCase(),
        version: term.version + 1,
        order: target.terms.length,
      };
      const nextTarget = {
        ...target,
        revision: target.revision + 1,
        terms: [...target.terms, moved],
      };
      const nextSource = {
        ...source,
        revision: source.revision + 1,
        terms: source.terms
          .filter((existing) => existing.id !== term.id)
          .map((existing, order) => ({ ...existing, order })),
      };
      await writeLibrary(to, nextTarget);
      await writeLibrary(from, nextSource);
      return { ok: true, state: snapshot(context), moved: { id: moved.id, scope: to.scope } };
    });
  }

  async function updateTerm(context, scope, payload) {
    const targetScope = payload.targetScope ?? scope;
    const sourceProjectId = payload.projectId ?? context.projectId;
    const targetProjectId = payload.targetProjectId ?? payload.toProjectId ?? payload.projectId;
    const crossProject =
      scope === 'project' &&
      targetScope === 'project' &&
      targetProjectId !== undefined &&
      targetProjectId !== sourceProjectId;
    if (targetScope !== scope || crossProject) {
      return moveTerm(context, {
        ...payload,
        fromScope: scope,
        fromProjectId: payload.projectId,
        toScope: targetScope,
        toProjectId: targetProjectId,
      });
    }
    return mutate(context, scope, payload, 'update');
  }

  async function setPermission(context, payload) {
    if (!PERMISSION_LEVELS.includes(payload.permission)) throw new TermsError('invalid-permission');
    const target = permissionTarget(context, payload.projectId);
    const id = idOf('settings', target.key);
    return withLocks([id], async () => {
      const before = readSettings(settings, target.key);
      if (before.agentPermission === payload.permission)
        return { ok: true, state: snapshot(context) };
      const after = { revision: before.revision + 1, agentPermission: payload.permission };
      await settings.put(recordKey(target.key), after);
      return { ok: true, state: snapshot(context) };
    });
  }

  /**
   * Move the records a Session created before its first user message onto its
   * lineage key. Called once the lineage key is confirmed, so a brand-new
   * conversation does not lose the terms its user typed before sending.
   *
   * Idempotent: once the old record is gone the call does nothing. A rare race
   * where the lineage record already exists merges by name and keeps the
   * lineage record's own entries.
   */
  async function migrateSessionKey(sessionId, lineageKey) {
    const oldKey = `session:${sessionId}`;
    if (oldKey === lineageKey) return false;
    const hasLibrary = sessions.get(recordKey(oldKey)) !== undefined;
    const hasPermission = settings.get(recordKey(oldKey)) !== undefined;
    if (!hasLibrary && !hasPermission) return false;
    return withLocks(
      [
        idOf('sessions', oldKey),
        idOf('sessions', lineageKey),
        idOf('settings', oldKey),
        idOf('settings', lineageKey),
      ],
      async () => {
        if (hasLibrary) {
          const source = readSessionLibrary(sessions, oldKey);
          const existing = sessions.get(recordKey(lineageKey));
          if (existing === undefined) {
            await sessions.put(recordKey(lineageKey), source);
          } else {
            const target = structuredClone(existing);
            const names = new Set(target.terms.map((term) => term.name));
            const appended = source.terms
              .filter((term) => !names.has(term.name))
              .map((term, index) => ({ ...term, order: target.terms.length + index }));
            await sessions.put(recordKey(lineageKey), {
              revision: target.revision + 1,
              expanded: Boolean(target.expanded || source.expanded),
              terms: [...target.terms, ...appended],
            });
          }
          await sessions.delete(recordKey(oldKey));
        }
        if (hasPermission) {
          const source = readSettings(settings, oldKey);
          if (settings.get(recordKey(lineageKey)) === undefined)
            await settings.put(recordKey(lineageKey), source);
          await settings.delete(recordKey(oldKey));
        }
        return true;
      },
    );
  }

  /** Delete project libraries and permissions whose workspace no longer exists. */
  async function pruneProjects(activeWorkspaceIds) {
    if (!(activeWorkspaceIds instanceof Set)) throw new TermsError('invalid-workspace-list');
    const active = new Set([...activeWorkspaceIds].map(String));
    const removed = { projects: [], settings: [] };
    for (const stored of projects.keys()) {
      const logical = logicalKeyOf(stored);
      if (!logical.startsWith('project:')) continue;
      if (active.has(logical.slice('project:'.length))) continue;
      await projects.delete(stored);
      removed.projects.push(logical.slice('project:'.length));
    }
    for (const stored of settings.keys()) {
      const logical = logicalKeyOf(stored);
      if (!logical.startsWith('project:')) continue;
      if (active.has(logical.slice('project:'.length))) continue;
      await settings.delete(stored);
      removed.settings.push(logical.slice('project:'.length));
    }
    return removed;
  }

  /**
   * Delete conversation libraries whose lineage has no live Session.
   * The caller supplies the set of logical keys still backed by a live Session,
   * computed by enumerating Sessions and resolving their lineage key.
   */
  async function pruneSessions(activeSessionKeys) {
    if (!(activeSessionKeys instanceof Set)) throw new TermsError('invalid-session-list');
    const removed = [];
    for (const stored of sessions.keys()) {
      const logical = logicalKeyOf(stored);
      if (activeSessionKeys.has(logical)) continue;
      await sessions.delete(stored);
      removed.push(logical);
    }
    return removed;
  }

  /**
   * Delete only pre-first-message records whose Session no longer exists.
   *
   * A lineage library is deliberately left alone: the host has no permanent
   * Session deletion, and the `session/disposed` event also fires on process
   * shutdown, so a lineage reference count cannot be trusted. `session:<id>`
   * records, in contrast, are provably orphaned once their id is absent from
   * both the live and the persisted Session sets.
   */
  async function pruneSessionFallbacks(activeSessionIds) {
    if (!(activeSessionIds instanceof Set)) throw new TermsError('invalid-session-list');
    const removed = [];
    for (const stored of sessions.keys()) {
      const logical = logicalKeyOf(stored);
      if (!logical.startsWith('session:')) continue;
      if (activeSessionIds.has(logical.slice('session:'.length))) continue;
      await sessions.delete(stored);
      removed.push(logical);
    }
    return removed;
  }

  async function call(context, action, payload = {}) {
    switch (action) {
      case 'get':
        return { ok: true, state: snapshot(context) };
      case 'getWorkspace':
        return { ok: true, state: workspaceSnapshot(payload.projectId ?? context.projectId) };
      case 'create':
        return mutate(context, payload.scope ?? 'session', payload, 'create');
      case 'createMany':
        return createMany(context, payload.scope ?? 'session', payload);
      case 'update':
        return updateTerm(context, payload.scope ?? 'session', payload);
      case 'delete':
      case 'deleteMany':
      case 'restore':
      case 'clear':
      case 'reorder':
        return mutate(context, payload.scope ?? 'session', payload, action);
      case 'move':
        return moveTerm(context, payload);
      case 'setExpanded':
        return mutate(context, 'session', payload, 'setExpanded');
      case 'setPermission':
        return setPermission(context, payload);
      default:
        throw new TermsError('unknown-action');
    }
  }

  return {
    call,
    revision,
    snapshot,
    workspaceSnapshot,
    permissionOf,
    targetOf,
    libraryOf,
    pruneProjects,
    pruneSessions,
    pruneSessionFallbacks,
    migrateSessionKey,
    readSettings,
  };
}
