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

export type GlobalSetupResults = {
  setup: {
    success: boolean;
    hasTeardown: boolean;
    envChanges?: Record<string, string | undefined>;
    errors?: SerializedError[];
  };
  teardown: {
    success: boolean;
    errors?: SerializedError[];
  };
};

export type GlobalSetupCall =
  { type: 'setup'; payload: GlobalSetupPayload } | { type: 'teardown' };

export type GlobalSetupRequest = GlobalSetupCall & {
  [GLOBAL_SETUP_MESSAGE_TAG]: true;
  id: number;
};

export type GlobalSetupResponse<
  T extends keyof GlobalSetupResults = keyof GlobalSetupResults,
> = {
  [GLOBAL_SETUP_MESSAGE_TAG]: true;
  id: number;
  result: GlobalSetupResults[T];
};

const isTaggedMessage = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  (value as Record<string, unknown>)[GLOBAL_SETUP_MESSAGE_TAG] === true &&
  typeof (value as Record<string, unknown>).id === 'number';

export const isGlobalSetupRequest = (
  value: unknown,
): value is GlobalSetupRequest =>
  isTaggedMessage(value) &&
  (value.type === 'teardown' ||
    (value.type === 'setup' &&
      typeof value.payload === 'object' &&
      value.payload !== null));

export const isGlobalSetupResponse = (
  value: unknown,
): value is GlobalSetupResponse =>
  isTaggedMessage(value) &&
  typeof value.result === 'object' &&
  value.result !== null &&
  typeof (value.result as { success?: unknown }).success === 'boolean';
