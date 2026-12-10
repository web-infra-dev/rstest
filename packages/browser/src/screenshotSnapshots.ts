import { createHash } from 'node:crypto';
import type { BrowserExpectConfig } from '@rstest/core';
import type { SnapshotUpdateState } from '@vitest/snapshot';
import pixelmatch from 'pixelmatch';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
} from 'pathe';
import { PNG } from 'pngjs';
import type { ScreenshotComparison } from './protocol';
import { createRegionDiff } from './screenshotDiff';
import type { ScreenshotMatchOutcome } from './rpcProtocol';

export class ScreenshotMismatchError extends Error {
  readonly comparison?: ScreenshotComparison;

  constructor(message: string, comparison?: ScreenshotComparison) {
    super(message);
    this.name = 'ScreenshotMismatchError';
    this.comparison = comparison;
  }
}

type BrowserScreenshotConfig = NonNullable<
  BrowserExpectConfig['toMatchScreenshot']
>;

export type ScreenshotMatchOptions = NonNullable<
  BrowserScreenshotConfig['comparatorOptions']
> &
  Omit<
    BrowserScreenshotConfig,
    'comparatorOptions' | 'screenshotDirectory' | 'resolveScreenshotPath'
  >;

export type ScreenshotPathOptions = Parameters<
  NonNullable<BrowserScreenshotConfig['resolveScreenshotPath']>
>[0];

const screenshotNameByteLimit = 240;
const instanceNameByteLimit = 64;
const isWindowsReservedName = (name: string): boolean =>
  /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(
    name.replace(/[ .]+$/, '').split('.')[0] ?? '',
  );
const isSafeScreenshotName = (name: string, assertionSuffix: string): boolean =>
  /^[a-z0-9]+(?: [a-z0-9]+)*$/.test(name) &&
  !isWindowsReservedName(name) &&
  !(assertionSuffix === '' && / [1-9]\d*$/.test(name));
const sanitizeInstanceNameSegment = (name: string): string => {
  if (
    /^[a-z0-9]+$/.test(name) &&
    Buffer.byteLength(name) <= instanceNameByteLimit
  ) {
    return name;
  }
  const sanitized = name.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const hash = `~${createHash('sha256').update(name).digest('hex').slice(0, 16)}`;
  const prefixLimit = instanceNameByteLimit - hash.length;
  const prefix = sanitized.slice(0, prefixLimit).replace(/-+$/, '');
  return prefix ? `${prefix}${hash}` : `instance${hash}`;
};

const sanitizeScreenshotName = (
  name: string,
  fileSuffix: string,
  assertionSuffix: string,
): string => {
  const normalizedName = relative('/', join('/', name));
  return normalizedName
    .split('/')
    .map((segment, index, segments) => {
      const sanitized = segment
        .replace(/\s+/g, '-')
        .replace(/[^\w-]+/g, '')
        .replace(/-{2,}/g, '-');
      const isLastSegment = index === segments.length - 1;
      const suffix = isLastSegment ? `${assertionSuffix}${fileSuffix}` : '';
      const hashSource =
        isLastSegment && normalizedName !== name ? name : segment;
      const needsHash =
        hashSource !== segment ||
        !isSafeScreenshotName(segment, isLastSegment ? assertionSuffix : '') ||
        Buffer.byteLength(`${sanitized}${suffix}`) > screenshotNameByteLimit;
      const hash = needsHash
        ? `~${createHash('sha256').update(hashSource).digest('hex')}`
        : '';
      const prefixLimit =
        screenshotNameByteLimit - Buffer.byteLength(`${hash}${suffix}`);
      let prefix = '';
      let prefixBytes = 0;
      for (const character of sanitized) {
        const characterBytes = Buffer.byteLength(character);
        if (prefixBytes + characterBytes > prefixLimit) {
          break;
        }
        prefix += character;
        prefixBytes += characterBytes;
      }
      return `${prefix}${hash}${isLastSegment ? assertionSuffix : ''}`;
    })
    .join('/');
};

