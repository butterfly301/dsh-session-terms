import { randomUUID } from 'node:crypto';

/**
 * @typedef {{revision:number, terms:import('./scopes.mjs').Term[]}} Library
 * @typedef {{from:string,to:string,termId:string,sourceRevision:number,targetRevision:number,existed:boolean}} Intent
 * @typedef {{get(key:string):Library|undefined,put(key:string,value:Library):Promise<void>,delete(key:string):Promise<boolean>}} LibraryTable
 * @typedef {{put(key:string,value:Intent):Promise<void>,delete(key:string):Promise<boolean>,entries():Iterable<[string,Intent]>}} Journal
 */

/** @param {Journal} moves @param {Record<string,LibraryTable>} tables */
export function createMoveJournal(moves, tables) {
  // Repository lock IDs are table:base64url, independent of workspace names.
  /** @param {string} id */
  function locate(id) {
    const [name, key] = id.split(':');
    return { table: tables[name], key };
  }

  // Removing the source term commits a move. Undo only a matching target append
  // while the source is unchanged, so repeated recovery never erases later edits.
  /** @param {Intent} intent */
  async function rollback(intent) {
    const from = locate(intent.from);
    const to = locate(intent.to);
    const source = from.table.get(from.key);
    if (
      source?.revision !== intent.sourceRevision ||
      !source.terms.some((term) => term.id === intent.termId)
    )
      return;
    const target = to.table.get(to.key);
    if (target?.revision !== intent.targetRevision + 1 || target.terms.at(-1)?.id !== intent.termId)
      return;
    if (intent.existed) {
      await to.table.put(to.key, {
        ...target,
        revision: intent.targetRevision,
        terms: target.terms.slice(0, -1),
      });
    } else await to.table.delete(to.key);
  }

  async function recoverMoves() {
    for (const [id, intent] of moves.entries()) {
      await rollback(intent);
      await moves.delete(id);
    }
  }

  /** @param {Intent} intent @param {()=>Promise<void>} write */
  async function commitMove(intent, write) {
    const id = randomUUID();
    await moves.put(id, intent);
    try {
      await write();
    } catch (error) {
      try {
        await rollback(intent);
      } catch (rollbackError) {
        // Keep the intent so startup can retry the same recovery.
        throw new AggregateError([error, rollbackError], 'move rollback failed');
      }
      await retire(id);
      throw error;
    }
    await retire(id);
  }

  /** @param {string} id */
  async function retire(id) {
    try {
      await moves.delete(id);
    } catch {
      console.warn('[session-terms] Move journal cleanup deferred until restart');
    }
  }
  return { recoverMoves, commitMove };
}
