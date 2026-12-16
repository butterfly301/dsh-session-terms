const fsSync = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const root =
  process.env.DSH_VERIFY_MODULES ||
  (process.env.DSH_INSTALL_DIR && path.dirname(process.env.DSH_INSTALL_DIR)) ||
  path.join(
    path.dirname(process.execPath),
    'resources',
    'app.asar',
    'dsh',
    'node_modules',
    '@deepseek-ai',
  );
const parentURL = pathToFileURL(path.join(root, 'dsh', 'package.json')).href;
const installedRequire = createRequire(parentURL);
const load = (name) => import(pathToFileURL(installedRequire.resolve(`@deepseek-ai/${name}`)).href);

const splitSessions = fsSync.existsSync(path.join(root, 'dsh-session-store'));
async function installServices(ctx, extras = []) {
  for (const name of [
    'dsh-llm',
    ...(splitSessions ? ['dsh-session-store', 'dsh-session-data-persisted'] : ['dsh-session']),
    'dsh-session-projection',
    'dsh-system-prompt',
    'dsh-tools',
    'dsh-agent',
    ...extras,
  ]) {
    const module = await load(name);
    await ctx.plugin(module.default ?? module, name === 'dsh-system-prompt' ? {} : undefined);
  }
  await ctx.plugin(
    await load(
      fsSync.existsSync(path.join(root, 'dsh-tool-registry-native'))
        ? 'dsh-tool-registry-native'
        : 'dsh-tool-executor-native',
    ),
  );
}
async function installLoop(ctx) {
  await ctx.plugin((await load('dsh-agent-loop')).default, splitSessions ? {} : { agents: [] });
}
module.exports = {
  installedRequire,
  load,
  installServices,
  installLoop,
  parentURL,
  root,
  splitSessions,
};
