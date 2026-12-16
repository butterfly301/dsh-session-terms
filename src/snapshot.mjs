import { isTermColor } from './color.mjs';
import { SCOPES } from './scopes.mjs';

/**
 * @typedef {import('./scopes.mjs').Scope} Scope
 * @typedef {import('./scopes.mjs').Term & {scope: Scope,shadowedBy: Scope|null}} Entry
 * @typedef {{revision:number}} Revision
 * @typedef {'deny'|'ask'|'allow'} Permission
 * @typedef {{revision:number, expanded:boolean, permission:Permission, projectId:string|null,
 *   all: Entry[], session:Revision,project:Revision|null,global:Revision}} Snapshot
 */

/** @type {Permission[]} */
export const PERMISSION_LEVELS = ['deny', 'ask', 'allow'];

/** @param {unknown} value */
const validIndex = (value) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** @param {any} data @returns {data is Snapshot} */
export function validData(data) {
  return (
    validIndex(data?.revision) &&
    typeof data.expanded === 'boolean' &&
    PERMISSION_LEVELS.includes(data.permission) &&
    validIndex(data.session?.revision) &&
    validIndex(data.global?.revision) &&
    (data.project === null
      ? data.projectId === null
      : typeof data.projectId === 'string' && validIndex(data.project?.revision)) &&
    Array.isArray(data.all) &&
    data.all.every(
      /** @param {Entry} term */ (term) =>
        SCOPES.includes(term?.scope) &&
        (term.shadowedBy === null || SCOPES.includes(term.shadowedBy)) &&
        typeof term.id === 'string' &&
        term.id &&
        typeof term.name === 'string' &&
        term.name &&
        term.name === term.name.trim() &&
        typeof term.note === 'string' &&
        (term.color == null || isTermColor(term.color)) &&
        validIndex(term.order) &&
        validIndex(term.version) &&
        term.version > 0,
    )
  );
}

// The host sends all terms in scope and display order, including shadowed entries.
/** @param {Snapshot} state */
export function normalized(state) {
  const effective = state.all.filter((term) => !term.shadowedBy);
  const groups = Object.fromEntries(
    SCOPES.map((scope) => [scope, effective.filter((term) => term.scope === scope)]),
  );
  /** @param {Scope} scope @param {Revision} record */
  function layer(scope, record) {
    const terms = state.all
      .filter((term) => term.scope === scope)
      .map(({ scope, shadowedBy, ...term }) => term);
    return { revision: record.revision, terms };
  }
  return {
    ...state,
    effective,
    groups,
    session: layer('session', state.session),
    project: state.project && layer('project', state.project),
    global: layer('global', state.global),
  };
}

/**
 * The command payload. Every term travels once in `all`, and the effective list,
 * the per-layer groups and the layer lists are derivable from it, so only the
 * complete view and the layer revisions ship.
 * @param {Snapshot} state
 * @returns {Snapshot}
 */
export function wireState(state) {
  return {
    revision: state.revision,
    expanded: state.expanded,
    permission: state.permission,
    projectId: state.projectId,
    all: state.all,
    session: { revision: state.session.revision },
    project: state.project === null ? null : { revision: state.project.revision },
    global: { revision: state.global.revision },
  };
}
