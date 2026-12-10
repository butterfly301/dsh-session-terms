import { z } from 'zod';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  TermsError,
  DOMAIN_NAME,
  LOOKUP_TOOL,
  CREATE_TOOL,
  UPDATE_TOOL,
  DELETE_TOOL,
  renderTermLine,
} from './src/terms.mjs';
import { TERM_COLOR_PATTERN, TERM_COLOR_LENGTH } from './src/color.mjs';
import { installContextGate } from './src/context.mjs';
import { readLocales, translate } from './src/i18n.mjs';
import { createTermsIdentity, selectFirstUserMessage } from './src/identity.mjs';
import { createScopedTermsRepository, PERMISSION_LEVELS } from './src/repository.mjs';
import { createApprovalQueue, ApprovalCancelled, ApprovalUnknown } from './src/approval.mjs';

export const inject = ['storageDomain', 'agents', 'commands', 'systemPrompt', 'tools'];

const termSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  note: z.string(),
  color: z.string().length(TERM_COLOR_LENGTH).regex(TERM_COLOR_PATTERN).nullable().optional(),
  version: z.number().int().positive(),
  order: z.number().int().nonnegative(),
});
const librarySchema = z.object({
  revision: z.number().int().nonnegative(),
  terms: z.array(termSchema),
});
const permissionLevelSchema = z.enum(PERMISSION_LEVELS);

/**
 * v2 keeps the v1 `sessions` table untouched and adds one library per scope.
 * `compatibleVersions` lets a v1 deployment open its stored records unchanged;
 * the new tables start empty and v1 data is never rewritten by the upgrade.
 */
export const termsDomain = defineDomain({
  name: DOMAIN_NAME,
  version: 2,
  compatibleVersions: [1],
  layout: 'per-record',
  tables: {
    sessions: domainTable(
      librarySchema.extend({
        expanded: z.boolean(),
      }),
    ),
    globals: domainTable(librarySchema),
    projects: domainTable(librarySchema),
    settings: domainTable(
      z.object({
        revision: z.number().int().nonnegative(),
        agentPermission: permissionLevelSchema,
      }),
    ),
  },
});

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

/**
 * Model-facing tool text. The runtime concatenates a result's text blocks with
 * nothing between them, so the whole reply stays in one block and keeps its own
 * newlines; one block per line would run the lines together in the model view.
 */
function renderText(value) {
  return value ? [{ type: 'text', text: value }] : [];
}

/**
 * The command payload. Every term travels once in `all`, and the effective list,
 * the per-layer groups and the layer lists are derivable from it, so only the
 * complete view and the layer revisions ship.
 */
