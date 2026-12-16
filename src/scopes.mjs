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

/** @typedef {'session'|'project'|'global'} Scope */
/** @type {Scope[]} */
export const SCOPES = ['session', 'project', 'global'];

/**
 * @typedef {{ id: string, name: string, note: string, color?: string | null, version: number, order: number }} Term
 * @typedef {{ term: Term, scope: Scope, shadowedBy: Scope | null }} ScopedTerm
 */

/** @param {Term} a @param {Term} b */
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

  /** @type {Map<string,Scope>} */
  const winners = new Map();
  /** @type {Record<Scope, ScopedTerm[]>} */
  const groups = { session: [], project: [], global: [] };
  const effective = [];
  const all = [];
  for (const scope of SCOPES) {
    for (const term of layers[scope]) {
      const shadowedBy = winners.get(term.name) ?? null;
      const entry = { term, scope, shadowedBy };
      all.push(entry);
      if (shadowedBy) continue;
      winners.set(term.name, scope);
      groups[scope].push(entry);
      effective.push(entry);
    }
  }
  return { effective, groups, all };
}
