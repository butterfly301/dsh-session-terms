import { z } from 'zod';
import { TermsError } from './terms.mjs';
import { ApprovalCancelled, ApprovalUnknown } from './approval.mjs';
import { wireState } from './snapshot.mjs';
const commandInput = z
  .object({
    sessionId: z.string().min(1).optional(),
    action: z.enum([
      'probe',
      'get',
      'getWorkspace',
      'listWorkspaces',
      'create',
      'createMany',
      'update',
      'delete',
      'deleteMany',
      'restore',
      'clear',
      'reorder',
      'move',
      'setExpanded',
      'setPermission',
      'resolveApproval',
    ]),
    payload: z.record(z.string(), z.unknown()).optional(),
    locale: z.string().min(1).max(64).optional(),
  })
  .strict();

export function registerCommand(
  ctx,
  {
    repository,
    approval,
    contextFor,
    sessionLocales,
    maintainSessions,
    maintainWorkspaces,
    listWorkspaceEntities,
    synchronizeAll,
    t: hostText,
  },
) {
  function stateWithApprovals(sessionId, state) {
    return { ...wireState(state), pendingApprovals: approval.listFor(sessionId) };
  }

  ctx.commands.register({
    name: 'session-terms',
    description: hostText('commandDescription'),
    input: { hint: hostText('commandHint') },
    recordInput: false,
    async handler({ agent, rawInput, signal }) {
      try {
        signal?.throwIfAborted();
        let input;
        try {
          input = commandInput.parse(JSON.parse(rawInput.trim()));
        } catch {
          throw new TermsError('invalid-request');
        }
        const sessionId = agent.session.id;
        if (input.sessionId !== undefined && input.sessionId !== sessionId)
          throw new TermsError('session-mismatch');
        if (input.locale !== undefined) sessionLocales.set(sessionId, input.locale);
        const context = await contextFor(sessionId);
        const payload = input.payload ?? {};
        if (
          payload.expectedProjectId !== undefined &&
          payload.expectedProjectId !== context.projectId
        )
          throw new TermsError('conflict');
        let result;
        switch (input.action) {
          case 'probe':
            result = {
              ok: true,
              revision: repository.revision(context),
              approvalIds: approval.listFor(sessionId).map((card) => card.approvalId),
              projectId: context.projectId,
            };
            break;
          case 'get':
            void maintainSessions();
            result = {
              ok: true,
              state: stateWithApprovals(sessionId, repository.snapshot(context)),
            };
            break;
          case 'listWorkspaces':
            await maintainWorkspaces();
            result = {
              ok: true,
              workspaces: listWorkspaceEntities().map((workspace) => {
                const snapshot = repository.workspaceSnapshot(String(workspace.id));
                return {
                  projectId: String(workspace.id),
                  title: workspace.title,
                  directory: workspace.path,
                  termCount: snapshot.project.terms.length,
                  permission: snapshot.permission,
                };
              }),
            };
            break;
          case 'getWorkspace':
            result = await repository.call(context, input.action, payload);
            break;
          case 'resolveApproval':
            await approval.resolve(sessionId, payload);
            synchronizeAll();
            result = {
              ok: true,
              state: stateWithApprovals(sessionId, repository.snapshot(context)),
            };
            break;
          default:
            result = await repository.call(context, input.action, payload);
            if (
              input.action === 'setPermission' ||
              input.action === 'update' ||
              input.action === 'move'
            )
              synchronizeAll();
            result.state = stateWithApprovals(sessionId, result.state);
        }
        return { kind: 'success', text: JSON.stringify(result) };
      } catch (error) {
        // Only plugin-authored failures expose a stable code; anything else is
        // reported as a generic failure so storage details never leak.
        const known =
          error instanceof TermsError ||
          error instanceof ApprovalCancelled ||
          error instanceof ApprovalUnknown;
        const code = known ? error.code : 'operation-failed';
        return { kind: 'success', text: JSON.stringify({ ok: false, code }) };
      }
    },
  });
}
