import { afterEach, beforeEach, describe, expect, it, rs } from '@rstest/core';
import { determineAgent } from '../../src/utils/agent/detectAgent';

// cspell:ignore CLAUDECODE JUNIE
const AGENT_ENV_KEYS = [
  'RSTEST_NO_AGENT',
  'AI_AGENT',
  'ANTIGRAVITY_AGENT',
  'CLAUDECODE',
  'CLAUDE_CODE',
  'REPL_ID',
  'GEMINI_CLI',
  'CODEX_SANDBOX',
  'CODEX_THREAD_ID',
  'OPENCODE',
  'AUGMENT_AGENT',
  'GOOSE_PROVIDER',
  'JUNIE_DATA',
  'JUNIE_SHIM_PATH',
  'COPILOT_AGENT',
  'COPILOT_CLI',
  'CURSOR_AGENT',
  'EDITOR',
  'TERM_PROGRAM',
] as const;

describe('determineAgent', () => {
  beforeEach(() => {
    for (const key of AGENT_ENV_KEYS) {
      rs.stubEnv(key, undefined);
    }
  });

  afterEach(() => {
    rs.unstubAllEnvs();
  });

  it('delegates agent detection to std-env', () => {
    rs.stubEnv('AI_AGENT', 'custom-agent');

    expect(determineAgent()).toEqual({
      isAgent: true,
      agent: { name: 'custom-agent' },
    });
  });

  it('detects Antigravity via ANTIGRAVITY_AGENT fallback', () => {
    rs.stubEnv('ANTIGRAVITY_AGENT', '1');

    expect(determineAgent()).toEqual({
      isAgent: true,
      agent: { name: 'antigravity' },
    });
  });

  it('prefers std-env detection over ANTIGRAVITY_AGENT fallback', () => {
    rs.stubEnv('AI_AGENT', 'custom-agent');
    rs.stubEnv('ANTIGRAVITY_AGENT', '1');

    expect(determineAgent()).toEqual({
      isAgent: true,
      agent: { name: 'custom-agent' },
    });
  });

  it('keeps opt-out highest priority', () => {
    rs.stubEnv('RSTEST_NO_AGENT', '1');
    rs.stubEnv('AI_AGENT', 'custom-agent');

    expect(determineAgent()).toEqual({
      isAgent: false,
      agent: undefined,
    });

    rs.stubEnv('AI_AGENT', undefined);
    rs.stubEnv('ANTIGRAVITY_AGENT', '1');

    expect(determineAgent()).toEqual({
      isAgent: false,
      agent: undefined,
    });
  });
});
