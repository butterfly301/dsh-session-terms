import { wireState } from '../src/snapshot.mjs';

// Serve a session-only storage record through the current command protocol.
export function sessionWire({ revision, expanded, terms }) {
  return {
    ...wireState({
      revision,
      expanded,
      permission: 'deny',
      projectId: null,
      session: { revision },
      project: null,
      global: { revision: 0 },
      all: terms.map((term) => ({ ...term, scope: 'session', shadowedBy: null })),
    }),
    pendingApprovals: [],
  };
}
