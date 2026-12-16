import type { BrowserCommandProvider } from '@rstest/core';
import type { Frame, FrameLocator, Locator, Page } from 'playwright';
import { getRunnerFrame } from './dispatchBrowserRpc';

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
}): Promise<BrowserCommandProvider> => {
  const targetPage = runnerPage ?? containerPage;
  if (!targetPage) {
    throw new Error('Browser page is not initialized for browser command.');
  }

  let root: Page | FrameLocator;
  let frame: () => Promise<Frame>;

  if (runnerPage) {
    root = runnerPage;
    frame = async () => runnerPage.mainFrame();
  } else {
    const headedRunner = await getRunnerFrame(
      targetPage,
      testPath,
      projectName,
      Math.max(0, timeoutFallbackMs),
    );
    root = headedRunner.frame;
    frame = () =>
      getHeadedContentFrame(headedRunner.iframe, testPath, projectName);
  }

  return {
    name: 'playwright',
    page: targetPage,
    context: targetPage.context(),
    root,
    frame,
  };
};