const resolveScreenshotPath = (
  rootPath: string,
  testPath: string,
  projectName: string,
  instanceName: string,
  testName: string,
  browserName: ScreenshotPathOptions['browserName'],
  platform: string,
  screenshotAssertionOrdinal?: number,
  screenshotDirectory?: string,
  resolvePath?: (options: ScreenshotPathOptions) => string,
): string =>
  (() => {
    const pathOptions: ScreenshotPathOptions = {
      testFilePath: testPath,
      projectName,
      instanceName,
      testName,
      browserName,
      platform,
      screenshotAssertionOrdinal:
        screenshotAssertionOrdinal === 1
          ? undefined
          : screenshotAssertionOrdinal,
    };
    if (resolvePath) {
      const customPath = resolvePath(pathOptions);
      if (!customPath) {
        throw new Error('resolveScreenshotPath must return a non-empty path.');
      }
      return isAbsolute(customPath)
        ? customPath
        : resolve(rootPath, customPath);
    }
    const assertionSuffix =
      screenshotAssertionOrdinal === undefined
        ? ''
        : `-${screenshotAssertionOrdinal}`;
    const fileSuffix = `-${sanitizeInstanceNameSegment(instanceName)}-${platform}.png`;
    const testDirectory = dirname(testPath);
    const referenceRoot = resolve(
      testDirectory,
      screenshotDirectory ?? '__screenshots__',
    );
    const referenceLocation = relative(testDirectory, referenceRoot);
    const isSharedDirectory =
      referenceRoot !== testDirectory &&
      ((screenshotDirectory !== undefined && isAbsolute(screenshotDirectory)) ||
        referenceLocation === '..' ||
        referenceLocation.startsWith('../'));
    const sourceDirectory = relative(rootPath, testDirectory);
    const testDirectoryUnderReferenceRoot = isSharedDirectory
      ? join(
          '__projects__',
          createHash('sha256').update(projectName).digest('hex'),
          sourceDirectory === '..' ||
            sourceDirectory.startsWith('../') ||
            isAbsolute(sourceDirectory)
            ? join(
                '__external__',
                createHash('sha256').update(sourceDirectory).digest('hex'),
              )
            : sourceDirectory,
        )
      : '';
    const testGroupDirectory = resolve(
      referenceRoot,
      testDirectoryUnderReferenceRoot,
      basename(testPath),
    );
    return resolve(
      testGroupDirectory === resolve(testPath)
        ? join(referenceRoot, '__screenshots__', basename(testPath))
        : testGroupDirectory,
      `${sanitizeScreenshotName(testName, fileSuffix, assertionSuffix)}${fileSuffix}`,
    );
  })();

const getFailurePaths = (referencePath: string) => {
  const referenceName = parse(referencePath).name;
  const failureDir = join(dirname(referencePath), '__failures__');
  return {
    actual: join(failureDir, `${referenceName}.actual.png`),
    diff: join(failureDir, `${referenceName}.diff.png`),
    regions: join(failureDir, `${referenceName}.regions.png`),
  };
};

const createDimensionDiff = (expected: PNG, actual: PNG): Buffer => {
  const diff = new PNG({
    width: expected.width + actual.width,
    height: Math.max(expected.height, actual.height),
  });
  for (let y = 0; y < expected.height; y++) {
    expected.data.copy(
      diff.data,
      y * diff.width * 4,
      y * expected.width * 4,
      (y + 1) * expected.width * 4,
    );
  }
  for (let y = 0; y < actual.height; y++) {
    actual.data.copy(
      diff.data,
      (y * diff.width + expected.width) * 4,
      y * actual.width * 4,
      (y + 1) * actual.width * 4,
    );
  }
  return PNG.sync.write(diff);
};

export type ScreenshotSnapshotStore = {
  read: (filepath: string) => Promise<string | null>;
  save: (
    filepath: string,
    contentBase64: string,
    deadline?: number,
  ) => Promise<void>;
  remove: (filepath: string, deadline?: number) => Promise<void>;
};

export type { ScreenshotMatchOutcome };

const throwIfScreenshotDeadlinePassed = (deadline?: number): void => {
  if (deadline !== undefined && Date.now() >= deadline) {
    throw new Error('Screenshot assertion exceeded the active test timeout.');
  }
};

