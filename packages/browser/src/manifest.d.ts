declare module '__rstest_virtual_browser_manifest__' {
  /** Project configuration from manifest */
  export type ManifestProjectConfig = {
    name: string;
    environmentName: string;
    projectRoot: string;
  };

  /** Test context for a project */
  export type ManifestTestContext = {
    getTestKeys: () => string[];
    loadTest: (key: string) => Promise<unknown>;
    projectRoot: string;
  };

  /** All projects configuration (multi-project support) */
  export const projects: ManifestProjectConfig[];

  /** Setup loaders for each project, keyed by project name */
  export const projectSetupLoaders: Record<
    string,
    Array<() => Promise<unknown>>
  >;

  /** Test contexts for each project, keyed by project name */
  export const projectTestContexts: Record<string, ManifestTestContext>;
}
