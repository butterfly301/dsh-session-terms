import { recordKey, logicalKeyOf, TermsError } from './terms.mjs';

export function createMaintenance({ sessions, projects, settings, withLocks, idOf }) {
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
    return withLocks(
      [
        idOf('sessions', oldKey),
        idOf('sessions', lineageKey),
        idOf('settings', oldKey),
        idOf('settings', lineageKey),
      ],
      async () => {
        const library = sessions.get(recordKey(oldKey));
        const permission = settings.get(recordKey(oldKey));
        if (!library && !permission) return false;
        if (library) {
          const source = structuredClone(library);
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
        if (permission) {
          if (settings.get(recordKey(lineageKey)) === undefined)
            await settings.put(recordKey(lineageKey), permission);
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
    for (const [name, table] of Object.entries({ projects, settings })) {
      for (const stored of table.keys()) {
        const key = logicalKeyOf(stored);
        if (!key.startsWith('project:')) continue;
        const id = key.slice('project:'.length);
        if (active.has(id)) continue;
        await withLocks([idOf(name, key)], () => table.delete(stored));
        removed[name].push(id);
      }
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
    const removed = new Set();
    for (const [name, table] of Object.entries({ sessions, settings })) {
      for (const stored of table.keys()) {
        const key = logicalKeyOf(stored);
        if (!key.startsWith('session:') || activeSessionIds.has(key.slice('session:'.length)))
          continue;
        await withLocks([idOf(name, key)], () => table.delete(stored));
        removed.add(key);
      }
    }
    return [...removed];
  }

  return { pruneProjects, pruneSessionFallbacks, migrateSessionKey };
}
