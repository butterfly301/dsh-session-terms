import { z } from 'zod';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import { DOMAIN_NAME } from './src/terms.mjs';
import { createAgentTools } from './src/agent-tools.mjs';
import { registerCommand } from './src/command.mjs';
import { createSessions } from './src/sessions.mjs';
import { PERMISSION_LEVELS } from './src/snapshot.mjs';
import { TERM_COLOR_PATTERN, TERM_COLOR_LENGTH } from './src/color.mjs';
import { installContextGate } from './src/context.mjs';
import { readLocales, translate } from './src/i18n.mjs';
import { createScopedTermsRepository } from './src/repository.mjs';
import { createApprovalQueue } from './src/approval.mjs';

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

// v3 adds the move journal. Existing v1 and v2 library records are unchanged.
export const termsDomain = defineDomain({
  name: DOMAIN_NAME,
  version: 3,
  compatibleVersions: [1, 2],
  layout: 'per-record',
  tables: {
    moves: domainTable(
      z.object({
        from: z.string().min(1),
        to: z.string().min(1),
        termId: z.string().min(1),
        sourceRevision: z.number().int().nonnegative(),
        targetRevision: z.number().int().nonnegative(),
        existed: z.boolean(),
      }),
    ),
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

function isSubagent(agent) {
  // `origin` is the only authoritative classification; a legacy fork may carry
  // `parentSession` without being a subagent.
  return agent.session?.header?.origin === 'subagent';
}

export async function apply(ctx) {
  const resources = readLocales();
  const t = (key) => translate(resources, `host.${key}`);
  const domain = await ctx.storageDomain.open(termsDomain);
  ctx.effect(() => () => domain.close());
  const repository = createScopedTermsRepository({
    moves: domain.table('moves'),
    sessions: domain.table('sessions'),
    projects: domain.table('projects'),
    globals: domain.table('globals'),
    settings: domain.table('settings'),
  });
  await repository.recoverMoves();
  const approval = createApprovalQueue();
  ctx.effect(() => () => approval.dispose());
  const attached = new Map();
  const sessionLocales = new Map();
  const sessions = createSessions(ctx, repository);
  const { contextFor, cachedContext } = sessions;
  const tFor = (sessionId) => (key) =>
    translate(resources, `host.${key}`, sessionLocales.get(sessionId));
  const services = { repository, approval, t, ...sessions };
  const { registerLookup, registerWriteTools } = createAgentTools({ ...services, tFor });
  registerCommand(ctx, { ...services, sessionLocales, synchronizeAll });
  function guidanceFor(writable) {
    return t(writable ? 'guidanceWritable' : 'guidance');
  }

  function synchronize(entry) {
    if (entry.disposed) return;
    const sessionId = entry.agent.session.id;
    const writable =
      !isSubagent(entry.agent) &&
      repository.permissionOf(cachedContext(sessionId)).agentPermission !== 'deny';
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

  const attach = (agent) => {
    if (attached.has(agent)) return;
    const sessionId = agent.session.id;
    sessions.warm(sessionId);
    const entry = { agent, writable: false, removeSection: null, writeDispose: null };
    const dispose = agent.ctx.effect(() => {
      const gate = installContextGate(
        agent,
        () => repository.snapshot(cachedContext(sessionId)).effective,
      );
      const removeLookup = registerLookup(agent);
      void contextFor(sessionId).then(() => synchronize(entry));
      const removeSessionListener =
        typeof agent.ctx.on === 'function'
          ? agent.ctx.on('session/event', (session, event) => {
              if (session !== agent.session || sessions.hasMigrated(sessionId)) return;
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
    sessions.forget(agent.session.id);
    sessionLocales.delete(agent.session.id);
    attached.delete(agent);
  });
  for (const agent of ctx.agents.list()) attach(agent);
  ctx.effect(() => async () => {
    const entries = [...attached.values()];
    attached.clear();
    await Promise.all(entries.map((entry) => entry.dispose?.()));
  });
}
