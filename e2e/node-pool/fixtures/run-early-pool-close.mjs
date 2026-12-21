import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRstest } from '@rstest/core/api';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pool = process.argv[2];
const pidFile = process.argv[3];

const isProcessAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
};

const setupCode = `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
`;
const setupDataUrl = `data:text/javascript;base64,${Buffer.from(setupCode).toString('base64')}`;

let workerPid = null;
let workerAliveAtRunEnd = null;

const rstest = await createRstest({
  cwd: join(__dirname, 'test'),
  config: {
    include: ['stack.test.ts'],
    isolate: false,
    pool: {
      type: pool,
      maxWorkers: 1,
    },
    setupFiles: [setupDataUrl],
    reporters: [
      {
        onTestRunEnd() {
          workerPid = Number(readFileSync(pidFile, 'utf8').trim());
          workerAliveAtRunEnd = isProcessAlive(workerPid);
        },
      },
    ],
  },
});

const result = await rstest.run();

console.log(
  `__EARLY_POOL_CLOSE__${JSON.stringify({
    status: result.status,
    workerPid,
    workerAliveAtRunEnd,
  })}__END__`,
);
