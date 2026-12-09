import { type Group, OverviewGroup } from '@rspress/core/theme';
import testConfigPages from '@en/config/test/_meta.json';
import styles from './ConfigOverview.module.scss';
import { useI18nUrl } from './utils';

export interface GroupItem {
  text: string;
  link: string;
}

export interface BasicGroup {
  name: string;
  items?: string[];
}

const OVERVIEW_GROUPS: BasicGroup[] = [
  {
    name: 'basic',
    items: [
      'root',
      'name',
      'include',
      'exclude',
      'setupFiles',
      'globalSetup',
      'projects',
      'passWithNoTests',
      'allowOnly',
      'onlyFailures',
      'includeSource',
      'forceRerunTriggers',
      'testNamePattern',
      'extends',
    ],
  },
  {
    name: 'runtime',
    items: [
      'globals',
      'env',
      'bail',
      'retry',
      'repeats',
      'testTimeout',
      'hookTimeout',
      'sequence',
      'teardownTimeout',
      'maxConcurrency',
      'expect',
    ],
  },
  {
    name: 'mock',
    items: [
      'clearMocks',
      'resetMocks',
      'restoreMocks',
      'unstubEnvs',
      'unstubGlobals',
    ],
  },
  {
    name: 'environment',
    items: ['pool', 'isolate', 'testEnvironment', 'federation'],
  },
  {
    name: 'browser',
    items: [
      'browser.enabled',
      'browser.provider',
      'browser.instances',
      'browser.headless',
      'browser.screenshotFailures',
      'browser.viewport',
      'browser.port',
      'browser.strictPort',
      'browser.providerOptions',
      'browser.expect.toMatchScreenshot',
    ],
  },
  {
    name: 'snapshot',
    items: ['update', 'snapshotFormat', 'resolveSnapshotPath'],
  },
  {
    name: 'output',
    items: [
      'coverage',
      'reporters',
      'includeTaskLocation',
      'logHeapUsage',
      'detectAsyncLeaks',
      'hideSkippedTests',
      'hideSkippedTestFiles',
      'slowTestThreshold',
      'chaiConfig',
    ],
  },
  {
    name: 'console',
    items: [
      'silent',
      'onConsoleLog',
      'printConsoleTrace',
      'disableConsoleIntercept',
    ],
  },
];

function camelToKebab(str: string) {
  return str.replace(/[A-Z]/g, (match) => `-${match.toLowerCase()}`);
}

const overviewTestConfigPages = new Set(
  OVERVIEW_GROUPS.flatMap((group) =>
    (group.items ?? []).map((item) => camelToKebab(item.split('.')[0] ?? item)),
  ),
);
const missingTestConfigPages = testConfigPages.filter(
  (page) => !overviewTestConfigPages.has(page),
);

if (missingTestConfigPages.length > 0) {
  throw new Error(
    `Test config pages are missing from the overview: ${missingTestConfigPages.join(', ')}`,
  );
}

export default function Overview() {
  const tUrl = useI18nUrl();

  const group: Group = {
    name: '',
    items: OVERVIEW_GROUPS.map((item) => ({
      text: item.name,
      link: '',
      items: item.items?.map((item) => {
        const dotIndex = item.indexOf('.');
        const target = dotIndex === -1 ? item : item.slice(0, dotIndex);
        const anchor = dotIndex === -1 ? undefined : item.slice(dotIndex + 1);
        const hash = anchor
          ? `#${anchor.toLowerCase().replaceAll('.', '')}`
          : '';

        return {
          link: tUrl(`/config/test/${camelToKebab(target)}${hash}`),
          text: anchor ?? item,
        };
      }),
    })),
  };

  return (
    <div className={styles.overview}>
      <OverviewGroup group={group} />
    </div>
  );
}

const BUILD_OVERVIEW_GROUPS: BasicGroup[] = [
  {
    name: 'top level',
    items: ['plugins'],
  },
  {
    name: 'source',
    items: [
      'source.decorators',
      'source.transformImport',
      'source.assetsInclude',
      'source.define',
      'source.exclude',
      'source.include',
      'source.tsconfigPath',
    ],
  },
  {
    name: 'output',
    items: [
      'output.module',
      'output.externals',
      'output.bundleDependencies',
      'output.cssModules',
      'output.emitAssets',
      'output.cleanDistPath',
      'output.distPath',
    ],
  },
  {
    name: 'resolve',
    items: [
      'resolve.aliasStrategy',
      'resolve.alias',
      'resolve.dedupe',
      'resolve.extensions',
      'resolve.conditionNames',
      'resolve.mainFields',
    ],
  },
  {
    name: 'tools',
    items: ['tools.bundlerChain', 'tools.rspack', 'tools.swc'],
  },
  {
    name: 'dev',
    items: ['dev.writeToDisk'],
  },
  {
    name: 'performance',
    items: ['performance.buildCache'],
  },
];

export function BuildOverview() {
  const tUrl = useI18nUrl();

  const group: Group = {
    name: '',
    items: BUILD_OVERVIEW_GROUPS.map((groupItem) => ({
      text: groupItem.name,
      link:
        groupItem.name === 'top level'
          ? ''
          : tUrl(`/config/build/${groupItem.name}`),
      items: groupItem.items?.map((item) => {
        return {
          link:
            groupItem.name === 'top level'
              ? tUrl(`/config/build/${item}`)
              : tUrl(
                  `/config/build/${groupItem.name}#${item.toLowerCase().replace('.', '')}`,
                ),
          text: item,
        };
      }),
    })),
  };

  return (
    <div className={styles.overview}>
      <OverviewGroup group={group} />
    </div>
  );
}
