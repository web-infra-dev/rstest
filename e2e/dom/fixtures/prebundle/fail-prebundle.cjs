const fs = require('node:fs/promises');
const { syncBuiltinESMExports } = require('node:module');
const originalWriteFile = fs.writeFile;

// Exercise the forced, out-of-matrix path without another jsdom installation.
if (process.env.PREBUNDLE_FAILURE === 'probe') {
  const originalReadFile = fs.readFile;
  fs.readFile = async function (path, ...args) {
    const data = await originalReadFile.call(this, path, ...args);
    if (
      typeof data === 'string' &&
      /[/\\]jsdom[/\\]package\.json$/.test(String(path))
    ) {
      return JSON.stringify({ ...JSON.parse(data), version: '28.1.0' });
    }
    return data;
  };
}

const wrapJsdomExport = (data, body) =>
  data.replace(
    "export * from 'jsdom';",
    `import __rstestJsdomFs from 'node:fs';
import __rstestNodeModule from 'node:module';
import { CookieJar, JSDOM as __RstestBaseJSDOM, VirtualConsole } from 'jsdom';
export { CookieJar, VirtualConsole };
export class JSDOM extends __RstestBaseJSDOM {
  constructor(...args) {
    super(...args);
    ${body}
  }
}`,
  );

// Inject failures or instrumentation only into generated environment entries, never the native package.
fs.writeFile = function (path, data, ...args) {
  if (
    String(path).includes('rstest-test-environments-') &&
    String(path).endsWith('entry.mjs')
  ) {
    // The generated entry is only written inside the prebundle child.
    if (process.env.PREBUNDLE_WAIT_MARKER) {
      const marker = process.env.PREBUNDLE_WAIT_MARKER;
      const observedMarker = process.env.PREBUNDLE_OBSERVED_MARKER;
      const syncFs = require('node:fs');
      const deadline = Date.now() + 10_000;
      const waitForMarker = async () => {
        while (!syncFs.existsSync(marker)) {
          if (Date.now() > deadline) {
            throw new Error(
              `Timed out waiting for sibling project marker: ${marker}`,
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (observedMarker) {
          syncFs.writeFileSync(observedMarker, 'observed');
        }
        return originalWriteFile.call(this, path, data, ...args);
      };
      return waitForMarker();
    }
    if (process.env.PREBUNDLE_FAILURE === 'interrupt') {
      process.stdout.write('building jsdom prebundle\n');
    } else if (process.env.PREBUNDLE_FAILURE === 'crash') {
      process.kill(process.pid, 'SIGKILL');
    } else if (process.env.PREBUNDLE_FAILURE === 'build') {
      data += '\nexport const = ;';
    } else if (process.env.PREBUNDLE_FAILURE === 'load') {
      data += '\nthrow new Error("injected prebundle load failure");';
    } else if (process.env.PREBUNDLE_FAILURE === 'constructor') {
      data = data.replace(
        "export * from 'jsdom';",
        `export { CookieJar, VirtualConsole } from 'jsdom';
export class JSDOM {
  constructor() {
    throw new Error('injected jsdom constructor failure');
  }
}`,
      );
    } else if (process.env.PREBUNDLE_FAILURE === 'probe') {
      data = wrapJsdomExport(
        data,
        `this.window.getComputedStyle = () => { throw new Error("injected prebundle probe failure"); };`,
      );
    } else if (process.env.PREBUNDLE_JSDOM_LOG) {
      data = wrapJsdomExport(
        data,
        `if (process.env.PREBUNDLE_JSDOM_LOG) { __rstestJsdomFs.appendFileSync(process.env.PREBUNDLE_JSDOM_LOG, JSON.stringify({ event: "setup", directory: __rstestNodeModule.getCompileCacheDir?.() }) + "\\n"); }`,
      );
      data += `
const flush = __rstestNodeModule.flushCompileCache;
if (flush) {
  __rstestNodeModule.flushCompileCache = () => {
    __rstestJsdomFs.appendFileSync(process.env.PREBUNDLE_JSDOM_LOG, JSON.stringify({ event: 'flush' }) + "\\n");
    return flush();
  };
}
`;
    }
  }
  return originalWriteFile.call(this, path, data, ...args);
};
syncBuiltinESMExports();
