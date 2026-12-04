import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Rsbuild, Rspack } from 'rstack/lib';

type PackageLicenseMeta = {
  name: string;
  license?: string | null;
  licenseText?: string | null;
  repository?: string;
};

type LicenseGroup = {
  packages: PackageLicenseMeta[];
  normalizedText: string;
};

type PluginLicenseOptions = {
  /** Markdown file inserted before third-party licenses (e.g. adapted source notices). */
  additionalSectionPath?: URL;
  /** Raw `webpack-license-plugin` JSON manifests to merge (e.g. from `@rstest/browser-ui`). */
  additionalLicenseFiles?: readonly string[];
};

type WebpackLicensePluginCtor =
  (typeof import('webpack-license-plugin'))['default'];

export const RAW_LICENSE_FILENAME = 'oss-licenses.json';

const ROOT_LICENSE_URL = new URL('../LICENSE', import.meta.url);
const COLLECTOR_ASSET = '__rstest_license_collector__.json';

const isWatchBuild = () => process.argv.includes('--watch');
const isInternalPackage = (name: string) => name.startsWith('@rstest/');

const collectPackages = (
  target: Map<string, PackageLicenseMeta>,
  packages: readonly PackageLicenseMeta[],
) => {
  for (const pkg of packages) {
    if (!isInternalPackage(pkg.name) && !target.has(pkg.name)) {
      target.set(pkg.name, pkg);
    }
  }
};

const formatLicenseTitle = (
  licenseId: string | null | undefined,
  repositoryUrl?: string,
) => {
  const id = licenseId ?? 'undefined';
  return `Licensed under ${id} license${
    repositoryUrl ? ` in the repository at ${repositoryUrl}` : ''
  }.`;
};

const normalizeLicenseText = (
  licenseText: string | null | undefined,
): string =>
  licenseText
    ? licenseText
        .replace(/\r\n|\r/g, '\n')
        .split('\n')
        .map((line) => line.trimEnd())
        .join('\n')
        .trim()
    : '';

const renderPackageGroup = (
  group: PackageLicenseMeta[],
  normalizedText: string,
) => {
  const blocks = [`### ${group.map((pkg) => pkg.name).join(', ')}`];
  const licenseId = group[0]?.license;
  const repositories = [
    ...new Set(group.map((pkg) => pkg.repository).filter(Boolean)),
  ];

  if (repositories.length <= 1) {
    if (licenseId) {
      blocks.push(formatLicenseTitle(licenseId, repositories[0]));
    }
  } else {
    blocks.push(formatLicenseTitle(licenseId));
    blocks.push(
      group
        .filter((pkg) => pkg.repository)
        .map((pkg) => `- \`${pkg.name}\`: ${pkg.repository}`)
        .join('\n'),
    );
  }

  if (normalizedText) {
    blocks.push(
      normalizedText
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n'),
    );
  }

  return blocks.join('\n\n');
};

const renderLicenses = (
  packages: PackageLicenseMeta[],
  {
    packageName,
    baseLicense,
    additionalSection,
  }: {
    packageName: string;
    baseLicense: string;
    additionalSection?: string;
  },
) => {
  const sorted = [...packages].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );

  // Deduplicate packages whose license identifier and normalized license text
  // match byte-for-byte (e.g. monorepo siblings sharing identical copyright),
  // preserving every distinct copyright notice intact.
  const groups: LicenseGroup[] = [];
  const groupByKey = new Map<string, LicenseGroup>();

  for (const pkg of sorted) {
    const normalizedText = normalizeLicenseText(pkg.licenseText);
    if (!normalizedText) {
      groups.push({ packages: [pkg], normalizedText: '' });
      continue;
    }

    const key = `${pkg.license ?? ''}\0${normalizedText}`;
    const existing = groupByKey.get(key);
    if (existing) {
      existing.packages.push(pkg);
      continue;
    }

    const entry: LicenseGroup = { packages: [pkg], normalizedText };
    groupByKey.set(key, entry);
    groups.push(entry);
  }

  const sections = [baseLicense.trim()];
  if (additionalSection?.trim()) {
    sections.push(additionalSection.trim());
  }
  if (groups.length > 0) {
    const renderedGroups = groups
      .map((group) => renderPackageGroup(group.packages, group.normalizedText))
      .join('\n\n');
    sections.push(
      `## Third-party licenses\n\nThe following third-party packages are bundled into ${packageName}.\n\n${renderedGroups}`,
    );
  }

  return `${sections.join('\n\n')}\n`;
};

