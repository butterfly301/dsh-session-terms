/**
 * Merge the three scopes into the single view every consumer shares.
 *
 * Precedence is fixed: session beats project beats global. A term is identified
 * across scopes by its name, because names are unique inside one library and the
 * override relationship is defined by name, not by id. Each term keeps its own
 * id, so a lower term that becomes effective again is published under its
 * original identity and the context gate can detect the change.
 *
 * This module stays free of DSH services and storage: callers pass plain term
 * arrays and receive plain term arrays back.
 */

export const SCOPES = ['session', 'project', 'global'];
export const SCOPE_RANK = { session: 0, project: 1, global: 2 };

/**
 * @typedef {{ id: string, name: string, note: string, color?: string | null, version: number, order: number }} Term
 * @typedef {{ term: Term, scope: 'session' | 'project' | 'global', shadowedBy: 'session' | 'project' | null }} ScopedTerm
 */

function byOrder(a, b) {
  return a.order - b.order || a.name.localeCompare(b.name);
}

/**
 * Build the effective, grouped and complete views of three libraries.
 *
 * @param {{ sessionTerms?: Term[], projectTerms?: Term[], globalTerms?: Term[] }} input
 *   the raw terms of each available library. A missing array means the library
 *   is unavailable, such as project terms in a conversation with no workspace.
 * @returns {{
 *   effective: ScopedTerm[],
 *   groups: { session: ScopedTerm[], project: ScopedTerm[], global: ScopedTerm[] },
 *   all: ScopedTerm[],
 * }}
 */
export function resolveScopedTerms({ sessionTerms, projectTerms, globalTerms } = {}) {
  const layers = {
    session: [...(sessionTerms ?? [])].sort(byOrder),
    project: [...(projectTerms ?? [])].sort(byOrder),
    global: [...(globalTerms ?? [])].sort(byOrder),
  };

  const winners = new Map();
  const groups = { session: [], project: [], global: [] };
  const effective = [];
  for (const scope of SCOPES) {
    for (const term of layers[scope]) {
      const entry = { term, scope, shadowedBy: null };
      const existing = winners.get(term.name);
      if (existing !== undefined) continue;
      winners.set(term.name, entry);
      groups[scope].push(entry);
      effective.push(entry);
    }
  }

  // The complete list keeps shadowed terms too, with the higher scope that owns
  // the name. A session term can never be shadowed.
  const all = [];
  for (const scope of SCOPES) {
    for (const term of layers[scope]) {
      let shadowedBy = null;
      if (scope === 'project' && winners.get(term.name)?.scope === 'session')
        shadowedBy = 'session';
      if (scope === 'global') {
        const winner = winners.get(term.name)?.scope;
        if (winner === 'session') shadowedBy = 'session';
        else if (winner === 'project') shadowedBy = 'project';
      }
      all.push({ term, scope, shadowedBy });
    }
  }

  return { effective, groups, all };
}

/**
 * Reduce a scoped view back to plain terms, dropping the wrapping metadata.
 * @param {{ term: Term }[]} entries
 * @returns {Term[]}
 */
export function termsOf(entries) {
  return entries.map((entry) => ({ ...entry.term }));
}
