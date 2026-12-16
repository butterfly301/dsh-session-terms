/**
 * The plugin-owned approval queue.
 *
 * A write tool that runs under the "ask" permission level parks here until the
 * user answers the card the client renders. The queue is deliberately separate
 * from any host approval mechanism: the requirement is that the plugin's own
 * three-level switch stays authoritative, so a host "full access" mode can never
 * wave a write through on its own.
 *
 * Pending entries are published through the aggregate snapshot, so the client
 * discovers them by refreshing and answers with the `resolveApproval` command.
 */

import { randomUUID } from 'node:crypto';

export function createApprovalQueue() {
  const pending = new Map();

  return {
    /**
     * Park one write request until the user decides.
     * @param {object} descriptor - the rendered card payload.
     * @param {AbortSignal} [signal] - the tool call's cancellation signal.
     * @returns {Promise<{ decision: 'approve' | 'reject', reason?: string, selectedIndexes?: number[] }>}
     */
    request(descriptor, signal) {
      if (signal?.aborted) return Promise.reject(new ApprovalCancelled());
      const approvalId = descriptor.approvalId ?? randomUUID();
      let finish;
      const done = new Promise((resolveDone) => {
        finish = resolveDone;
      });
      return new Promise((resolve, reject) => {
        const entry = {
          approvalId,
          sessionKey: descriptor.sessionKey,
          descriptor: { ...descriptor, approvalId },
          done,
          finish,
          settle(decision) {
            pending.delete(approvalId);
            signal?.removeEventListener?.('abort', onAbort);
            resolve(decision);
          },
          fail(error) {
            pending.delete(approvalId);
            signal?.removeEventListener?.('abort', onAbort);
            finish();
            reject(error);
          },
        };
        const onAbort = () => entry.fail(new ApprovalCancelled());
        signal?.addEventListener?.('abort', onAbort, { once: true });
        pending.set(approvalId, entry);
      });
    },
    /**
     * Answer one pending card.
     * @param {{ approvalId: string, decision: 'approve' | 'reject', selectedIndexes?: number[], reason?: string }} payload
     */
    async resolve(payload) {
      const entry = pending.get(payload?.approvalId);
      if (!entry) throw new ApprovalUnknown(payload?.approvalId);
      if (payload.decision === 'approve') {
        entry.settle({
          decision: 'approve',
          selectedIndexes: Array.isArray(payload.selectedIndexes)
            ? payload.selectedIndexes
            : undefined,
          complete: entry.finish,
        });
        let timer;
        const failure = await Promise.race([
          entry.done,
          new Promise((resolveTimeout) => {
            timer = setTimeout(resolveTimeout, 5000);
            timer?.unref?.();
          }),
        ]);
        clearTimeout(timer);
        if (failure) throw failure;
      } else {
        entry.finish();
        entry.settle({ decision: 'reject', reason: payload.reason ?? '' });
      }
      return true;
    },
    /** Cards waiting for one conversation, rendered in the aggregate snapshot. */
    listFor(sessionKey) {
      return [...pending.values()]
        .filter((entry) => entry.sessionKey === sessionKey)
        .map((entry) => entry.descriptor);
    },
    has(sessionKey) {
      return [...pending.values()].some((entry) => entry.sessionKey === sessionKey);
    },
    dispose() {
      for (const entry of [...pending.values()]) entry.fail(new ApprovalCancelled());
      pending.clear();
    },
  };
}

export class ApprovalCancelled extends Error {
  constructor() {
    super('approval-cancelled');
    this.name = 'ApprovalCancelled';
    this.code = 'approval-cancelled';
  }
}

export class ApprovalUnknown extends Error {
  constructor(approvalId) {
    super(`no pending approval '${approvalId}'`);
    this.name = 'ApprovalUnknown';
    this.code = 'missing-approval';
  }
}
