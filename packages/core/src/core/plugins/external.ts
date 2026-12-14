import { isBuiltin } from 'node:module';
import type { RsbuildPlugin, Rspack } from '@rsbuild/core';
import type { InternalContext } from '../../types';
import type { BundleDependencyPattern } from '../../types/config';
import { ADDITIONAL_NODE_BUILTINS, castArray, escapeRegExp } from '../../utils';
import { isVmPoolType } from '../../utils/workers';
import { rstestCoreGlobalExternal } from './mockBuild';

const NODE_MODULES_PATH_SEGMENT = '/node_modules/';
const SCRIPT_EXTENSION_RE = /\.(?:[cm]?[jt]sx?)$/;

function hasInlineLoader(request: string): boolean {
  // has inline loader in request
  // eg: ./index.vue.ts?vue&type=template&id=20040a79&ts=true!=!node_modules/rspack-vue-loader/dist/index.js
  return request.includes('!');
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/');
}

function stripScriptExtension(specifier: string): string {
  return specifier.replace(SCRIPT_EXTENSION_RE, '');
}

function isRelativeRequest(request: string): boolean {
  return request.startsWith('.') || request.startsWith('/');
}

function getPackageName(specifier: string): string | undefined {
  const normalizedSpecifier = normalizePath(specifier);

  if (
    !normalizedSpecifier ||
    normalizedSpecifier.startsWith('.') ||
    normalizedSpecifier.startsWith('/') ||
    normalizedSpecifier.startsWith('node:')
  ) {
    return;
  }

  const segments = normalizedSpecifier.split('/');

  if (normalizedSpecifier.startsWith('@')) {
    return segments.length >= 2 ? `${segments[0]}/${segments[1]}` : undefined;
  }

  return segments[0];
}

function getNodeModulesSpecifierFromResolvedPath(
  resolvedPath: string,
): string | undefined {
  const normalizedResolvedPath = normalizePath(resolvedPath);
  const nodeModulesIndex = normalizedResolvedPath.lastIndexOf(
    NODE_MODULES_PATH_SEGMENT,
  );

  if (nodeModulesIndex === -1) {
    return;
  }

  return normalizedResolvedPath.slice(
    nodeModulesIndex + NODE_MODULES_PATH_SEGMENT.length,
  );
}

type PreparedPattern =
  RegExp | { value: string | RegExp; packageName: string | undefined };

function preparePattern(pattern: BundleDependencyPattern): PreparedPattern {
  if (pattern instanceof RegExp) {
    return pattern;
  }

  // Relative imports still need the original package name for wildcard patterns.
  const packageName = getPackageName(pattern);
  const value = pattern.includes('*')
    ? new RegExp(`^${escapeRegExp(pattern).replaceAll('\\*', '.*')}$`)
    : pattern;
  return { value, packageName };
}

function matchesRegExp(regex: RegExp, specifier: string): boolean {
  return regex.test(specifier) || regex.test(stripScriptExtension(specifier));
}

function patternMatchesSpecifier(
  pattern: PreparedPattern,
  specifier: string,
): boolean {
  if (pattern instanceof RegExp) {
    return matchesRegExp(pattern, specifier);
  }

  const { value, packageName } = pattern;
  if (value instanceof RegExp) {
    return matchesRegExp(value, specifier);
  }

  if (packageName === value) {
    return specifier === value || specifier.startsWith(`${value}/`);
  }

  return (
    specifier === value ||
    stripScriptExtension(specifier) === stripScriptExtension(value)
  );
}

function matchesBundledDependency(
  request: string,
  resolvedSpecifier: string | undefined,
  bundledDependencies: PreparedPattern[] | undefined,
): boolean {
  if (!bundledDependencies?.length) {
    return false;
  }

  if (
    bundledDependencies.some((pattern) =>
      patternMatchesSpecifier(pattern, request),
    )
  ) {
    return true;
  }

  if (
    resolvedSpecifier &&
    bundledDependencies.some((pattern) =>
      patternMatchesSpecifier(pattern, resolvedSpecifier),
    )
  ) {
    return true;
  }

  if (!resolvedSpecifier || !isRelativeRequest(request)) {
    return false;
  }

  const resolvedPackageName = getPackageName(resolvedSpecifier);

  if (resolvedPackageName === undefined) {
    return false;
  }

  return bundledDependencies.some((pattern) => {
    if (pattern instanceof RegExp) {
      return false;
    }

    return pattern.packageName === resolvedPackageName;
  });
}

function isNodeBuiltin(request: string): boolean {
  return (
    isBuiltin(request) ||
    ADDITIONAL_NODE_BUILTINS.some((builtin) => {
      if (typeof builtin === 'string') {
        return builtin === request;
      }

      return builtin.test(request);
    })
  );
}

