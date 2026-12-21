<picture>
  <img alt="Rstest Banner" src="https://assets.rspack.rs/rstest/rstest-banner.png">
</picture>

# @rstest/browser

Browser mode support for [Rstest](https://rstest.rs). Runs tests in real browsers (Chromium, Firefox, and WebKit) via Playwright instead of a simulated DOM, with a built-in interactive test UI for headed runs.

## Installation

Install `@rstest/browser` alongside `@rstest/core` and `playwright`, then download the browser binary you need:

```bash
npm add -D @rstest/core @rstest/browser playwright
npx playwright install chromium
```

Or initialize Browser Mode automatically:

```bash
npx @rstest/core init browser
```

## Usage

Enable Browser Mode in `rstest.config.ts`:

```ts
import { defineConfig } from '@rstest/core';

export default defineConfig({
  browser: {
    enabled: true,
    provider: 'playwright',
  },
});
```

Write tests with the Playwright-style `page` Locator API and `expect.element`:

```ts
import { page } from '@rstest/browser';
import { expect, test } from '@rstest/core';

test('increments counter on click', async () => {
  document.body.innerHTML = '<button>Count: 0</button>';

  const button = document.querySelector('button')!;
  let count = 0;
  button.addEventListener('click', () => {
    count += 1;
    button.textContent = `Count: ${count}`;
  });

  await expect
    .element(page.getByRole('button', { name: 'Count: 0' }))
    .toBeVisible();
  await page.getByRole('button', { name: 'Count: 0' }).click();
  await expect.element(page.getByText('Count: 1')).toBeVisible();
});
```

For React component testing, pair `@rstest/browser` with [`@rstest/browser-react`](https://www.npmjs.com/package/@rstest/browser-react).

## Exports

The default entry (`@rstest/browser`) exports:

- `page` - Query DOM elements (`getByRole`, `getByText`, `getByTestId`, `locator`, etc.), drive `page.keyboard`, and resize the viewport via `page.viewport()`.
- `Locator` - Chainable locator class supporting actions (`click`, `fill`, `hover`, `press`, `selectOption`, etc.) and filters.
- `setTestIdAttribute` - Configure the attribute used by `getByTestId()` (defaults to `'data-testid'`).

Importing `@rstest/browser` also augments `@rstest/core`'s `expect` with `expect.element(...)` and `toMatchScreenshot(...)`.

## Documentation

- [Browser mode guide](https://rstest.rs/guide/browser-testing)
- [Getting started](https://rstest.rs/guide/browser-testing/getting-started)
- [Browser configuration](https://rstest.rs/config/test/browser)
- [Browser mode API reference](https://rstest.rs/api/runtime-api/browser-mode/)

## Compatibility

- Requires the exact matching version of `@rstest/core`.
- Requires `playwright` `>= 1.52.0`.
- Node.js `^20.19.0 || >=22.12.0`.

## License

MIT. See `LICENSE.md`, `LICENSE-APACHE-2.0`, and `NOTICE` in the package for third-party attributions.
