import { render } from '@rstest/browser-react';
import { beforeEach, describe, expect, it } from '@rstest/core';
import { Counter } from '../src/App';

describe('@rstest/browser-react auto-cleanup across files', () => {
  beforeEach(() => {
    expect(document.querySelector('[data-testid="wrapper"]')).toBeNull();
    expect(document.querySelectorAll('.counter')).toHaveLength(0);
  });

  it('cleans up mounts left behind by an earlier test file', async () => {
    await render(<Counter title="second-file-first" />);
    expect(document.querySelectorAll('.counter')).toHaveLength(1);
  });

  it('cleans up mounts between tests in the reused file', async () => {
    await render(<Counter title="second-file-second" />);
    expect(document.querySelectorAll('.counter')).toHaveLength(1);
  });
});
