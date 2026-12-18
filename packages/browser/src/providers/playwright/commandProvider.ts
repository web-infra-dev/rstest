import type { BrowserCommandProvider } from '@rstest/core';
import type {
  BrowserContext,
  Frame,
  FrameLocator,
  Locator,
  Page,
} from 'playwright';
import { getRunnerFrame } from './dispatchBrowserRpc';

type PlaywrightCommandProvider = BrowserCommandProvider<{
  page: Page;
  context: BrowserContext;
  root: Page | FrameLocator;
  frame: () => Promise<Frame>;
}>;

const getHeadedContentFrame = async (
  iframe: Locator,
  testPath: string,
  projectName: string,
): Promise<Frame> => {
  const handle = await iframe.elementHandle();
  if (!handle) {
    throw new Error(
      `Runner iframe is not attached for testPath ${JSON.stringify(testPath)} and project ${JSON.stringify(projectName)}.`,
    );
  }
  try {
    const contentFrame = await handle.contentFrame();
    if (!contentFrame) {
      throw new Error(
        `Runner frame is not available for testPath ${JSON.stringify(testPath)} and project ${JSON.stringify(projectName)}.`,
      );
    }
    return contentFrame;
  } finally {
    await handle.dispose();
  }
};

export const createPlaywrightCommandProvider = async ({
  containerPage,
  runnerPage,
  testPath,
  projectName,
  timeoutFallbackMs,
}: {
  containerPage?: Page;
  runnerPage?: Page;
  testPath: string;
  projectName: string;
  timeoutFallbackMs: number;
}): Promise<PlaywrightCommandProvider> => {
  if (runnerPage) {
    return {
      name: 'playwright',
      page: runnerPage,
      context: runnerPage.context(),
      root: runnerPage,
      frame: async () => runnerPage.mainFrame(),
    };
  }
  if (!containerPage) {
    throw new Error('Browser page is not initialized for browser command.');
  }

  const { frame: root, iframe } = await getRunnerFrame(
    containerPage,
    testPath,
    projectName,
    Math.max(0, timeoutFallbackMs),
  );
  return {
    name: 'playwright',
    page: containerPage,
    context: containerPage.context(),
    root,
    frame: () => getHeadedContentFrame(iframe, testPath, projectName),
  };
};
