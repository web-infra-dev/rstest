import type { AssetFiles, EntryInfo, SerializedError } from '../../types';

export const GLOBAL_SETUP_MESSAGE_TAG = '__rstest_global_setup__' as const;

export type GlobalSetupPayload = {
  color: boolean;
  entries: EntryInfo[];
  assetFiles: AssetFiles;
  sourceMaps: Record<string, string>;
  interopDefault: boolean;
  outputModule: boolean;
  federation: boolean;
};

export type GlobalSetupResult = {
  success: boolean;
  hasTeardown: boolean;
  envChanges?: Record<string, string | undefined>;
  errors?: SerializedError[];
};

export type GlobalTeardownResult = {
  success: boolean;
  errors?: SerializedError[];
};

export type GlobalSetupCall =
  { type: 'setup'; payload: GlobalSetupPayload } | { type: 'teardown' };

export type GlobalSetupRequest = GlobalSetupCall & {
  [GLOBAL_SETUP_MESSAGE_TAG]: true;
  id: number;
};

export type GlobalSetupResultByType = {
  setup: GlobalSetupResult;
  teardown: GlobalTeardownResult;
};

export type GlobalSetupResponse<
  T extends keyof GlobalSetupResultByType = keyof GlobalSetupResultByType,
> = {
  [GLOBAL_SETUP_MESSAGE_TAG]: true;
  id: number;
  result: GlobalSetupResultByType[T];
};

const hasGlobalSetupTag = (
  value: unknown,
): value is Record<string, unknown> & { [GLOBAL_SETUP_MESSAGE_TAG]: true } =>
  typeof value === 'object' &&
  value !== null &&
  (value as { [GLOBAL_SETUP_MESSAGE_TAG]?: unknown })[
    GLOBAL_SETUP_MESSAGE_TAG
  ] === true;

export const isGlobalSetupRequest = (
  value: unknown,
): value is GlobalSetupRequest =>
  hasGlobalSetupTag(value) &&
  typeof value.id === 'number' &&
  (value.type === 'teardown' ||
    (value.type === 'setup' &&
      typeof value.payload === 'object' &&
      value.payload !== null));

export const isGlobalSetupResponse = (
  value: unknown,
): value is GlobalSetupResponse =>
  hasGlobalSetupTag(value) &&
  typeof value.id === 'number' &&
  typeof value.result === 'object' &&
  value.result !== null &&
  typeof (value.result as { success?: unknown }).success === 'boolean';
