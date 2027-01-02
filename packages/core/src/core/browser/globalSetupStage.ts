import { createRsbuild, logger as RsbuildLogger } from '@rsbuild/core';
import type {
  EntryInfo,
  InternalContext,
  InternalProjectContext,
  ProjectEntries,
} from '../../types';
import { isDebug, resolveShardedEntries } from '../../utils';
import { fromSerializedError } from '../../utils/error';
import { shouldRunGlobalSetup, runGlobalSetup } from '../execution/globalSetup';
import {
  buildRsbuildEnvironments,
  getRsbuildEnvironmentConfig,
  initModifyRstestConfigHooks,
} from '../config/modifyRstestConfig';
import { getProjectEntries } from '../execution/projectPlan';
import { pluginBasic } from '../plugins/basic';
import { pluginEntryWatch } from '../plugins/entry';
import { pluginExternal } from '../plugins/external';
import { pluginExternalImportLocation } from '../plugins/externalImportLocation';
import { pluginIgnoreResolveError } from '../plugins/ignoreResolveError';
import { createMockRuntimePlugin } from '../plugins/mockRuntime';
import { createRsbuildServer, hostServerConfig } from '../build/rsbuild';
import { createSetupFileState } from '../config/setupFileState';

export type BrowserGlobalSetupStageResult = {
  /**
   * Merged env change-set the browser projects' globalSetup applied to the
   * run context (later projects win). `undefined` when no setup ran,
   * so the browser wire stays byte-identical to a run without globalSetup.
   */
  env?: Record<string, string | undefined>;
  /** Setup failures; when non-empty the browser cycle must be skipped. */
  errors: Error[];
};

const emptyEntries = async () => ({});

/**
 * Core-owned pre-cycle globalSetup stage for browser projects.
 *
 * Browser projects never flow through the node Rsbuild instance, so their
 * `globalSetup` files get a dedicated one-shot node-target compile here —
 * created only when a browser project declares `globalSetup` and either has
 * at least one test entry or starts a watch session.
 * Setups run host-side in the same forked worker node projects use; teardown
 * callbacks queue into the shared `runGlobalTeardown` drain.
 *
 * Hook-added config is visible here: the planner's config-hook discovery has
 * already fired the browser `modifyRstestConfig` hooks and re-resolved the
 * plan by the time any run shape reaches this stage, so `globalSetup` entries
 * a hook added — and hook-added test files in an otherwise-empty project —
 * are honored. The public `global-setup` docs state the same guarantee; keep
 * the two in step.
 *
 * The stage also replays those plugin callbacks (`nodeGlobalSetupCompile`)
 * against the shared project objects and temporarily writes `federation` and
 * `outputModule` onto them, restoring both in a `finally`; `outputModule` is
 * saved explicitly rather than re-derived from `federation`.
 *
 * Known limitation: browser projects share one run cycle, so any project's
 * setup failure skips the whole browser cycle (node isolates failures per
 * project). Exit code and error reporting still surface the failure.
 *
 */
export async function runBrowserGlobalSetupStage(
  context: InternalContext,
  browserProjects: InternalProjectContext[],
  {
    entriesCache,
    watch,
  }: {
    /** Watch sessions outlive the initial file set; non-watch keeps the no-entries gate. */
    watch?: boolean;
    /**
     * The plan's entries, already narrowed to the shard slice, so the "no
     * running tests -> no globalSetup" gate reuses the plan's glob instead of
     * re-walking the fs. When present it is authoritative — an absent project
     * means zero entries, not "look it up". Optional because `listTests.ts`
     * reaches this stage without a resolved plan; every run shape comes through
     * the one assembly in `runTests.ts` and always passes it.
     */
    entriesCache?: Map<string, ProjectEntries>;
  },
): Promise<BrowserGlobalSetupStageResult> {
  // Shard-aware outside watch: the run path passes the plan's
  // shard-narrowed cache; a list without one resolves the same sharded map the
  // browser controller will use, so a project whose shard slice is empty never
  // runs its globalSetup. Only an unsharded list falls back to a per-project
  // glob.
  const gateEntries = entriesCache ?? (await resolveShardedEntries(context));

  const candidates = (
    await Promise.all(
      browserProjects.map(async (project) => {
        if (
          !project.normalizedConfig.globalSetup.length ||
          project._globalSetups
        ) {
          return undefined;
        }
        // Non-watch keeps the "no running tests -> no globalSetup" gate,
        // honoring include/exclude, CLI file filters, and sharding.
        const entries = gateEntries
          ? (gateEntries.get(project.environmentName)?.entries ?? {})
          : await getProjectEntries({
              context,
              project,
              fileFilters: context.fileFilters,
            });
        const entryCount = Object.keys(entries).length;
        return watch || entryCount > 0 ? { project, entryCount } : undefined;
      }),
    )
  ).filter((candidate) => candidate !== undefined);

  if (candidates.length === 0) {
    return { errors: [] };
  }

  const savedConfigs = candidates.map(({ project }) => ({
    project,
    federation: project.normalizedConfig.federation,
    outputModule: project.outputModule,
  }));
  try {
    return await compileAndRunGlobalSetup(context, candidates, watch);
  } finally {
    for (const { project, federation, outputModule } of savedConfigs) {
      project.normalizedConfig.federation = federation;
      project.outputModule = outputModule;
    }
  }
}