const createCollectPlugin = (
  WebpackLicensePlugin: WebpackLicensePluginCtor,
  collectedPackages: Map<string, PackageLicenseMeta>,
): Rspack.RspackPluginInstance => {
  // webpack-license-plugin always emits `outputFilename` as a compilation asset.
  // Collect metadata via `additionalFiles`, then drop the scratch asset before
  // emit so `onAfterBuild` is the sole writer of `LICENSE.md`.
  // `apply(compiler: unknown)` is typed loosely by webpack-license-plugin.
  const innerPlugin = new WebpackLicensePlugin({
    outputFilename: COLLECTOR_ASSET,
    excludedPackageTest: isInternalPackage,
    additionalFiles: {
      [COLLECTOR_ASSET]: (packages) => {
        collectPackages(collectedPackages, packages);
        return '';
      },
    },
  }) as Rspack.RspackPluginInstance;

  return {
    name: 'rstest:collect-license',
    apply(compiler) {
      innerPlugin.apply(compiler);
      compiler.hooks.thisCompilation.tap(
        'rstest:collect-license',
        (compilation) => {
          compilation.hooks.processAssets.tap(
            {
              name: 'rstest:collect-license',
              stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT,
            },
            () => {
              if (compilation.getAsset(COLLECTOR_ASSET)) {
                compilation.deleteAsset(COLLECTOR_ASSET);
              }
            },
          );
        },
      );
    },
  };
};

/**
 * Collects third-party licenses across every lib/environment built by Rslib or
 * Rsbuild, disables redundant per-chunk `*.LICENSE.txt` extraction, and writes
 * a single merged `LICENSE.md` once the build succeeds.
 */
export function pluginLicense({
  additionalSectionPath,
  additionalLicenseFiles = [],
}: PluginLicenseOptions = {}): Rsbuild.RsbuildPlugin {
  return {
    name: 'rstest:license',
    apply: 'build',
    async setup(api) {
      api.modifyEnvironmentConfig((config) => {
        config.output.legalComments = 'none';
      });

      // Skipped in watch mode to avoid `ResourceData has been dropped by Rust`
      // inside webpack-license-plugin.
      if (isWatchBuild()) {
        return;
      }

      const { default: WebpackLicensePlugin } =
        await import('webpack-license-plugin');
      const collectedPackages = new Map<string, PackageLicenseMeta>();

      // One plugin instance per environment/lib (webpack-license-plugin keeps
      // per-compilation state).
      api.modifyRspackConfig((config) => {
        config.plugins ??= [];
        config.plugins.push(
          createCollectPlugin(WebpackLicensePlugin, collectedPackages),
        );
      });

      api.onAfterBuild({
        order: 'pre',
        async handler({ stats, isWatch }) {
          // A failed compilation reports only part of its graph; writing then
          // would overwrite the tracked file with a package subset.
          if (isWatch || stats?.hasErrors()) {
            return;
          }

          const [baseLicense, packageJsonRaw, additionalSection] =
            await Promise.all([
              readFile(ROOT_LICENSE_URL, 'utf8'),
              readFile(join(api.context.rootPath, 'package.json'), 'utf8'),
              additionalSectionPath
                ? readFile(additionalSectionPath, 'utf8')
                : undefined,
            ]);
          const { name: packageName } = JSON.parse(packageJsonRaw) as {
            name: string;
          };

          for (const manifestPath of additionalLicenseFiles) {
            const manifest = JSON.parse(
              await readFile(manifestPath, 'utf8'),
            ) as PackageLicenseMeta[];
            collectPackages(collectedPackages, manifest);
          }

          await writeFile(
            join(api.context.rootPath, 'LICENSE.md'),
            renderLicenses([...collectedPackages.values()], {
              packageName,
              baseLicense,
              additionalSection,
            }),
          );
          collectedPackages.clear();
        },
      });
    },
  };
}

/**
 * Emits a raw JSON manifest of bundled third-party licenses for a prebuilt
 * private app (e.g. `@rstest/browser-ui`) so the publishing wrapper package can
 * fold them into its own `LICENSE.md`, and disables per-chunk `*.LICENSE.txt`.
 */
export function pluginRawLicense(): Rsbuild.RsbuildPlugin {
  return {
    name: 'rstest:raw-license',
    apply: 'build',
    async setup(api) {
      api.modifyEnvironmentConfig((config) => {
        config.output.legalComments = 'none';
      });

      if (isWatchBuild()) {
        return;
      }

      const { default: WebpackLicensePlugin } =
        await import('webpack-license-plugin');

      api.modifyRspackConfig((config) => {
        config.plugins ??= [];
        config.plugins.push(
          // `apply(compiler: unknown)` is typed loosely by webpack-license-plugin.
          new WebpackLicensePlugin({
            outputFilename: RAW_LICENSE_FILENAME,
            excludedPackageTest: isInternalPackage,
          }) as Rspack.RspackPluginInstance,
        );
      });
    },
  };
}
