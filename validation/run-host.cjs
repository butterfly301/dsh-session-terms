const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { registerHooks } = require('node:module');
const { load, installServices, installLoop, parentURL } = require('./host-services.cjs');
// The real application installs equivalent package fallback hooks during boot.
// This isolated test redirects shipped imports without editing node_modules.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/') || specifier === 'zod')
      return next(specifier, { ...context, parentURL });
    return next(specifier, context);
  },
});

(async () => {
  const { Context } = await load('cordis');
  const { LlmAdapter, createUserMessage } = await load('dsh-llm');
  const host = await import(pathToFileURL(path.join(__dirname, '..', 'index.js')).href);
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-terms-host-'));
  console.log('temporary storage', temp);
  const requests = [];

  // Seed v2 data, upgrade in place, then stop at the target-only write boundary.
  async function seedInterruptedMove(ctx) {
    const { defineDomain } = await load('dsh-storage-domain');
    const { moves, ...tables } = host.termsDomain.tables;
    const domain = await ctx.storageDomain.open(
      defineDomain({ ...host.termsDomain, version: 2, compatibleVersions: [1], tables }),
    );
    const from = Buffer.from('project:probe').toString('base64url');
    const to = Buffer.from('global:default').toString('base64url');
    const term = { id: 'interrupted', name: 'Probe', note: 'before', order: 0, version: 1 };
    await domain.table('projects').put(from, { revision: 1, terms: [term] });
    await domain.close();
    const current = await ctx.storageDomain.open(host.termsDomain);
    assert.equal(current.table('projects').get(from).terms[0].id, term.id);
    await current.table('moves').put('pending', {
      from: 'projects:' + from,
      to: 'globals:' + to,
      sourceRevision: 1,
      targetRevision: 0,
      termId: term.id,
      existed: false,
    });
    await current.table('globals').put(to, { revision: 1, terms: [{ ...term, version: 2 }] });
    await current.close();
  }
  async function open(seed = false) {
    const ctx = new Context();
    await installServices(ctx, ['dsh-commands', 'dsh-storage']);
    await ctx.plugin(await load('dsh-storage-json'), { root: temp });
    await ctx.plugin(await load('dsh-storage-domain'), { backend: 'json' });
    class Mock extends LlmAdapter {
      async *stream(request) {
        requests.push(request);
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
    ctx.llm.registerAdapter(['host-validation'], new Mock());
    await installLoop(ctx);
    if (seed) await seedInterruptedMove(ctx);
    await ctx.plugin(host);
    return ctx;
  }
  let ctx;
  const readSchemas = (agent) =>
    ctx.tools.schemas ? ctx.tools.schemas(agent) : ctx.tools.getAll(agent);
  const makeAgent = async (ctx, id) =>
    ctx.agents.create({
      sessionId: id,
      agentOptions: { provider: 'host-validation', model: 'local' },
    });
  const command = async (ctx, agent, action, payload = {}, sessionId = agent.session.id) => {
    const execution = await ctx.commands.execute(
      agent,
      '/session-terms ' + JSON.stringify({ sessionId, action, payload }),
      [],
      new AbortController().signal,
    );
    assert(execution, 'command must be registered');
    assert.equal(execution.result.kind, 'success', execution.result.text);
    return JSON.parse(execution.result.text);
  };
  try {
    ctx = await open(true);
    const errors = [];
    ctx.on('agent/error', (event) => errors.push(event.error));
    const a = await makeAgent(ctx, 'session/A:测试'),
      b = await makeAgent(ctx, 'session-B');
    const probe = await command(ctx, a.agent, 'getWorkspace', { projectId: 'probe' });
    assert.equal(probe.state.project.terms[0].id, 'interrupted');
    assert.deepEqual((await command(ctx, a.agent, 'get')).state.all, []);
    console.log('PASS v2 upgrade and recovery of interrupted move in real Host storage');
    const created = await command(ctx, a.agent, 'create', {
      name: '灯塔',
      note: '登录服务重构项目的代称',
      color: '#2868B4',
    });
    assert.equal(created.ok, true);
    assert.equal(created.state.all.length, 1);
    assert.equal((await command(ctx, b.agent, 'get')).state.all.length, 0);
    assert.equal((await command(ctx, a.agent, 'clear', {}, 'session-B')).ok, false);
    const duplicate = await command(ctx, a.agent, 'create', { name: '灯塔', note: '不得覆盖' });
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.code, 'duplicate-name');
    await command(ctx, a.agent, 'setExpanded', { expanded: true });
    const schemas = readSchemas(a.agent);
    assert(schemas.some((schema) => schema.name === 'session_terms_lookup'));
    assert.deepEqual(
      schemas.map((schema) => schema.name),
      ['session_terms_lookup'],
    );
    // Permission switches dynamically register and unregister write tools with real dsh-tools.
    assert.equal((await command(ctx, a.agent, 'setPermission', { permission: 'ask' })).ok, true);
    assert.deepEqual(
      readSchemas(a.agent).map((schema) => schema.name),
      [
        'session_terms_lookup',
        'session_terms_create',
        'session_terms_update',
        'session_terms_delete',
      ],
    );
    assert.equal((await command(ctx, a.agent, 'setPermission', { permission: 'allow' })).ok, true);
    assert.equal(readSchemas(a.agent).length, 4);
    assert.equal((await command(ctx, a.agent, 'setPermission', { permission: 'deny' })).ok, true);
    assert.deepEqual(
      readSchemas(a.agent).map((schema) => schema.name),
      ['session_terms_lookup'],
    );
    // Cross-scope move into session must preserve expanded: true against real storageDomain Zod validation.
    const globalCreated = await command(ctx, a.agent, 'create', {
      scope: 'global',
      name: '全局迁入',
      note: '跨层保留展开状态',
    });
    assert.equal(globalCreated.ok, true);
    const moved = await command(ctx, a.agent, 'move', {
      scope: 'global',
      targetScope: 'session',
      id: globalCreated.state.all.find((term) => term.scope === 'global').id,
    });
    assert.equal(moved.ok, true);
    assert.equal(moved.state.expanded, true);
    const before = requests.length;
    a.agent.followup(
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '灯塔进度' }],
      }),
    );
    await a.agent.whenIdle();
    assert.equal(errors.length, 0, errors.map((e) => e.stack).join('\n'));
    assert.equal(requests.length, before + 1);
    assert.equal(
      requests.at(-1).messages.filter((message) => message.source?.kind === 'session-terms').length,
      1,
    );
    // UI command data must stay outside model-visible messages.
    assert(
      !requests.at(-1).messages.some((message) => JSON.stringify(message).includes('不得覆盖')),
    );
    await a.dispose();
    await b.dispose();
    await ctx.fiber.dispose();
    ctx = undefined;
    ctx = await open();
    const restored = await makeAgent(ctx, 'session/A:测试');
    const state = (await command(ctx, restored.agent, 'get')).state;
    assert.equal(state.all[0].name, '灯塔');
    assert.equal(state.all[0].note, '登录服务重构项目的代称');
    assert.equal(state.all[0].color, '#2868b4');
    assert.equal(state.all[1].name, '全局迁入');
    assert.equal(state.expanded, true);
    const fork = await makeAgent(ctx, 'fork-new-session');
    assert.equal((await command(ctx, fork.agent, 'get')).state.all.length, 0);
    await fork.dispose();
    await restored.dispose();
    console.log(
      'PASS real Host commands, isolation, read-only tool, model admission and durable reopen',
    );
  } finally {
    await ctx?.fiber.dispose();
    assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
    assert(path.basename(temp).startsWith('dsh-terms-host-'));
    await fs.rm(temp, { recursive: true, force: true });
    try {
      await fs.access(temp);
      throw Error('temporary storage remains');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    console.log('temporary storage removed', temp);
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
