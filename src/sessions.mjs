import { createTermsIdentity, selectFirstUserMessage } from './identity.mjs';
/**
 * Read the earliest user-authored message of one Session through the session
 * query service. A fork copies that message verbatim, so it identifies the
 * conversation lineage the Session belongs to.
 */
async function readFirstUserMessage(ctx, sessionId) {
  const query = ctx.get('sessionQuery');
  if (query === undefined) return undefined;
  const observation = await query.observeSession(sessionId, { projectionMode: 'none' });
  try {
    return selectFirstUserMessage(observation.events);
  } finally {
    observation[Symbol.dispose]?.();
  }
}

export function createSessions(ctx, repository) {
  const identity = createTermsIdentity({
    firstUserMessage: (sessionId) => readFirstUserMessage(ctx, sessionId),
  });

  const migrated = new Set();
  let workspaceListSeen = false;
  let sessionsPruned = false;

  const registryOf = () => ctx.get('workspaceRegistry');

  function listWorkspaceEntities() {
    const registry = registryOf();
    if (!registry?.list) return [];
    try {
      return registry.list();
    } catch {
      return [];
    }
  }

  function projectIdOf(sessionId) {
    for (const workspace of listWorkspaceEntities()) {
      const ids = workspace.sessionIds ?? [];
      if (ids.some((id) => String(id) === sessionId)) return String(workspace.id);
    }
    return null;
  }

  /**
   * Resolve and cache which library a Session reads. A lineage key is only
   * trusted after the identity resolver confirms it; the pre-message record is
   * migrated to that key exactly once.
   */
  async function contextFor(sessionId) {
    const key = await identity.keyFor(sessionId);
    if (key.startsWith('lineage:') && !migrated.has(sessionId)) {
      try {
        await repository.migrateSessionKey(sessionId, key);
        migrated.add(sessionId);
      } catch {
        // Keep the migration pending so the next context lookup retries it.
      }
    }
    return { sessionKey: key, projectId: projectIdOf(sessionId) };
  }

  function cachedContext(sessionId) {
    const key = identity.cachedKeyOf(sessionId) ?? `session:${sessionId}`;
    return { sessionKey: key, projectId: projectIdOf(sessionId) };
  }

  /**
   * Workspace cleanup runs only after a complete workspace listing succeeded.
   * An empty listing is trusted only once a non-empty one has been observed in
   * this process, so a registry that is still booting cannot wipe libraries.
   */
  async function maintainWorkspaces() {
    const registry = registryOf();
    if (!registry?.list) return;
    let entities;
    try {
      entities = registry.list();
    } catch {
      return;
    }
    if (!Array.isArray(entities)) return;
    if (entities.length > 0) workspaceListSeen = true;
    else if (!workspaceListSeen) return;
    try {
      await repository.pruneProjects(new Set(entities.map((workspace) => String(workspace.id))));
    } catch {
      // Cleanup is best effort; a failure must never surface to the caller.
    }
  }

  /**
   * Conversation cleanup is limited to provably orphaned pre-message records.
   *
   * The host has no permanent Session deletion, and `session/disposed` also
   * fires on process shutdown, so it cannot drive a lineage reference count.
   * Lineage libraries are therefore retained; only `session:<id>` records whose
   * id is absent from both the live and the persisted Session sets are removed.
   */
  async function maintainSessions() {
    if (sessionsPruned) return;
    const persistence = ctx.get('sessionPersistence');
    if (!persistence?.list) return;
    sessionsPruned = true;
    try {
      const stored = await persistence.list();
      const live = ctx.get('sessions')?.list?.() ?? [];
      const ids = new Set([...stored, ...live].map((session) => String(session.id)));
      if (ids.size === 0) {
        sessionsPruned = false;
        return;
      }
      await repository.pruneSessionFallbacks(ids);
    } catch {
      // Retry on the next full read if persistence was not ready at startup.
      sessionsPruned = false;
    }
  }

  void maintainWorkspaces();
  void maintainSessions();
  // A workspace removal is a durable delete of one `workspaces` record. Reacting
  // to the storage event reaches it without the Remote access filter that
  // `workspaceController.follow()` applies.
  ctx.on('domain/changed', (change) => {
    if (change?.domain !== 'workspace' || change?.table !== 'workspaces') return;
    if (change.operation !== 'deleted') return;
    void maintainWorkspaces();
  });

  function forget(sessionId) {
    identity.forget(sessionId);
    migrated.delete(sessionId);
  }
  return {
    contextFor,
    cachedContext,
    listWorkspaceEntities,
    maintainSessions,
    maintainWorkspaces,
    forget,
    warm: identity.warm,
    hasMigrated: (id) => migrated.has(id),
  };
}
