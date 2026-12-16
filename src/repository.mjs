/**
 * The scoped terms repository.
 *
 * Three libraries share one storage domain: the conversation library, one
 * library per workspace, and one global library. Reads are synchronous from the
 * storage tables; writes are serialized per stored record, and a cross-scope
 * move acquires its two records in a fixed order so two opposing moves cannot
 * deadlock.
 *
 * This module knows nothing about DSH services: the caller supplies the table
 * handles and a context describing which conversation and workspace the call
 * belongs to.
 */

import { createMoveJournal } from './move-journal.mjs';
import {
  createTerm,
  nameOf,
  noteOf,
  colorOf,
  requireTerm,
  checkDuplicate,
  emptyState,
  emptyLibrary,
  changeState,
  recordKey,
  TermsError,
} from './terms.mjs';
import { createMaintenance } from './maintenance.mjs';
import { PERMISSION_LEVELS } from './snapshot.mjs';
import { resolveScopedTerms } from './scopes.mjs';

export const GLOBAL_KEY = 'global:default';

const LAYER_RANK = { globals: 0, projects: 1, sessions: 2, settings: 3 };

function readSettings(table, key) {
  return structuredClone(table.get(recordKey(key)) ?? { revision: 0, agentPermission: 'deny' });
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
 *   sessions: any, projects: any, globals: any, settings: any, moves:any,
 * }} tables - the storage table handles of the terms domain.
 */
export function createScopedTermsRepository({ sessions, projects, globals, settings, moves }) {
  const withLocks = createLockSet();
  const { recoverMoves, commitMove } = createMoveJournal(moves, { sessions, projects, globals });
  // Logical keys include the library scope. Hide both halves of a move until it settles.
  const moving = new Map();
  function visibleRecord(table, key) {
    return moving.get(key) ?? table.get(recordKey(key));
  }
  function readRecord(table, key, fallback) {
    const record = visibleRecord(table, key);
    return record === undefined ? fallback() : structuredClone(record);
  }
  function readLibrary(table, key) {
    return readRecord(table, key, emptyLibrary);
  }
  function readSessionLibrary(sessions, sessionKey) {
    return readRecord(sessions, sessionKey, emptyState);
  }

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

  function revision(context) {
    const session = visibleRecord(sessions, context.sessionKey);
    const project = context.projectId && visibleRecord(projects, 'project:' + context.projectId);
    const global = visibleRecord(globals, GLOBAL_KEY);
    return (
      (session?.revision ?? 0) +
      (project?.revision ?? 0) +
      (global?.revision ?? 0) +
      permissionOf(context).revision
    );
  }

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
      effective: resolved.effective.map(flatten),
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

  // Agent writes must still be authorized when they reach the front of the queue.
  function withWriteLocks(context, ids, run) {
    if (!context.checkPermission) return withLocks(ids, run);
    const settingsId = idOf('settings', permissionTarget(context).key);
    return withLocks([...ids, settingsId], () => {
      context.checkPermission(permissionOf(context));
      return run();
    });
  }

  async function writeLibrary(target, next) {
    await target.table.put(recordKey(target.key), next);
  }

  async function mutate(context, scope, payload, action) {
    const target = targetOf(context, scope, payload.projectId);
    if (action === 'setExpanded' && target.scope !== 'session')
      throw new TermsError('unsupported-action');
    return withWriteLocks(context, [target.id], async () => {
      const before = libraryOf(target);
      const after = changeState(before, action, payload);
      if (after !== before) await writeLibrary(target, after);
      return { ok: true, state: snapshot(context) };
    });
  }

  async function createMany(context, scope, payload) {
    const target = targetOf(context, scope, payload.projectId);
    const { items } = payload;
    if (!Array.isArray(items) || !items.length) throw new TermsError('invalid-request');
    return withWriteLocks(context, [target.id], async () => {
      const draft = libraryOf(target);
      const names = new Set(draft.terms.map((term) => term.name));
      const created = [];
      const skipped = [];
      for (const item of items) {
        const name = nameOf(item?.name);
        if (names.has(name)) {
          skipped.push({ name, reason: 'duplicate-name' });
          continue;
        }
        draft.terms.push(createTerm(name, item, draft.terms.length));
        names.add(name);
        created.push(name);
      }
      if (created.length) {
        draft.revision += created.length;
        await writeLibrary(target, draft);
      }
      return {
        ok: true,
        state: snapshot(context),
        created,
        skipped,
      };
    });
  }

  async function moveTerm(context, payload) {
    const { scope, projectId, targetScope, targetProjectId } = payload;
    const from = targetOf(context, scope, projectId);
    const to = targetOf(context, targetScope, targetProjectId);
    if (from.id === to.id) throw new TermsError('invalid-move');
    return withWriteLocks(context, [from.id, to.id], async () => {
      const source = libraryOf(from);
      const target = libraryOf(to);
      const term = requireTerm(source, payload.id, payload.expectedVersion);
      const name = nameOf(payload.name === undefined ? term.name : payload.name);
      checkDuplicate(target, name);
      if (target.terms.some((existing) => existing.id === term.id))
        throw new TermsError('duplicate-id');
      const moved = {
        id: term.id,
        name,
        note: noteOf(payload.note === undefined ? term.note : payload.note),
        color: colorOf(payload.color === undefined ? term.color : payload.color),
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
      const intent = {
        from: from.id,
        to: to.id,
        termId: term.id,
        sourceRevision: source.revision,
        targetRevision: target.revision,
        existed: to.table.get(recordKey(to.key)) !== undefined,
      };
      moving.set(from.key, source);
      moving.set(to.key, target);
      try {
        await commitMove(intent, async () => {
          await writeLibrary(to, nextTarget);
          await writeLibrary(from, nextSource);
        });
      } finally {
        moving.delete(from.key);
        moving.delete(to.key);
      }
      return { ok: true, state: snapshot(context), moved: { id: moved.id, scope: to.scope } };
    });
  }

  async function updateTerm(context, scope, payload) {
    const { targetScope = scope, targetProjectId } = payload;
    const crossProject =
      scope === 'project' &&
      targetProjectId !== undefined &&
      targetProjectId !== (payload.projectId ?? context.projectId);
    if (targetScope !== scope || crossProject)
      return moveTerm(context, { ...payload, scope, targetScope });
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
    recoverMoves,
    revision,
    snapshot,
    workspaceSnapshot,
    permissionOf,
    ...createMaintenance({ sessions, projects, settings, withLocks, idOf }),
  };
}