const runBeforeScreenshotDeadline = <T>(
  operation: () => Promise<T>,
  deadline?: number,
): Promise<T> => {
  throwIfScreenshotDeadlinePassed(deadline);
  if (deadline === undefined) {
    return operation();
  }

  return new Promise<T>((resolve, reject) => {
    const timeoutId = setTimeout(
      () =>
        reject(
          new Error('Screenshot assertion exceeded the active test timeout.'),
        ),
      deadline - Date.now(),
    );
    operation().then(
      (value) => {
        clearTimeout(timeoutId);
        try {
          throwIfScreenshotDeadlinePassed(deadline);
          resolve(value);
        } catch (error) {
          reject(error);
        }
      },
      (error: unknown) => {
        clearTimeout(timeoutId);
        reject(error);
      },
    );
  });
};

const writeScreenshot = async (
  snapshotStore: ScreenshotSnapshotStore,
  filepath: string,
  screenshot: Buffer,
  deadline?: number,
): Promise<void> =>
  runBeforeScreenshotDeadline(
    () => snapshotStore.save(filepath, screenshot.toString('base64'), deadline),
    deadline,
  );

const writeFailureArtifacts = async ({
  snapshotStore,
  referencePath,
  actualBuffer,
  diffBuffer,
  regionsBuffer,
  deadline,
}: {
  snapshotStore: ScreenshotSnapshotStore;
  referencePath: string;
  actualBuffer: Buffer;
  diffBuffer?: Buffer;
  regionsBuffer?: Buffer;
  deadline?: number;
}): Promise<ReturnType<typeof getFailurePaths>> => {
  const paths = getFailurePaths(referencePath);
  await writeScreenshot(snapshotStore, paths.actual, actualBuffer, deadline);
  for (const [path, image] of [
    [paths.diff, diffBuffer],
    [paths.regions, regionsBuffer],
  ] as const) {
    if (image) {
      await writeScreenshot(snapshotStore, path, image, deadline);
    } else {
      await runBeforeScreenshotDeadline(
        () => snapshotStore.remove(path, deadline),
        deadline,
      );
    }
  }
  return paths;
};

export const resolveScreenshotComparisonOptions = (
  options: ScreenshotMatchOptions | undefined,
): Required<
  Pick<
    ScreenshotMatchOptions,
    'threshold' | 'maxDiffPixels' | 'maxDiffPixelRatio'
  >
> => {
  const result = {
    threshold: options?.threshold ?? 0.1,
    // A ratio alone sets the limit. With neither option, allow no differing pixels.
    maxDiffPixels:
      options?.maxDiffPixels ??
      (options?.maxDiffPixelRatio === undefined ? 0 : Number.POSITIVE_INFINITY),
    maxDiffPixelRatio: options?.maxDiffPixelRatio ?? 1,
  };
  if (
    !Number.isFinite(result.threshold) ||
    result.threshold < 0 ||
    result.threshold > 1
  ) {
    throw new Error('toMatchScreenshot threshold must be between 0 and 1.');
  }
  if (
    options?.maxDiffPixels !== undefined &&
    (!Number.isInteger(options.maxDiffPixels) || options.maxDiffPixels < 0)
  ) {
    throw new Error(
      'toMatchScreenshot maxDiffPixels must be a non-negative integer.',
    );
  }
  if (
    !Number.isFinite(result.maxDiffPixelRatio) ||
    result.maxDiffPixelRatio < 0 ||
    result.maxDiffPixelRatio > 1
  ) {
    throw new Error(
      'toMatchScreenshot maxDiffPixelRatio must be between 0 and 1.',
    );
  }
  return result;
};

export const compareScreenshotPixels = (
  expected: PNG,
  actual: PNG,
  options: ReturnType<typeof resolveScreenshotComparisonOptions>,
  diff?: PNG,
): { differentPixels: number; maxDiffPixels: number } => {
  const differentPixels = pixelmatch(
    expected.data,
    actual.data,
    diff?.data ?? null,
    expected.width,
    expected.height,
    { threshold: options.threshold },
  );
  const maxDiffPixels = Math.min(
    options.maxDiffPixels,
    Math.floor(expected.width * expected.height * options.maxDiffPixelRatio),
  );
  return { differentPixels, maxDiffPixels };
};

