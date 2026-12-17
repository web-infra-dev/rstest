/**
 * Logging message case convention:
 *
 * Info, ready, success and debug messages:
 * - Start with lowercase
 * - Example: "info  build started..."
 *
 * Errors and warnings:
 * - Start with uppercase
 * - Example: "error  Failed to build"
 *
 * This convention helps distinguish between normal operations
 * and important alerts that require attention.
 */
import { stripVTControlCharacters } from 'node:util';
import { createColors, isColorSupported } from 'picocolors';
import { type Logger, logger as rslog } from 'rslog';
import { determineAgent } from './agent/detectAgent';
import { isTTY } from './helper';

const debugKeys = ['rstest', 'rsbuild', 'builder', '*'];
export const isDebug: boolean =
  process.env.DEBUG?.toLowerCase()
    .split(',')
    .some((value) => debugKeys.includes(value)) ?? false;

const hostColorDefault = isColorSupported && !determineAgent().isAgent;

let cliColor: boolean | undefined;

export function resolveColorEnabled(
  env: Readonly<Record<string, string | undefined>>,
  fallback: boolean = hostColorDefault,
): boolean {
  if (cliColor !== undefined) {
    return cliColor;
  }
  if (env.NO_COLOR) {
    return false;
  }
  if (env.FORCE_COLOR !== undefined) {
    return env.FORCE_COLOR !== '0' && env.FORCE_COLOR !== 'false';
  }
  return fallback;
}

export const color: ReturnType<typeof createColors> = createColors(
  resolveColorEnabled(process.env),
);

if (isDebug) {
  rslog.level = 'verbose';
}

function getTime() {
  const now = new Date();
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');

  return `${hours}:${minutes}:${seconds}`;
}

rslog.override({
  debug: (message, ...args) => {
    if (rslog.level !== 'verbose') {
      return;
    }
    const time = color.gray(getTime());
    console.log(`  ${color.magenta('rstest')} ${time} ${message}`, ...args);
  },
});

export const clearScreen = (force = false): void => {
  if (!isTTY('stdout')) return;
  if (!isDebug || force) {
    // clear screen
    console.log('\x1Bc');
  }
};

const waitForStream = (stream: NodeJS.WritableStream): Promise<void> =>
  new Promise((resolve) => {
    stream.write('', () => {
      resolve();
    });
  });

export const flushOutputStreams = async (): Promise<void> => {
  await waitForStream(process.stderr);
  await waitForStream(process.stdout);
};

const logger: Logger & { stderr: (message: string, ...args: any[]) => void } = {
  ...rslog,
  stderr: (message: string, ...args: any[]) => {
    console.error(message, ...args);
  },
};

export function setCliColor(enabled: boolean): void {
  cliColor = enabled;
  Object.assign(color, createColors(enabled));

  // Rsbuild and rslog read the process environment independently of picocolors.
  if (enabled) {
    delete process.env.NO_COLOR;
    process.env.FORCE_COLOR = '1';
  } else {
    delete process.env.FORCE_COLOR;
    process.env.NO_COLOR = '1';
    // Browser assertions and replayed reports can already contain ANSI styling.
    logger.greet = rslog.log;
    logger.log = (message, ...args) =>
      rslog.log(
        typeof message === 'string'
          ? stripVTControlCharacters(message)
          : message,
        ...args,
      );
    logger.stderr = (message, ...args) =>
      console.error(stripVTControlCharacters(message), ...args);
  }
}

export { logger };
