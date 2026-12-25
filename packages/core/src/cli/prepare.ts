import { stripVTControlCharacters } from 'node:util';
import type { RstestConfig } from '../types';
import { ENV } from '../utils/env';
import { castArray } from '../utils/helper';
import { logger, setColorOverride } from '../utils/logger';

function initNodeEnv() {
  if (!process.env.NODE_ENV) {
    process.env.NODE_ENV = 'test';
  }
}

/**
 * Initialize the test environment variables that worker processes inherit via
 * `process.env`. Shared by the CLI (`prepareCli`) and the programmatic API
 * (`createRstest`). Both paths always set `RSTEST=true` and default `NODE_ENV`
 * to `test` only when unset. Neither process-level assignment is snapshotted
 * or restored.
 */
export function initRstestEnv(): void {
  initNodeEnv();
  process.env[ENV.RSTEST] = 'true';
}

export function prepareCli(): void {
  initRstestEnv();
}

export function setCliColor(enabled: boolean): void {
  setColorOverride(enabled);

  // Rsbuild and rslog read the process environment independently of picocolors.
  if (enabled) {
    delete process.env.NO_COLOR;
    process.env.FORCE_COLOR = '1';
    return;
  }

  delete process.env.FORCE_COLOR;
  process.env.NO_COLOR = '1';

  // Browser assertions and replayed reports can already contain ANSI styling.
  const { log, stderr } = logger;
  logger.greet = log;
  logger.log = (message, ...args) =>
    log(
      typeof message === 'string' ? stripVTControlCharacters(message) : message,
      ...args,
    );
  logger.stderr = (message, ...args) =>
    stderr(stripVTControlCharacters(message), ...args);
}

const isStructuredStdoutReporter = (reporter: unknown): boolean => {
  const [name, options] = Array.isArray(reporter) ? reporter : [reporter];
  if (name === 'md') {
    return true;
  }
  if (name !== 'json' && name !== 'junit') {
    return false;
  }
  return !(
    typeof options === 'object' &&
    options !== null &&
    'outputPath' in options &&
    typeof options.outputPath === 'string' &&
    options.outputPath.length > 0
  );
};

export function hasStructuredStdoutReporter(
  reporters: RstestConfig['reporters'],
): boolean {
  return castArray(reporters).some(isStructuredStdoutReporter);
}

export function showRstest(): void {
  // Print a blank line to keep the greet log nice.
  // Some package managers automatically output a blank line, some do not.
  const { npm_execpath } = process.env;
  if (
    !npm_execpath ||
    npm_execpath.includes('npx-cli.js') ||
    npm_execpath.includes('.bun')
  ) {
    logger.log();
  }

  logger.greet(`  Rstest v${RSTEST_VERSION}`);
  logger.log('');
}
