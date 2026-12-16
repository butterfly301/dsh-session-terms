// The plugin receives these modules from DSH, not from the local Node installation.
declare module '@deepseek-ai/dsh-storage-domain' {
  export function domainTable<T>(schema: T): T;
  export function defineDomain<
    T extends {
      name: string;
      version: number;
      compatibleVersions: number[];
      layout: 'per-record';
      tables: Record<string, unknown>;
    },
  >(domain: T): T;
}
declare module '@deepseek-ai/dsh-tools' {
  export function defineTool<
    T extends {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
      output: { schema: { type: string }; render: Function };
      execute: Function;
    },
  >(descriptor: T): T;
}
declare module 'session-terms:locales' {
  const resources: { dictionaries: Record<string, Record<string, string>>; errorCodes: string[] };
  export default resources;
}
declare module '*.css' {
  const css: string;
  export default css;
}

interface ClientDeclaration {
  id: string;
  factory(resolve: (name: string) => unknown): { inject: string[]; apply(ctx: unknown): unknown };
}
interface Window {
  __ModuleLoader__: { load(declaration: ClientDeclaration): void };
  colorFixture: object;
}
interface FixtureCommand {
  description: string;
  input: { hint: string };
  handler(input: {
    agent: unknown;
    rawInput: string;
    signal?: AbortSignal;
  }): Promise<{ kind: string; text: string }>;
}
