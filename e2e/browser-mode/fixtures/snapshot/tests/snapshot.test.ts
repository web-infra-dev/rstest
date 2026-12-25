import { describe, expect, it } from '@rstest/core';

describe('browser snapshot', async () => {
  await Promise.resolve();
  it('should match object snapshot', () => {
    const user = {
      name: 'Alice',
      age: 30,
      email: 'alice@example.com',
    };
    expect(user).toMatchSnapshot();
  });

  it('should match string snapshot', () => {
    const greeting = 'Hello, Browser World!';
    expect(greeting).toMatchSnapshot();
  });

  it('should match DOM element snapshot', () => {
    const div = document.createElement('div');
    div.className = 'container';
    div.innerHTML = '<span>Test Content</span>';
    expect(div.outerHTML).toMatchSnapshot();
  });

  it('captures changes to a DOM fragment', () => {
    const range = document.createRange();
    const before = range.createContextualFragment('<button>Save</button>');
    const after = range.createContextualFragment('<button>Saved</button>');
    expect(before).toMatchDiffSnapshot(after);
  });

  it('should omit shadow root from snapshots by default', () => {
    const element = document.createElement('div');
    element.textContent = 'light content';
    element.attachShadow({ mode: 'open' }).innerHTML =
      '<span>shadow content</span>';
    expect(element).toMatchSnapshot();
  });

  it('should match array snapshot', () => {
    const items = ['apple', 'banana', 'cherry'];
    expect(items).toMatchSnapshot();
  });

  it('should match nested object snapshot', () => {
    const data = {
      users: [
        { id: 1, name: 'John' },
        { id: 2, name: 'Jane' },
      ],
      meta: {
        total: 2,
        page: 1,
      },
    };
    expect(data).toMatchSnapshot();
  });
});
