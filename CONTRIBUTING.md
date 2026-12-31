# Rstest contributing guide

Thanks for that you are interested in contributing to Rstest. Before starting your contribution, please take a moment to read the following guidelines.

## Before opening a pull request

To help your contribution go smoothly and save everyone time, please keep a few things in mind before opening a PR:

- **Issues labeled `needs:design`**: We're still exploring the API or architecture for these issues. You're very welcome to share your thoughts and join the design discussion in the issue first — holding off on opening a PR until the direction settles helps make sure your work doesn't go to waste.
- **Issues already assigned to a maintainer**: The assignee is already tracking or working on it. To avoid duplicated effort, it's best to hold off on opening a PR, and feel free to ping the assignee in the issue comments if the issue is urgent for you.
- **AI-assisted contributions**: Using AI tools as a personal assistant is welcome, as long as you understand the changes, verify them locally, and can follow up on review feedback.

## Install Node.js

Use [fnm](https://github.com/Schniz/fnm) or [nvm](https://github.com/nvm-sh/nvm) to run the command below. This will switch to the Node.js version specified in the project's `.nvmrc` file.

```bash
# with fnm
fnm use

# with nvm
nvm use
```

## Install dependencies

Enable [pnpm](https://pnpm.io/) with corepack:

```bash
corepack enable
```

Install dependencies:

```bash
pnpm install
```

What this will do:

- Install all dependencies.
- Create symlinks between packages in the monorepo
- Run the prepare script to set up Git hooks.

Then build all packages before running tests or e2e, as they consume the built output:

```bash
pnpm run build
```

## Making changes and building

Once you have set up the local development environment in your forked repository, we can start development.

### Checkout a new branch

It is recommended to develop on a new branch, as it will make things easier later when you submit a pull request:

```sh
git checkout -b MY_BRANCH_NAME
```

### Build the package

Use pnpm to build a specific package:

```sh
pnpm --filter @rstest/core run build
```

Build all packages:

```sh
pnpm run build
```

You can also use the watch mode to automatically rebuild the package when you make changes:

```sh
pnpm --filter @rstest/core run build --watch
```

## Testing

Run unit tests:

```sh
pnpm test
```

Run e2e tests:

```sh
pnpm e2e
```

### Browser e2e tests

Browser-mode e2e fixtures set `headless: true` in their `rstest.config.ts` so no browser windows pop up locally. A few headed smoke tests (tests that explicitly need a visible browser, e.g. viewport assertions) are skipped locally by default and only run on CI. Run them from the `e2e/` directory, for example:

```bash
cd e2e && RSTEST_E2E_RUN_HEADED=true pnpm test browser-mode/basic.test.ts
```

## Releasing

Repository maintainers can publish new versions of changed packages.

1. Run the local release command `pnpm bump` to bump all Rstest packages together.
2. The command will prompt for a bump type. It creates a local commit only (no tag, no push).
3. Open a pull request with a title like `release: 0.7.10` and ensure CI passes.
4. Trigger the [release action](https://github.com/web-infra-dev/rstest/actions/workflows/release.yml) to publish packages to npm.
5. Merge the release pull request to `main`.
6. Use the `create-draft-release-notes` skill to create a draft [GitHub release note](https://github.com/web-infra-dev/rstest/releases). Review the draft release note, optionally add release highlights, and publish it.