const autoExternalNodeModules: (
  outputModule: boolean,
  bundledDependencies?: PreparedPattern[],
) => (
  data: Rspack.ExternalItemFunctionData,
  callback: (
    err?: Error,
    result?: Rspack.ExternalItemValue,
    type?: Rspack.ExternalsType,
  ) => void,
) => void =
  (outputModule, bundledDependencies) =>
  ({ context, request, dependencyType, getResolve }, callback) => {
    if (!request) {
      return callback();
    }

    if (
      // @swc/helpers can be required but resolve to ESM.
      request.startsWith('@swc/helpers/') ||
      request.endsWith('.wasm') ||
      hasInlineLoader(request) ||
      isNodeBuiltin(request)
    ) {
      return callback();
    }

    const doExternal = (externalPath: string = request) => {
      callback(
        undefined,
        externalPath,
        dependencyType === 'commonjs'
          ? 'commonjs'
          : outputModule
            ? 'module-import'
            : 'import',
      );
    };

    const resolver = getResolve?.();
    if (matchesBundledDependency(request, undefined, bundledDependencies)) {
      return callback();
    }

    if (!resolver) {
      return callback();
    }

    resolver(context!, request, (err, resolvePath) => {
      if (err) {
        // ignore resolve error and external it as commonjs （it may be mocked）
        // however, we will lose the code frame info if module not found
        return callback(undefined, request, 'node-commonjs');
      }

      const normalizedResolvePath =
        typeof resolvePath === 'string'
          ? normalizePath(resolvePath)
          : resolvePath;
      const resolvedSpecifier =
        typeof normalizedResolvePath === 'string'
          ? getNodeModulesSpecifierFromResolvedPath(normalizedResolvePath)
          : undefined;
      const shouldBundleByResolvedPath = matchesBundledDependency(
        request,
        resolvedSpecifier,
        bundledDependencies,
      );

      if (
        normalizedResolvePath &&
        normalizedResolvePath.includes(NODE_MODULES_PATH_SEGMENT) &&
        !shouldBundleByResolvedPath &&
        !/\.(?:ts|tsx|jsx|mts|cts)$/.test(normalizedResolvePath)
      ) {
        return doExternal(normalizedResolvePath);
      }
      return callback();
    });
  };

function autoExternalNodeBuiltin(
  outputModule: boolean,
  { request, dependencyType }: Rspack.ExternalItemFunctionData,
  callback: (
    err?: Error,
    result?: Rspack.ExternalItemValue,
    type?: Rspack.ExternalsType,
  ) => void,
): void {
  if (request && isNodeBuiltin(request)) {
    callback(
      undefined,
      request,
      dependencyType === 'commonjs'
        ? 'commonjs'
        : outputModule
          ? 'module-import'
          : 'commonjs-import',
    );
  } else {
    callback();
  }
}

export const pluginExternal: (context: InternalContext) => RsbuildPlugin = (
  context,
) => ({
  name: 'rstest:external',
  setup: (api) => {
    api.modifyEnvironmentConfig((config, { mergeEnvironmentConfig, name }) => {
      const project = context.projects.find((p) => p.environmentName === name);

      if (!project) {
        return config;
      }

      const {
        normalizedConfig: {
          testEnvironment,
          output: { bundleDependencies } = {},
        },
        outputModule,
      } = project;

      const shouldExternalize =
        bundleDependencies === undefined
          ? testEnvironment.name === 'node'
          : Array.isArray(bundleDependencies)
            ? true
            : !bundleDependencies;

      const nodeBuiltinRule = autoExternalNodeBuiltin.bind(null, outputModule);
      const nodeModulesRule = autoExternalNodeModules(
        outputModule,
        Array.isArray(bundleDependencies)
          ? bundleDependencies.map(preparePattern)
          : undefined,
      );

      return mergeEnvironmentConfig(config, {
        output: {
          externals: shouldExternalize ? [nodeModulesRule] : undefined,
        },
        tools: {
          rspack: (config) => {
            const externals = [...castArray(config.externals), nodeBuiltinRule];
            config.externals = [
              rstestCoreGlobalExternal,
              ...externals.map<Rspack.ExternalItem>((rule) => {
                if (
                  config.externalsType !== undefined &&
                  typeof rule === 'function' &&
                  (rule === nodeModulesRule || rule === nodeBuiltinRule)
                ) {
                  // Omit our per-request type so Rspack uses the configured one.
                  return (data, callback) =>
                    rule(data, (err, result) => callback(err, result));
                }
                return rule;
              }),
            ];

            // A CommonJS bundle loads plain string externals with synchronous
            // require() by default. VM contexts cannot synchronously link an
            // ESM dependency graph on every supported Node version, so route
            // those externals through Rspack's async import path instead. Items
            // with an explicit external type keep their own semantics.
            if (
              isVmPoolType(context.normalizedConfig.pool.type) &&
              !outputModule &&
              config.externalsType === undefined
            ) {
              config.externalsType = 'import';
            }

            config.externalsPresets ??= {};
            config.externalsPresets.node = false;
          },
        },
      });
    });
  },
});
