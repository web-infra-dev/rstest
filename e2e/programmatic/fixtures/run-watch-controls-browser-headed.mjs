import { createServer } from 'node:http';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRstest } from '@rstest/core/api';

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const root = join(fixtureDir, `.watch-controls-browser-headed-${process.pid}`);
const port = Number(process.argv[2]);

const chromeChannel =
  process.env.RSTEST_E2E_CHROME_CHANNEL ||
  (process.env.CI ? 'chrome' : undefined);
const providerOptions = chromeChannel
  ? { launch: { channel: chromeChannel } }
  : undefined;

const waitForCondition = async (predicate, label, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const basenameOf = (filePath) =>
  filePath.replaceAll('\\', '/').split('/').pop();

let pingCount = 0;
const pingServer = createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url === '/ping') {
    pingCount += 1;
  }
  res.writeHead(200);
  res.end('ok');
});

await new Promise((resolve) => pingServer.listen(0, '127.0.0.1', resolve));
const pingPort = pingServer.address().port;
const pingUrl = `http://127.0.0.1:${pingPort}/ping`;

await mkdir(root, { recursive: true });
await writeFile(
  join(root, 'slow-timer.test.ts'),
  `import { expect, it } from '@rstest/core';

it('slow headed timer case', async () => {
  const sendPing = () => {
    void fetch(${JSON.stringify(pingUrl)}).catch(() => {});
  };
  sendPing();
  setInterval(sendPing, 50);
  console.log('__HEADED_SLOW_STARTED__');
  await new Promise((resolve) => setTimeout(resolve, 30_000));
  expect(true).toBe(true);
});
`,
);
await writeFile(
  join(root, 'fast.test.ts'),
  `import { expect, it } from '@rstest/core';

it('fast headed case', () => {
  expect(document.createElement('div').tagName).toBe('DIV');
});
`,
);

let watcher;
try {
  let slowStarted = false;
  const rstest = await createRstest({
    cwd: root,
    config: {
      include: ['*.test.ts'],
      reporters: [],
      browser: {
        enabled: true,
        provider: 'playwright',
        headless: false,
        port,
        strictPort: true,
        providerOptions,
      },
    },
  });

  watcher = await rstest.watch({
    initialRun: false,
    autoRun: false,
    reporters: [
      {
        onUserConsoleLog(log) {
          if (log.content.includes('__HEADED_SLOW_STARTED__')) {
            slowStarted = true;
          }
        },
      },
    ],
  });

  const slowPending = watcher.rerun({ filters: ['slow-timer'] });
  await waitForCondition(
    () => slowStarted && pingCount > 0,
    'headed slow timer ping',
  );
  await watcher.cancel();
  const cancelledResult = await slowPending;

  // Record ping count immediately after cancel() settles, then run fast.test.ts
  // and wait 250ms; the unmounted slow-timer iframe must emit 0 additional pings.
  const pingsRightAfterCancel = pingCount;
  const fastResult = await watcher.rerun({ filters: ['fast'] });
  await sleep(250);
  const pingsAfterFollowUp = pingCount;

  await watcher.close();
  watcher = undefined;

  const payload = {
    cancelled: cancelledResult.cancelled,
    pingsBeforeCancel: pingsRightAfterCancel,
    extraPingsAfterCancel: pingsAfterFollowUp - pingsRightAfterCancel,
    fastStatus: fastResult.status,
    fastRerunPaths: fastResult.rerunTestPaths.map(basenameOf),
  };
  console.log(`__RSTEST_API_RESULT__${JSON.stringify(payload)}__END__`);
} finally {
  await watcher?.close().catch(() => {});
  await new Promise((resolve) => pingServer.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
}