async function compileAndRunGlobalSetup(
  context: InternalContext,
  candidates: { project: InternalProjectContext; entryCount: number }[],
  watch: boolean | undefined,
): Promise<BrowserGlobalSetupStageResult> {
  const candidateProjects = candidates.map(({ project }) => project);
  const setupFileState = createSetupFileState();
  setupFileState.refresh({
    setupProjects: [],
    globalSetupProjects: candidateProjects,
  });

  const { dev = {} } = context.normalizedConfig;
  RsbuildLogger.level = isDebug ? 'verbose' : 'error';

  // Same plugin set the node-target related-test graph build uses; entries are
  // fed exclusively from the globalSetup file map (source/setup maps stay
  // empty), so the compile covers the globalSetup files exactly. Pool- and
  // instrumentation-only plugins (cache control, inspect, coverage) are
  // omitted — globalSetup files are coverage-excluded on the node path too.
  const rsbuildInstance = await createRsbuild({
    callerName: 'rstest',
    config: {
      root: context.rootPath,
      server: { ...hostServerConfig },
      dev: {
        hmr: false,
        liveReload: false,
        writeToDisk: dev.writeToDisk || isDebug,
      },
      environments: buildRsbuildEnvironments(
        candidateProjects,
        getRsbuildEnvironmentConfig,
      ),
      plugins: [
        pluginBasic(context),
        pluginIgnoreResolveError,
        pluginExternalImportLocation,
        createMockRuntimePlugin(candidateProjects),
        pluginEntryWatch({
          globTestSourceEntries: emptyEntries,
          setupFiles: setupFileState.setupFiles,
          globalSetupFiles: setupFileState.globalSetupFiles,
          virtualModules: setupFileState.virtualModules,
          context,
          isWatch: false,
        }),
        pluginExternal(context),
      ],
    },
  });

  initModifyRstestConfigHooks(
    context,
    rsbuildInstance,
    candidateProjects,
    candidateProjects,
    {
      nodeGlobalSetupCompile: true,
    },
  );

  const { getRsbuildStats, closeServer } = await createRsbuildServer({
    isWatchMode: false,
    rsbuildInstance,
    globTestSourceEntries: emptyEntries,
    setupFiles: setupFileState.setupFiles,
    globalSetupFiles: setupFileState.globalSetupFiles,
  });

  // Materialize compiled assets before closing the server so no compiler
  // lingers while user setup code runs.
  let prepared: {
    project: InternalProjectContext;
    entryCount: number;
    globalSetupEntries: EntryInfo[];
    assetFiles: Record<string, Buffer>;
    sourceMaps: Record<string, string>;
  }[];
  try {
    prepared = await Promise.all(
      candidates.map(async ({ project, entryCount }) => {
        const { globalSetupEntries, getAssetFiles, getSourceMaps } =
          await getRsbuildStats({
            environmentName: project.environmentName,
          });
        const files = globalSetupEntries.flatMap((e) => e.files!);
        const [assetFiles, sourceMaps] = await Promise.all([
          getAssetFiles(files),
          getSourceMaps(files),
        ]);
        return {
          project,
          entryCount,
          globalSetupEntries,
          assetFiles,
          sourceMaps,
        };
      }),
    );
  } finally {
    await closeServer();
  }

  const envOverlay: Record<string, string | undefined> = {};
  const errors: Error[] = [];
  let ranAnySetup = false;

  for (const item of prepared) {
    if (
      !shouldRunGlobalSetup(
        item.project,
        watch ? Math.max(1, item.entryCount) : item.entryCount,
        item.globalSetupEntries.length,
      )
    ) {
      continue;
    }
    const {
      success,
      errors: setupErrors,
      envChanges,
    } = await runGlobalSetup(context, item.project, {
      globalSetupEntries: item.globalSetupEntries,
      assetFiles: item.assetFiles,
      sourceMaps: item.sourceMaps,
      interopDefault: true,
      outputModule: item.project.outputModule,
      federation: item.project.normalizedConfig.federation,
    });
    if (success) {
      ranAnySetup = true;
      Object.assign(envOverlay, envChanges);
    } else {
      errors.push(...(setupErrors ?? []).map(fromSerializedError));
    }
  }

  return {
    env: ranAnySetup ? envOverlay : undefined,
    errors,
  };
}
