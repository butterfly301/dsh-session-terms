import { readdir, mkdir, mkdtemp, copyFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

/** Freeze a cloned JSON value the way the Host's tools pipeline does. */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

const zodDouble = `
const schema = (validate = () => true) => ({
  parse(value) { if (!validate(value)) throw Error('schema validation details'); return value; },
  min(size) { return schema(value => validate(value) && value.length >= size); },
  max(size) { return schema(value => validate(value) && value.length <= size); },
  length(size) { return schema(value => validate(value) && value.length === size); },
  regex(pattern) { return schema(value => validate(value) && pattern.test(value)); },
  int() { return this; }, positive() { return this; }, nonnegative() { return this; },
  optional() { return schema(value => value === undefined || validate(value)); },
  nullable() { return schema(value => value === null || validate(value)); },
  strict() { return this; },
});
export const z = {
  string: () => schema(value => typeof value === 'string'),
  number: () => schema(),
  boolean: () => schema(value => typeof value === 'boolean'),
  record: () => schema(),
  unknown: () => schema(),
  array: item => schema(value => {
    if (!Array.isArray(value)) return false;
    try { for (const entry of value) item.parse(entry); return true; } catch { return false; }
  }),
  enum: values => schema(value => values.includes(value)),
  object: fields => {
    const make = all => {
      const built = schema(value => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
        if (Object.keys(value).some(key => !(key in all))) return false;
        try { for (const key of Object.keys(all)) all[key].parse(value[key]); return true; } catch { return false; }
      });
      built.extend = extra => make({ ...all, ...extra });
      return built;
    };
    return make(fields);
  },
};`;
const asModule = (source) => `data:text/javascript,${encodeURIComponent(source)}`;

function dictionary(language) {
  return {
    meta: { title: `${language}:title`, description: `${language}:description` },
    ui: { sidebarTitle: `${language}:sidebarTitle`, terms: `${language}:terms` },
    errors: {},
    host: {
      commandDescription: `${language}:commandDescription`,
      commandHint: `${language}:commandHint`,
      guidance: `${language}:guidance`,
      guidanceWritable: `${language}:guidanceWritable`,
      lookupDescription: `${language}:lookupDescription`,
      createDescription: `${language}:createDescription`,
      updateDescription: `${language}:updateDescription`,
      deleteDescription: `${language}:deleteDescription`,
      noMatches: `${language}:noMatches`,
      moreResults: `${language}:moreResults {count}`,
      noPermission: `${language}:noPermission`,
      rejected: `${language}:rejected`,
      deletedOne: `${language}:deletedOne`,
      projectNotFound: `${language}:projectNotFound`,
      scope: {
        session: `${language}:scopeSession`,
        project: `${language}:scopeProject`,
        global: `${language}:scopeGlobal`,
      },
      impact: { project: `${language}:impactProject`, global: `${language}:impactGlobal` },
    },
  };
}

export async function withFixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-terms-host-'));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Open the real Host entry with dependency doubles.
 * @param {string} root - fixture directory created by withFixture.
 * @param {string} defaultLocale - locale/config.json default.
 * @param {Map<string, {time: number, text: string}>} openings - first user messages per session.
 * @param {{agents?: object[], permission?: string,workspaces?:object[], sessionPersistence?:{list:Function}}} options
 */
export async function openHost(root, defaultLocale, openings = new Map(), options = {}) {
  await mkdir(join(root, 'src'));
  await mkdir(join(root, 'locale'));
  await copyFile(new URL('../index.js', import.meta.url), join(root, 'index.mjs'));
  for (const name of await readdir(new URL('../src/', import.meta.url)))
    if (name.endsWith('.mjs'))
      await copyFile(new URL(`../src/${name}`, import.meta.url), join(root, 'src', name));
  await writeFile(
    join(root, 'locale', 'config.json'),
    JSON.stringify({ defaultLocale }, null, 2),
    'utf8',
  );
  for (const language of ['en', 'fr', 'es', 'zh'])
    await writeFile(
      join(root, 'locale', `${language}.json`),
      JSON.stringify(dictionary(language), null, 2),
      'utf8',
    );
  const hostURL = pathToFileURL(join(root, 'index.mjs')).href;
  const doubles = {
    zod: zodDouble,
    '@deepseek-ai/dsh-storage-domain':
      'export const defineDomain = value => value; export const domainTable = value => value;',
    '@deepseek-ai/dsh-tools': 'export const defineTool = value => value;',
    './src/context.mjs': 'export const installContextGate = () => ({ dispose() {} });',
  };
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (
        context.parentURL?.startsWith(new URL('.', hostURL).href) &&
        Object.hasOwn(doubles, specifier)
      )
        return { url: asModule(doubles[specifier]), shortCircuit: true };
      return next(specifier, context);
    },
  });
  let host;
  try {
    host = await import(hostURL);
  } finally {
    hook.deregister();
  }
  let failure;
  function makeTable() {
    const store = new Map();
    return {
      store,
      get(key) {
        if (failure) throw failure;
        return store.get(key);
      },
      async put(key, value) {
        if (failure) throw failure;
        store.set(key, value);
      },
      async delete(key) {
        if (failure) throw failure;
        return store.delete(key);
      },
      async deleteMany(keys) {
        let removed = 0;
        for (const key of keys) removed += store.delete(key) ? 1 : 0;
        return removed;
      },
      keys: () => store.keys(),
      entries: () => store.entries(),
      get size() {
        return store.size;
      },
    };
  }
  const tables = {
    sessions: makeTable(),
    projects: makeTable(),
    globals: makeTable(),
    settings: makeTable(),
    moves: makeTable(),
  };
  /** @type {FixtureCommand} */
  let command;
  let section;
  const tools = new Map();
  const makeAgent = (id = 'session-A', header = {}) => ({
    session: { id, header },
    ctx: {
      effect(callback) {
        return callback();
      },
      systemPrompt: {
        section(value) {
          section = value;
          return () => {};
        },
      },
      tools: {
        register(value) {
          const key = `${id}:${value.name}`;
          // The Host freezes tool arguments before execute; mirror that here so
          // a plugin that edits its input fails in tests, not only in DSH.
          const registered = {
            ...value,
            async execute(args, exec) {
              return value.execute(deepFreeze(structuredClone(args ?? {})), exec);
            },
          };
          tools.set(key, registered);
          return () => {
            if (tools.get(key) === registered) tools.delete(key);
          };
        },
      },
    },
  });
  const specs = options.agents ?? [{ id: 'session-A', header: {} }];
  const agents = specs.map((spec) => makeAgent(spec.id, spec.header ?? {}));
  const workspaces = options.workspaces ?? [];
  const ctx = new Proxy(
    {
      storageDomain: {
        async open(domain) {
          return {
            table: (name) => {
              const raw = tables[name];
              const tableSchema = domain?.tables?.[name];
              if (!tableSchema) return raw;
              return {
                ...raw,
                async put(key, value) {
                  tableSchema.parse(value);
                  return raw.put(key, value);
                },
              };
            },
            close() {},
          };
        },
      },
      effect() {},
      on() {},
      commands: {
        register(value) {
          command = value;
        },
      },
      agents: { list: () => agents },
      sessionPersistence: options.sessionPersistence,
      workspaceRegistry: { list: () => workspaces },
      sessionQuery: {
        async observeSession(sessionId) {
          const opening = openings.get(sessionId);
          return {
            events:
              opening === undefined
                ? []
                : [
                    {
                      type: 'user/message',
                      time: opening.time,
                      data: {
                        source: { kind: 'user' },
                        content: [{ type: 'text', text: opening.text }],
                      },
                    },
                  ],
            [Symbol.dispose]() {},
          };
        },
      },
      get(name) {
        return this[name];
      },
    },
    {
      get(target, key) {
        if (key === 'locale') throw Error('cannot get property locale without inject');
        return target[key];
      },
    },
  );
  await host.apply(ctx);
  return {
    command,
    tools,
    toolFor(agent, name = 'session_terms_lookup') {
      return tools.get(`${agent.session.id}:${name}`);
    },
    get tool() {
      return tools.get('session-A:session_terms_lookup');
    },
    get section() {
      return section;
    },
    agent: agents[0],
    agents,
    domain: host.termsDomain,
    observe(sessionId, opening) {
      openings.set(sessionId, opening);
    },
    setFailure(error) {
      failure = error;
    },
    request(agent, action, payload = {}, locale = undefined) {
      return command.handler({
        agent,
        rawInput: JSON.stringify({ action, payload, ...(locale ? { locale } : {}) }),
      });
    },
  };
}