function wireState(state) {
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

/** Entries one lookup lists before it summarizes the rest. */
const LOOKUP_LIMIT = 20;

/**
 * One detailed entry: the identity the model needs to address a term, without
 * storage-only fields. Optional fields appear only when they carry information.
 */
function detailEntry(term, scope) {
  const entry = { name: term.name, note: term.note, scope };
  if (term.color) entry.color = term.color;
  if (term.shadowedBy) entry.shadowedBy = term.shadowedBy;
  return JSON.stringify(entry);
}

/**
 * The same-name terms another layer holds, so a failed lookup or write can name
 * the layers the model has to choose between.
 */
function candidatesLine(scope, name, candidates) {
  return JSON.stringify({
    missing: true,
    scope,
    name,
    candidates: candidates.map((term) => ({
      scope: term.scope,
      shadowedBy: term.shadowedBy ?? null,
    })),
  });
}

function isSubagent(agent) {
  // `origin` is the only authoritative classification; a legacy fork may carry
  // `parentSession` without being a subagent.
  return agent.session?.header?.origin === 'subagent';
}

function scopeOf(input, context) {
  if (input === undefined) return 'session';
  if (!['session', 'project', 'global'].includes(input)) throw new TermsError('unknown-scope');
  if (input === 'project' && !context.projectId) throw new TermsError('no-project');
  return input;
}

function requireScope(input, context) {
  if (input === undefined) throw new TermsError('unknown-scope');
  return scopeOf(input, context);
}

function normalizeItems(args) {
  if (Array.isArray(args.items)) return args.items;
  if (typeof args.name === 'string')
    return [{ name: args.name, note: args.note, color: args.color }];
  throw new TermsError('invalid-request');
}

export async function apply(ctx) {
  const resources = readLocales();
  const t = (key) => translate(resources, `host.${key}`);
  const domain = await ctx.storageDomain.open(termsDomain);
  ctx.effect(() => () => domain.close());
  const repository = createScopedTermsRepository({
    sessions: domain.table('sessions'),
    projects: domain.table('projects'),
    globals: domain.table('globals'),
    settings: domain.table('settings'),
  });
  const approval = createApprovalQueue();
  ctx.effect(() => () => approval.dispose());
  const identity = createTermsIdentity({
    firstUserMessage: (sessionId) => readFirstUserMessage(ctx, sessionId),
  });
  const attached = new Map();
  const contexts = new Map();
  // The browser reports its active locale with each command; host results
  // follow it so a Chinese session does not answer in English.
  const sessionLocales = new Map();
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

  function titleOf(projectId) {
    for (const workspace of listWorkspaceEntities())
      if (String(workspace.id) === projectId) return workspace.title;
    return undefined;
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
        // A failed migration leaves the fallback record readable; retrying is
        // safe because the operation is idempotent.
      }
    }
    const context = { sessionKey: key, projectId: projectIdOf(sessionId) };
    contexts.set(sessionId, context);
    return context;
  }

  function cachedContext(sessionId) {
    const key =
      identity.cachedKeyOf(sessionId) ??
      contexts.get(sessionId)?.sessionKey ??
      `session:${sessionId}`;
    return { sessionKey: key, projectId: projectIdOf(sessionId) };
  }

  const effectiveTerms = (sessionId) => repository.snapshot(cachedContext(sessionId)).effective;

  function permissionOf(sessionId) {
    return repository.permissionOf(cachedContext(sessionId)).agentPermission;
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
    let ids;
    try {
      const stored = await persistence.list();
      const live = ctx.get('sessions')?.list?.() ?? [];
      ids = new Set([
        ...stored.map((header) => String(header.id)),
        ...live.map((session) => String(session.id)),
      ]);
    } catch {
      return;
    }
    if (ids.size === 0) return;
    try {
      await repository.pruneSessionFallbacks(ids);
    } catch {
      // Best effort only.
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

  function stateWithApprovals(context, state) {
    return { ...state, pendingApprovals: approval.listFor(context.sessionKey) };
  }

  ctx.commands.register({
    name: 'session-terms',
    description: t('commandDescription'),
    input: { hint: t('commandHint') },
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
        if (input.sessionId !== undefined && input.sessionId !== agent.session.id)
          throw new TermsError('session-mismatch');
        if (input.locale !== undefined) sessionLocales.set(agent.session.id, input.locale);
        const context = await contextFor(agent.session.id);
        const payload = input.payload ?? {};
        let result;
        switch (input.action) {
          case 'probe':
            result = { ok: true, revision: repository.revision(context) };
            break;
          case 'get':
            result = {
              ok: true,
              state: stateWithApprovals(context, wireState(repository.snapshot(context))),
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
            result = {
              ok: true,
              state: repository.workspaceSnapshot(payload.projectId ?? context.projectId),
            };
            break;
          case 'resolveApproval':
            await approval.resolve(payload);
            synchronizeAll();
            result = {
              ok: true,
              state: stateWithApprovals(context, wireState(repository.snapshot(context))),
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
            if (result.state) result.state = stateWithApprovals(context, wireState(result.state));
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

  function guidanceFor(writable) {
    return t(writable ? 'guidanceWritable' : 'guidance');
  }

  function synchronize(entry) {
    if (entry.disposed) return;
    const sessionId = entry.agent.session.id;
    const writable = !isSubagent(entry.agent) && permissionOf(sessionId) !== 'deny';
    if (writable !== entry.writable) {
      entry.writable = writable;
      entry.removeSection?.();
      entry.removeSection = entry.agent.ctx.systemPrompt.section({
        name: 'session-terms:guidance',
        order: 9100,
        interpolate: false,
        text: guidanceFor(writable),
      });
      entry.writeDispose?.();
      entry.writeDispose = writable ? registerWriteTools(entry.agent) : null;
    }
  }

  function synchronizeAll() {
    for (const entry of attached.values()) synchronize(entry);
  }

  function approvalRequest(agent, descriptor, signal) {
    return approval.request(
      { ...descriptor, sessionKey: cachedContext(agent.session.id).sessionKey },
      signal,
    );
  }

  const tFor = (sessionId) => (key) =>
    translate(resources, `host.${key}`, sessionLocales.get(sessionId));

  function scopeLabel(sessionId, scope) {
    return tFor(sessionId)(`scope.${scope}`);
  }

  function renderResult(snapshot, scope, names) {
    return snapshot.all
      .filter((term) => term.scope === scope && (names === undefined || names.includes(term.name)))
      .map((term) => renderTermLine(term))
      .join('\n');
  }

  function registerWriteTools(agent) {
    const disposers = [];
    const sessionIdOf = () => agent.session.id;
    const nullableColorSchema = { oneOf: [{ type: 'string' }, { type: 'null' }] };
    disposers.push(
      agent.ctx.tools.register(
        defineTool({
          name: CREATE_TOOL,
          description: t('createDescription'),
          parameters: {
            scope: { type: 'string', enum: ['session', 'project', 'global'], required: true },
            items: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  name: { type: 'string', required: true },
                  note: { type: 'string' },
                  color: nullableColorSchema,
                },
              },
            },
            name: { type: 'string' },
            note: { type: 'string' },
            color: nullableColorSchema,
          },
          output: { schema: { type: 'string' }, render: (_args, value) => renderText(value) },
          async execute(args, exec) {
            exec.signal?.throwIfAborted();
            const sessionId = sessionIdOf();
            const context = await contextFor(sessionId);
            const permission = repository.permissionOf(context).agentPermission;
            const tx = tFor(sessionId);
            if (permission === 'deny') return tx('noPermission');
            const scope = requireScope(args.scope, context);
            // Host arguments arrive deep-frozen, so selection builds a new list
            // instead of editing the one the caller handed over.
            const requested = normalizeItems(args);
            let selected = requested;
            let complete;
            if (permission === 'ask') {
              const decision = await approvalRequest(
                agent,
                {
                  action: 'create',
                  scope,
                  scopeLabel: scopeLabel(sessionId, scope),
                  impact: scope === 'session' ? '' : tx(`impact.${scope}`),
                  items: requested.map((item) => ({
                    name: String(item.name ?? ''),
                    note: String(item.note ?? ''),
                    color: item.color ?? null,
                  })),
                },
                exec.signal,
              );
              if (decision.decision === 'reject')
                return decision.reason ? `${tx('rejected')}: ${decision.reason}` : tx('rejected');
              complete = decision.complete;
              if (decision.selectedIndexes !== undefined)
                selected = requested.filter((_item, index) =>
                  decision.selectedIndexes.includes(index),
                );
            }
            try {
              if (!selected.length) return '';
              const result = await repository.call(context, 'createMany', {
                scope,
                items: selected,
              });
              const names = (result.created ?? []).filter(Boolean);
              const lines = [];
              if (names.length) lines.push(renderResult(result.state, scope, names));
              for (const name of names) {
                const other = result.state.all.find(
                  (term) => term.name === name && term.scope !== scope,
                );
                if (other) lines.push(JSON.stringify({ overrode: { name, scope: other.scope } }));
              }
              for (const skipped of result.skipped ?? [])
                lines.push(
                  JSON.stringify({ skipped: true, name: skipped.name, reason: skipped.reason }),
                );
              return lines.filter(Boolean).join('\n');
            } finally {
              complete?.();
            }
          },
        }),
      ),
    );
    disposers.push(
      agent.ctx.tools.register(
        defineTool({
          name: UPDATE_TOOL,
          description: t('updateDescription'),
          parameters: {
            scope: { type: 'string', enum: ['session', 'project', 'global'], required: true },
            id: { type: 'string' },
            name: { type: 'string' },
            newName: { type: 'string' },
            note: { type: 'string' },
            color: nullableColorSchema,
            targetScope: { type: 'string', enum: ['session', 'project', 'global'] },
          },
          output: { schema: { type: 'string' }, render: (_args, value) => renderText(value) },
          async execute(args, exec) {
            exec.signal?.throwIfAborted();
            const sessionId = sessionIdOf();
            const context = await contextFor(sessionId);
            const permission = repository.permissionOf(context).agentPermission;
            const tx = tFor(sessionId);
            if (permission === 'deny') return tx('noPermission');
            const scope = requireScope(args.scope, context);
            const targetScope = args.targetScope ? scopeOf(args.targetScope, context) : scope;
            const snapshot = repository.snapshot(context);
            const before = snapshot.all.find(
              (term) =>
                term.scope === scope &&
                (args.id !== undefined ? term.id === args.id : term.name === args.name),
            );
            if (before === undefined) {
              const candidates =
                args.id === undefined && typeof args.name === 'string'
                  ? snapshot.all.filter((term) => term.name === args.name)
                  : [];
              if (candidates.length > 0) return candidatesLine(scope, args.name, candidates);
              throw new TermsError('missing-term');
            }
            const nextName = (args.newName ?? before.name).trim();
            const impactScope =
              scope === 'global' || targetScope === 'global'
                ? 'global'
                : scope === 'project' || targetScope === 'project'
                  ? 'project'
                  : null;
            let complete;
            if (permission === 'ask') {
              const decision = await approvalRequest(
                agent,
                {
                  action: targetScope === scope ? 'update' : 'move',
                  scope,
                  scopeLabel: scopeLabel(sessionId, scope),
                  targetScope: targetScope === scope ? undefined : targetScope,
                  targetScopeLabel:
                    targetScope === scope ? undefined : scopeLabel(sessionId, targetScope),
                  impact: impactScope ? tx(`impact.${impactScope}`) : '',
                  before: { name: before.name, note: before.note, color: before.color ?? null },
                  after: {
                    name: nextName,
                    note: args.note ?? before.note,
                    color: args.color === undefined ? (before.color ?? null) : args.color,
                  },
                },
                exec.signal,
              );
              if (decision.decision === 'reject')
                return decision.reason ? `${tx('rejected')}: ${decision.reason}` : tx('rejected');
              complete = decision.complete;
            }
            try {
              const result = await repository.call(context, 'update', {
                scope,
                targetScope: targetScope === scope ? undefined : targetScope,
                id: before.id,
                name: nextName,
                note: args.note ?? before.note,
                ...(args.color !== undefined ? { color: args.color } : {}),
              });
              return renderResult(result.state, targetScope, [nextName]);
            } finally {
              complete?.();
            }
          },
        }),
      ),
    );
    disposers.push(
      agent.ctx.tools.register(
        defineTool({
          name: DELETE_TOOL,
          description: t('deleteDescription'),
          parameters: {
            scope: { type: 'string', enum: ['session', 'project', 'global'], required: true },
            id: { type: 'string' },
            name: { type: 'string' },
          },
          output: { schema: { type: 'string' }, render: (_args, value) => renderText(value) },
          async execute(args, exec) {
            exec.signal?.throwIfAborted();
            const sessionId = sessionIdOf();
            const context = await contextFor(sessionId);
            const permission = repository.permissionOf(context).agentPermission;
            const tx = tFor(sessionId);
            if (permission === 'deny') return tx('noPermission');
            const scope = requireScope(args.scope, context);
            const snapshot = repository.snapshot(context);
            const target = snapshot.all.find(
              (term) =>
                term.scope === scope &&
                (args.id !== undefined ? term.id === args.id : term.name === args.name),
            );
            if (target === undefined) {
              const candidates =
                args.id === undefined && typeof args.name === 'string'
                  ? snapshot.all.filter((term) => term.name === args.name)
                  : [];
              if (candidates.length > 0) return candidatesLine(scope, args.name, candidates);
              throw new TermsError('missing-term');
            }
            let complete;
            if (permission === 'ask') {
              const decision = await approvalRequest(
                agent,
                {
                  action: 'delete',
                  scope,
                  scopeLabel: scopeLabel(sessionId, scope),
                  impact: scope === 'session' ? '' : tx(`impact.${scope}`),
                  before: { name: target.name, note: target.note, color: target.color ?? null },
                },
                exec.signal,
              );
              if (decision.decision === 'reject')
                return decision.reason ? `${tx('rejected')}: ${decision.reason}` : tx('rejected');
              complete = decision.complete;
            }
            try {
              await repository.call(context, 'delete', { scope, id: target.id });
              return tx('deletedOne');
            } finally {
              complete?.();
            }
          },
        }),
      ),
    );
    return async () => {
      for (const dispose of disposers.toReversed()) await dispose();
    };
  }

  const attach = (agent) => {
    if (attached.has(agent)) return;
    const sessionId = agent.session.id;
    identity.warm(sessionId);
    const entry = { agent, writable: false, removeSection: null, writeDispose: null };
    const dispose = agent.ctx.effect(() => {
      const gate = installContextGate(agent, () => effectiveTerms(sessionId));
      const removeLookup = agent.ctx.tools.register(
        defineTool({
          name: LOOKUP_TOOL,
          description: t('lookupDescription'),
          parameters: {
            query: { type: 'string' },
            names: { type: 'array', items: { type: 'string' } },
            scope: {
              type: 'string',
              enum: ['effective', 'all', 'session', 'project', 'global'],
            },
            project: { type: 'string' },
            listProjects: { type: 'boolean' },
            detail: { type: 'boolean' },
            limit: { type: 'number' },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) =>
              value ? renderText(value) : [{ type: 'text', text: tFor(sessionId)('noMatches') }],
          },
          async execute(
            { query, names, scope = 'effective', project, listProjects, detail = false, limit },
            exec,
          ) {
            exec.signal?.throwIfAborted();
            const sessionId = agent.session.id;
            const tokens =
              typeof query === 'string'
                ? query.trim().toLowerCase().split(/\s+/).filter(Boolean)
                : [];
            const matches = (term) => {
              if (names !== undefined && !names.includes(term.name)) return false;
              if (tokens.length === 0) return true;
              const haystack = `${term.name}\n${term.note}`.toLowerCase();
              return tokens.every((token) => haystack.includes(token));
            };
            const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : LOOKUP_LIMIT;
            const render = (terms, scopeOfTerm) => {
              const matched = terms.filter(matches);
              const shown = matched.slice(0, cap);
              const lines = shown.map((term) =>
                detail ? detailEntry(term, scopeOfTerm(term)) : renderTermLine(term),
              );
              const rest = matched.length - shown.length;
              if (rest > 0)
                lines.push(tFor(sessionId)('moreResults').replace('{count}', String(rest)));
              return lines.join('\n');
            };
            if (listProjects) {
              const lines = listWorkspaceEntities().map((workspace) => {
                const snapshot = repository.workspaceSnapshot(String(workspace.id));
                return JSON.stringify({
                  projectId: String(workspace.id),
                  title: workspace.title,
                  termCount: snapshot.project.terms.length,
                });
              });
              return lines.join('\n');
            }
            if (project !== undefined) {
              const workspace = listWorkspaceEntities().find(
                (candidate) => String(candidate.id) === project || candidate.title === project,
              );
              if (workspace === undefined) return tFor(sessionId)('projectNotFound');
              const snapshot = repository.workspaceSnapshot(String(workspace.id));
              const terms = snapshot.project.terms.map((term) => ({ ...term, scope: 'project' }));
              return render(terms, () => 'project');
            }
            const context = await contextFor(sessionId);
            const snapshot = repository.snapshot(context);
            const terms =
              scope === 'effective'
                ? snapshot.effective
                : scope === 'all'
                  ? snapshot.all
                  : snapshot.all.filter((term) => term.scope === scope);
            return render(terms, (term) => term.scope);
          },
        }),
      );
      void contextFor(sessionId).then(() => synchronize(entry));
      const removeSessionListener =
        typeof agent.ctx.on === 'function'
          ? agent.ctx.on('session/event', (session, event) => {
              if (session !== agent.session || migrated.has(sessionId)) return;
              if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
                void contextFor(sessionId).then(() => synchronize(entry));
              }
            })
          : undefined;
      entry.removeSection = agent.ctx.systemPrompt.section({
        name: 'session-terms:guidance',
        order: 9100,
        interpolate: false,
        text: guidanceFor(false),
      });
      return async () => {
        entry.disposed = true;
        await removeSessionListener?.();
        await removeLookup();
        await entry.writeDispose?.();
        entry.removeSection?.();
        await gate.dispose();
      };
    });
    entry.dispose = dispose;
    attached.set(agent, entry);
  };

  ctx.on('agent/created', ({ agent }) => attach(agent));
  ctx.on('agent/disposed', ({ agent }) => {
    identity.forget(agent.session.id);
    migrated.delete(agent.session.id);
    contexts.delete(agent.session.id);
    attached.delete(agent);
  });
  for (const agent of ctx.agents.list()) attach(agent);
  ctx.effect(() => async () => {
    const entries = [...attached.values()];
    attached.clear();
    await Promise.all(entries.map((entry) => entry.dispose?.()));
  });
}
