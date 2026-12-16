import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  TermsError,
  LOOKUP_TOOL,
  CREATE_TOOL,
  UPDATE_TOOL,
  DELETE_TOOL,
  renderTermLine,
} from './terms.mjs';
import { SCOPES } from './scopes.mjs';

/**
 * Model-facing tool text. The runtime concatenates a result's text blocks with
 * nothing between them, so the whole reply stays in one block and keeps its own
 * newlines; one block per line would run the lines together in the model view.
 */
function renderText(value) {
  return value ? [{ type: 'text', text: value }] : [];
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

function scopeOf(input, context) {
  if (!SCOPES.includes(input)) throw new TermsError('unknown-scope');
  if (input === 'project' && !context.projectId) throw new TermsError('no-project');
  return input;
}

function normalizeItems(args) {
  if (Array.isArray(args.items)) return args.items;
  if (typeof args.name === 'string')
    return [{ name: args.name, note: args.note, color: args.color }];
  throw new TermsError('invalid-request');
}

function findTarget(terms, scope, args) {
  const term = terms.find(
    (term) =>
      term.scope === scope &&
      (args.id !== undefined ? term.id === args.id : term.name === args.name),
  );
  if (term) return { term };
  if (args.id === undefined) {
    const candidates = terms.filter((term) => term.name === args.name);
    if (candidates.length) return { message: candidatesLine(scope, args.name, candidates) };
  }
  throw new TermsError('missing-term');
}

function renderCreated(result, scope) {
  const names = result.created;
  const lines = [];
  if (names.length) lines.push(renderResult(result.state, scope, names));
  const otherScopes = new Map();
  for (const term of result.state.all) {
    if (term.scope !== scope && !otherScopes.has(term.name)) otherScopes.set(term.name, term.scope);
  }
  for (const name of names) {
    if (otherScopes.has(name))
      lines.push(JSON.stringify({ overrode: { name, scope: otherScopes.get(name) } }));
  }
  for (const skipped of result.skipped)
    lines.push(JSON.stringify({ skipped: true, name: skipped.name, reason: skipped.reason }));
  return lines.join('\n');
}
function renderResult(snapshot, scope, names) {
  const requested = new Set(names);
  return snapshot.all
    .filter((term) => term.scope === scope && requested.has(term.name))
    .map((term) => renderTermLine(term))
    .join('\n');
}

export function createAgentTools({
  repository,
  approval,
  contextFor,
  cachedContext,
  listWorkspaceEntities,
  t: hostText,
  tFor,
}) {
  async function writeContext(sessionId, signal) {
    signal?.throwIfAborted();
    const context = await contextFor(sessionId);
    const { agentPermission: permission, revision } = repository.permissionOf(context);
    function checkPermission(current) {
      signal?.throwIfAborted();
      const active = cachedContext(sessionId);
      if (
        active.sessionKey !== context.sessionKey ||
        active.projectId !== context.projectId ||
        current.revision !== revision ||
        current.agentPermission !== permission
      )
        throw new TermsError('conflict');
    }
    return { context: { ...context, checkPermission }, permission };
  }

  async function executeWrite(action, sessionId, args, signal) {
    const { context, permission } = await writeContext(sessionId, signal);
    const tx = tFor(sessionId);
    if (permission === 'deny') return tx('noPermission');
    const scope = scopeOf(args.scope, context);
    const targetScope =
      action === 'update' && args.targetScope !== undefined
        ? scopeOf(args.targetScope, context)
        : scope;
    const moving = scope !== targetScope;
    const impact = [scope, targetScope].includes('global')
      ? 'global'
      : [scope, targetScope].includes('project')
        ? 'project'
        : null;
    let payload;
    const card = {
      action: moving ? 'move' : action,
      scope,
      scopeLabel: tx('scope.' + scope),
      impact: impact ? tx('impact.' + impact) : '',
    };
    if (action === 'create') {
      const items = normalizeItems(args);
      payload = { scope, items };
      card.items = items.map(({ name, note = '', color = null }) => ({ name, note, color }));
    } else {
      const { term, message } = findTarget(repository.snapshot(context).all, scope, args);
      if (message) return message;
      payload = { scope, id: term.id, expectedVersion: term.version };
      card.before = { name: term.name, note: term.note, color: term.color ?? null };
      if (action === 'update') {
        const name = (args.newName ?? term.name).trim();
        const note = args.note ?? term.note;
        payload = { ...payload, targetScope, name, note, color: args.color };
        card.after = {
          name,
          note,
          color: args.color === undefined ? card.before.color : args.color,
        };
        if (moving) {
          card.targetScope = targetScope;
          card.targetScopeLabel = tx('scope.' + targetScope);
        }
      }
    }
    let complete;
    if (permission === 'ask') {
      const decision = await approval.request({ ...card, sessionKey: context.sessionKey }, signal);
      if (decision.decision === 'reject')
        return decision.reason ? tx('rejected') + ': ' + decision.reason : tx('rejected');
      complete = decision.complete;
      if ('items' in payload && decision.selectedIndexes) {
        const selected = new Set(decision.selectedIndexes);
        payload.items = payload.items.filter((_, index) => selected.has(index));
      }
    }
    let result;
    try {
      if (!('items' in payload) || payload.items.length)
        result = await repository.call(
          context,
          action === 'create' ? 'createMany' : action,
          payload,
        );
    } catch (error) {
      complete?.(error);
      throw error;
    }
    complete?.();
    if (action === 'create') return result ? renderCreated(result, scope) : '';
    if (action === 'delete') return tx('deletedOne');
    return renderResult(result.state, targetScope, [payload.name]);
  }

  function registerWriteTools(agent) {
    const disposers = [];
    const nullableColorSchema = { oneOf: [{ type: 'string' }, { type: 'null' }] };
    function register(schema, action) {
      disposers.push(
        agent.ctx.tools.register(
          defineTool({
            ...schema,
            output: { schema: { type: 'string' }, render: (_args, value) => renderText(value) },
            execute: (args, exec) => executeWrite(action, agent.session.id, args, exec.signal),
          }),
        ),
      );
    }
    register(
      {
        name: CREATE_TOOL,
        description: hostText('createDescription'),
        parameters: {
          scope: { type: 'string', enum: SCOPES, required: true },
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
      },
      'create',
    );
    register(
      {
        name: UPDATE_TOOL,
        description: hostText('updateDescription'),
        parameters: {
          scope: { type: 'string', enum: SCOPES, required: true },
          id: { type: 'string' },
          name: { type: 'string' },
          newName: { type: 'string' },
          note: { type: 'string' },
          color: nullableColorSchema,
          targetScope: { type: 'string', enum: SCOPES },
        },
      },
      'update',
    );
    register(
      {
        name: DELETE_TOOL,
        description: hostText('deleteDescription'),
        parameters: {
          scope: { type: 'string', enum: SCOPES, required: true },
          id: { type: 'string' },
          name: { type: 'string' },
        },
      },
      'delete',
    );
    return async () => {
      for (const dispose of disposers.toReversed()) await dispose();
    };
  }
  function registerLookup(agent) {
    const sessionId = agent.session.id;
    return agent.ctx.tools.register(
      defineTool({
        name: LOOKUP_TOOL,
        description: hostText('lookupDescription'),
        parameters: {
          query: { type: 'string' },
          names: { type: 'array', items: { type: 'string' } },
          scope: {
            type: 'string',
            enum: ['effective', 'all', ...SCOPES],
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
            const terms = snapshot.project.terms;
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
  }
  return { registerLookup, registerWriteTools };
}
