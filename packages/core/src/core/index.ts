import type { LoadConfigResult } from '@rsbuild/core';
import type {
  ListCommandCollectOptions,
  Project,
  RstestCommand,
  RstestConfig,
  RstestInstance,
} from '../types';
import { Rstest } from './rstest';

type CoreRstestInstance = Omit<RstestInstance, 'context'> & {
  context: Rstest;
};

export function createRstest(
  {
    result,
    projects,
    trace,
    cwd = process.cwd(),
    cliRoot,
    embedded = false,
    initializeReporters,
  }: {
    result: LoadConfigResult<RstestConfig>;
    projects: Project[];
    trace?: boolean;
    /** Working directory; defaults to `process.cwd()`. */
    cwd?: string;
    /** Explicit CLI `--root` directory, when provided. */
    cliRoot?: string;
    /**
     * When true, Rstest won't install `process.on('exit' | 'SIG*')` handlers
     * or stdin shortcuts. Set by the `@rstest/core/api` adapter.
     */
    embedded?: boolean;
    /** Internal metadata contexts normalize config without creating reporters. */
    initializeReporters?: boolean;
  },
  command: RstestCommand,
  fileFilters?: string[],
): CoreRstestInstance {
  const context = new Rstest(
    {
      cwd,
      cliRoot,
      command,
      fileFilters,
      configFilePath: result.filePath ?? undefined,
      configFileDependencies: result.dependencies,
      projects,
      trace,
      embedded,
      initializeReporters,
    },
    result.content,
  );

  const runTests = async (): Promise<void> => {
    const { runTests } = await import('./runTests');
    await runTests(context);
  };

  const listTests = async (options: ListCommandCollectOptions) => {
    const { listTests } = await import('./listTests');
    return listTests(context, options);
  };

  const mergeReports = async (options?: {
    path?: string;
    cleanup?: boolean;
  }): Promise<void> => {
    const { mergeReports } = await import('./mergeReports');
    await mergeReports(context, options);
  };

  return {
    context,
    runTests,
    listTests,
    mergeReports,
  };
}