export const matchBrowserScreenshot = async ({
  snapshotStore,
  testPath,
  rootPath = dirname(testPath),
  projectName,
  instanceName,
  testName,
  browserName,
  captureScreenshot,
  includeComparison = false,
  updateSnapshot,
  options,
  deadline,
  screenshotAssertionOrdinal,
  screenshotDirectory,
  resolvePath,
  platform = process.platform,
}: {
  snapshotStore: ScreenshotSnapshotStore;
  testPath: string;
  rootPath?: string;
  projectName: string;
  instanceName?: string;
  testName: string;
  browserName: 'chromium' | 'firefox' | 'webkit';
  /** A null result means the provider accepted the first capture against the reference. */
  captureScreenshot: (
    matchesReference?: (first: Buffer) => Promise<boolean>,
  ) => Promise<string | null>;
  includeComparison?: boolean;
  updateSnapshot: SnapshotUpdateState;
  options?: ScreenshotMatchOptions;
  deadline?: number;
  screenshotAssertionOrdinal?: number;
  screenshotDirectory?: string;
  resolvePath?: (options: ScreenshotPathOptions) => string;
  platform?: string;
}): Promise<ScreenshotMatchOutcome> => {
  throwIfScreenshotDeadlinePassed(deadline);
  const normalizedOptions = resolveScreenshotComparisonOptions(options);
  const filepath = resolveScreenshotPath(
    rootPath,
    testPath,
    projectName,
    instanceName ?? browserName,
    testName,
    browserName,
    platform,
    screenshotAssertionOrdinal,
    screenshotDirectory,
    resolvePath,
  );
  const readReference = () =>
    runBeforeScreenshotDeadline(() => snapshotStore.read(filepath), deadline);
  const canAddReference = updateSnapshot === 'new' || updateSnapshot === 'all';
  const requiredReference = canAddReference ? undefined : await readReference();
  if (requiredReference === null) {
    throw new ScreenshotMismatchError(
      `No screenshot reference found for "${testName}". Run Rstest with --update to create it.\nReference: ${filepath}`,
    );
  }
  let decodedRequiredReference: PNG | undefined;
  const matchesReference = async (first: Buffer): Promise<boolean> => {
    const content = requiredReference ?? (await readReference());
    if (content === null) return false;
    const reference = Buffer.from(content, 'base64');
    if (first.equals(reference)) return true;
    let expected: PNG;
    try {
      expected = PNG.sync.read(reference);
    } catch {
      // Report corrupt references with the stabilized actual screenshot.
      return false;
    }
    if (requiredReference !== undefined) decodedRequiredReference = expected;
    const actual = PNG.sync.read(first);
    if (expected.width !== actual.width || expected.height !== actual.height) {
      return false;
    }
    const { differentPixels, maxDiffPixels } = compareScreenshotPixels(
      expected,
      actual,
      normalizedOptions,
    );
    return differentPixels <= maxDiffPixels;
  };
  const screenshotBase64 = await captureScreenshot(
    updateSnapshot === 'all' ? undefined : matchesReference,
  );
  throwIfScreenshotDeadlinePassed(deadline);
  if (
    screenshotBase64 === null ||
    (decodedRequiredReference && screenshotBase64 === requiredReference)
  ) {
    await removeFailureArtifacts(snapshotStore, filepath, deadline);
    return 'matched';
  }
  const actualBuffer = Buffer.from(screenshotBase64, 'base64');
  const actual = PNG.sync.read(actualBuffer);
  throwIfScreenshotDeadlinePassed(deadline);

  const expectedContent = requiredReference ?? (await readReference());
  if (expectedContent === null) {
    await writeScreenshot(snapshotStore, filepath, actualBuffer, deadline);
    await removeFailureArtifacts(snapshotStore, filepath, deadline);
    return 'added';
  }

  let expected: PNG;
  try {
    expected =
      decodedRequiredReference ??
      PNG.sync.read(Buffer.from(expectedContent, 'base64'));
  } catch (error) {
    throwIfScreenshotDeadlinePassed(deadline);
    if (updateSnapshot === 'all') {
      await writeScreenshot(snapshotStore, filepath, actualBuffer, deadline);
      await removeFailureArtifacts(snapshotStore, filepath, deadline);
      return 'updated';
    }

    const artifacts = await writeFailureArtifacts({
      snapshotStore,
      referencePath: filepath,
      actualBuffer,
      deadline,
    });
    const reason = error instanceof Error ? ` ${error.message}` : '';
    throw new ScreenshotMismatchError(
      `Screenshot reference for "${testName}" is not a valid PNG.${reason}\nReference: ${filepath}\nActual: ${artifacts.actual}\nRun Rstest with --update to replace it.`,
    );
  }
  throwIfScreenshotDeadlinePassed(deadline);
  const comparison = (
    diffBuffer: Buffer,
    sharedSize?: ScreenshotComparison['sharedSize'],
    regionsBuffer?: Buffer,
  ): ScreenshotComparison | undefined =>
    includeComparison
      ? {
          sharedSize,
          regions: regionsBuffer?.toString('base64'),
          reference: expectedContent,
          actual: screenshotBase64,
          diff: diffBuffer.toString('base64'),
        }
      : undefined;

  if (expected.width !== actual.width || expected.height !== actual.height) {
    if (updateSnapshot === 'all') {
      await writeScreenshot(snapshotStore, filepath, actualBuffer, deadline);
      await removeFailureArtifacts(snapshotStore, filepath, deadline);
      return 'updated';
    }
    const diffBuffer = createDimensionDiff(expected, actual);
    const artifacts = await writeFailureArtifacts({
      snapshotStore,
      referencePath: filepath,
      actualBuffer,
      diffBuffer,
      deadline,
    });
    throw new ScreenshotMismatchError(
      `Screenshot dimensions differ for "${testName}": expected ${expected.width}x${expected.height}, received ${actual.width}x${actual.height}.\nReference: ${filepath}\nActual: ${artifacts.actual}\nDiff: ${artifacts.diff}\nRun Rstest with --update to replace it.`,
      comparison(diffBuffer),
    );
  }

  const diff = new PNG({ width: expected.width, height: expected.height });
  const { differentPixels, maxDiffPixels } = compareScreenshotPixels(
    expected,
    actual,
    normalizedOptions,
    diff,
  );
  throwIfScreenshotDeadlinePassed(deadline);
  if (differentPixels > maxDiffPixels) {
    if (updateSnapshot === 'all') {
      await writeScreenshot(snapshotStore, filepath, actualBuffer, deadline);
      await removeFailureArtifacts(snapshotStore, filepath, deadline);
      return 'updated';
    }
    const diffBuffer = PNG.sync.write(diff);
    const regionsBuffer = createRegionDiff(actual, diff);
    const artifacts = await writeFailureArtifacts({
      snapshotStore,
      referencePath: filepath,
      actualBuffer,
      diffBuffer,
      regionsBuffer,
      deadline,
    });
    throw new ScreenshotMismatchError(
      [
        `Screenshot does not match the stored reference for "${testName}": ${differentPixels} pixels differ (allowed: ${maxDiffPixels}).`,
        `Reference: ${filepath}`,
        `Actual: ${artifacts.actual}`,
        ...(regionsBuffer ? [`Regions: ${artifacts.regions}`] : []),
        `Diff: ${artifacts.diff}`,
        'Run Rstest with --update to replace it.',
      ].join('\n'),
      comparison(
        diffBuffer,
        {
          width: expected.width,
          height: expected.height,
        },
        regionsBuffer,
      ),
    );
  }

  await removeFailureArtifacts(snapshotStore, filepath, deadline);
  return 'matched';
};

const removeFailureArtifacts = async (
  snapshotStore: ScreenshotSnapshotStore,
  referencePath: string,
  deadline?: number,
): Promise<void> => {
  await runBeforeScreenshotDeadline(
    () =>
      Promise.all(
        Object.values(getFailurePaths(referencePath)).map((path) =>
          snapshotStore.remove(path, deadline),
        ),
      ),
    deadline,
  );
};
