import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { Agent } from 'package-manager-detector';
import { detect as detectPackageManager } from 'package-manager-detector/detect';
import { color, logger } from './logger';

export const detectPackageManagerAgent = async (
  cwd: string,
): Promise<Agent> => {
  const result = await detectPackageManager({ cwd });
  return result?.agent ?? 'npm';
};

type PackageInstaller = (
  packageName: string,
  options: {
    cwd: string;
    dev: boolean;
    silent: boolean;
  },
) => Promise<unknown>;

export type PackageInstallerConfirm = (options: {
  message: string;
  initialValue: boolean;
}) => Promise<boolean>;

export type InstallPackageOptions = {
  confirm?: PackageInstallerConfirm;
  installPackage?: PackageInstaller;
  message?: string;
};

export function isPackageInstalled(packageName: string, root: string): boolean {
  const require = createRequire(pathToFileURL(root).toString());

  try {
    require.resolve(packageName, { paths: [root] });
    return true;
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'MODULE_NOT_FOUND'
    ) {
      return false;
    }
    throw error;
  }
}

export const installPackage = async (
  packageName: string,
  root: string,
  options: InstallPackageOptions = {},
): Promise<boolean> => {
  if (!options.confirm) {
    return false;
  }

  const shouldInstall = await options.confirm({
    message: options.message ?? `${packageName} is required. Install it now?`,
    initialValue: true,
  });

  if (!shouldInstall) {
    return false;
  }

  logger.log(color.cyan(`Installing ${packageName}...`));

  const installer =
    options.installPackage ??
    (
      await import(
        /* rspackChunkName: 'install-pkg' */
        '@antfu/install-pkg'
      )
    ).installPackage;
  await installer(packageName, {
    cwd: root,
    dev: true,
    silent: false,
  });

  return true;
};

export const ensurePackageInstalled = async (
  packageName: string,
  root: string,
  options: InstallPackageOptions = {},
): Promise<boolean> => {
  if (isPackageInstalled(packageName, root)) {
    return true;
  }

  await installPackage(packageName, root, options);

  return isPackageInstalled(packageName, root);
};
