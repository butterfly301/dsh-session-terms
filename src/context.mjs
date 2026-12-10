import { randomUUID } from 'node:crypto';
import { matchTerms, previewNote, renderContext, SOURCE_KIND, CONTEXT_TOOLS } from './terms.mjs';

// Version-bound admission integration, verified against DSH 0.2.2-rc.3.
// There is no public final-admission event. agent.inject() queues a later step
// and cannot repair the current request after route preparation or retry.
// Keep the refresh probe isolated: context callbacks are not a general
// final-admission extension contract.
export function installContextGate(agent, getTerms) {
  const disposers = [];
  const state = { active: false, turn: undefined, matchedIds: new Set(), appended: 0, checks: 0 };
  let stepTerms = [];
  let stepSignal;
  let disposed = false;
  const assemblyContexts = new WeakSet();
  const pending = new Map();
  const makeMessage = (term) => ({
    id: randomUUID(),
    role: 'user',
    source: { kind: SOURCE_KIND },
    content: [{ type: 'text', text: entryText(term) }],
  });
  const textOf = (message) =>
    message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
  const entryText = renderContext;
  // Lookup results are quoted back as entries. Older hosts wrote an id with
  // every entry; brief listings carry only the name and note, so identity is
  // the pair. Both shapes are read by field.
  const entryOf = (text) => {
    try {
      const entry = JSON.parse(text);
      if (entry === null || typeof entry !== 'object') return undefined;
      if (typeof entry.name !== 'string' || typeof entry.note !== 'string') return undefined;
      if (entry.id !== undefined && typeof entry.id !== 'string') return undefined;
      return entry;
    } catch {
      return undefined;
    }
  };
  const sameEntry = (entry, term) => entry.name === term.name && entry.note === term.note;
  /** The note a plain `name: note` listing line carries, if it belongs to `term`. */
  const noteOfLine = (line, term) => {
    if (line === term.name) return '';
    if (!line.startsWith(`${term.name}: `)) return undefined;
    return line.slice(term.name.length + 2);
  };
  const matchesPrefix = (text, name) =>
    text === name || text.startsWith(`${name}: `) || text.startsWith(`${name}\n`);
  const belongsToTerm = (text, term, allTerms) => {
    let best = '';
    for (const candidate of [term.name, ...(allTerms ?? []).map((item) => item.name)]) {
      if (candidate.length > best.length && matchesPrefix(text, candidate)) best = candidate;
    }
    return best === term.name;
  };
  // Whether the current version of one term is already present in the effective
  // context. Compare the latest entry for this term so reverting a note also
  // supersedes newer context, without exposing revision metadata to the model.
  const hasTerm = (messages, term, allTerms) => {
    const text = entryText(term);
    const lookupCalls = new Set(
      messages.flatMap((message) =>
        message.role === 'assistant'
          ? message.content
              .filter((block) => block.type === 'tool-call' && CONTEXT_TOOLS.includes(block.name))
              .map((block) => block.id)
          : [],
      ),
    );
    for (const message of messages.toReversed()) {
      if (message.source?.kind === SOURCE_KIND) {
        const raw = textOf(message);
        const entry = entryOf(raw);
        if (entry !== undefined) {
          if (entry.name !== term.name) continue;
          return sameEntry(entry, term);
        }
        if (!belongsToTerm(raw, term, allTerms)) continue;
        return raw === text;
      }
      const queried =
        message.role === 'tool' && !message.isError && lookupCalls.has(message.toolCallId);
      if (!queried) continue;
      for (const block of message.content.toReversed()) {
        if (block.type !== 'text') continue;
        const entry = entryOf(block.text);
        if (entry !== undefined) {
          if (entry.name !== term.name) continue;
          return sameEntry(entry, term);
        }
        for (const line of block.text.split('\n')) {
          const note = noteOfLine(line, term);
          if (note === undefined) continue;
          return note === term.note || note === previewNote(term.note);
        }
      }
    }
    return false;
  };
  disposers.push(
    agent.ctx.on('agent/pre-step', async (input, next) => {
      if (disposed) return next();
      if (state.turn !== input.turn) {
        state.turn = input.turn;
        state.matchedIds.clear();
      }
      for (const message of input.messages) {
        if (message.source.kind !== 'user') continue;
        const text = textOf(message);
        for (const term of matchTerms(text, getTerms())) state.matchedIds.add(term.id);
      }
      const decision = await next();
      if (disposed || decision.kind !== 'enter') return decision;
      stepSignal = input.signal;
      stepTerms = getTerms()
        .filter((term) => state.matchedIds.has(term.id))
        .map((term) => ({ ...term }));
      pending.clear();
      const existing = agent.session.deriveMessages();
      const additions = [];
      const allTerms = getTerms();
      for (const term of stepTerms) {
        if (hasTerm(existing, term, allTerms)) continue;
        const message = makeMessage(term);
        pending.set(message.id, term.id);
        additions.push(message);
      }
      return { ...decision, messages: [...decision.messages, ...additions] };
    }),
  );
  disposers.push(
    agent.ctx.on('session/event', (session, event) => {
      if (session !== agent.session) return;
      if (event.type === 'step/start') state.active = true;
      if (event.type === 'user/message' && event.data.source?.kind === SOURCE_KIND) {
        pending.delete(event.data.id);
        state.appended++;
      }
      if (event.type === 'step/end' || event.type === 'turn/end') {
        state.active = false;
        pending.clear();
      }
    }),
  );
  disposers.push(
    // assemble() resolves variables before context providers; refreshContext()
    // reuses accepted variables and does not call them. Mark the actual object
    // so previews remain read-only even when they reuse the active signal.
    agent.ctx.systemPrompt.variable('session_terms_assembly_guard', (context) => {
      assemblyContexts.add(context);
      return undefined;
    }),
  );
  disposers.push(
    agent.ctx.systemPrompt.context({
      name: 'session-terms:admission-probe',
      order: 22000,
      required: true,
      interpolate: false,
      text(context) {
        // rc.3 refresh has the accepted signal, no toolSet, and a fresh context
        // object. This is version-bound and does not make arbitrary direct
        // refreshContext() calls or later providers into safe admission hooks.
        if (
          disposed ||
          assemblyContexts.has(context) ||
          !state.active ||
          context.signal !== stepSignal ||
          context.signal?.aborted ||
          context.toolSet !== undefined
        )
          return '';
        state.checks++;
        const messages = agent.session.deriveMessages();
        const allTerms = getTerms();
        for (const term of stepTerms) {
          if ([...pending.values()].includes(term.id)) continue;
          // Only an intact, plugin-sourced entry counts; summaries and user
          // copies do not prove presence.
          if (hasTerm(messages, term, allTerms)) continue;
          agent.session.append('user/message', makeMessage(term), { surfaceOp: 'append' });
        }
        return '';
      },
    }),
  );
  return {
    state,
    dispose: async () => {
      disposed = true;
      state.active = false;
      state.matchedIds.clear();
      stepTerms = [];
      stepSignal = undefined;
      pending.clear();
      for (const dispose of disposers.splice(0).toReversed()) await dispose();
    },
  };
}
