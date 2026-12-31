import { exec } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The package as npm would publish it: built, packed, and installed from the
// tarball in a folder outside the repo, with the newest Express it supports
// (the other tests run on Express 4).
const run = promisify(exec);
const root = fileURLToPath(new URL('..', import.meta.url));
let clean: string;

// A script for the clean folder: one page through the middleware, from a real
// sources server.
const APP = `
const { createServer } = require('node:http');
const listen = server => new Promise(resolve =>
  server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port)));

module.exports = async ({ serverTagMiddleware, default: byDefault }, express) => {
  if (serverTagMiddleware !== byDefault) throw new Error('the default export is not the middleware');
  const sources = createServer((req, res) => res.end('["https://one.example/a.js"]'));
  const app = express();
  app.use(serverTagMiddleware({ remoteUrl: await listen(sources), retries: 1 }));
  app.get('/', (req, res) => { res.send('<html><head></head></html>'); });
  const server = createServer(app);
  const { get } = require('node:http');
  get(await listen(server), res => {
    res.pipe(process.stdout);
    res.on('end', () => process.exit());
  });
};
`;

const TYPES = `
const middleware = serverTagMiddleware({ remoteUrl: 'https://s.example/' });
const tag: string = generateScriptTags(['https://one.example/a.js']);
const position: ServerTagMiddlewareOptions['injectPosition'] = '<head>';
// @ts-expect-error remoteUrl is required, so the types are the real ones
serverTagMiddleware({});
export { middleware, tag, position };
`;
const NAMES = `{ serverTagMiddleware, generateScriptTags, type ServerTagMiddlewareOptions }`;

beforeAll(async () => {
  clean = mkdtempSync(join(tmpdir(), 'server-tag-express-'));
  await run('npm run build', { cwd: root });
  const { stdout } = await run(`npm pack --ignore-scripts --pack-destination "${clean}"`, { cwd: root });
  const tarball = stdout.trim().split('\n').pop()!.trim();

  writeFileSync(join(clean, 'package.json'), '{ "private": true }');
  await run(
    `npm install --prefer-offline --no-audit --no-fund ./${tarball} express@5 @types/express@5 @types/node@20`,
    { cwd: clean }
  );

  writeFileSync(join(clean, 'app.cjs'), APP);
  writeFileSync(
    join(clean, 'require.cjs'),
    `require('./app.cjs')(require('@adunblock/server-tag-express'), require('express'));`
  );
  writeFileSync(
    join(clean, 'import.mjs'),
    `import * as serverTag from '@adunblock/server-tag-express';
import express from 'express';
import app from './app.cjs';
app(serverTag, express);`
  );
  writeFileSync(join(clean, 'types.cts'), `import ${NAMES} from '@adunblock/server-tag-express';${TYPES}`);
  writeFileSync(join(clean, 'types.mts'), `import ${NAMES} from '@adunblock/server-tag-express';${TYPES}`);
}, 180_000);

afterAll(() => {
  if (clean) rmSync(clean, { recursive: true, force: true });
});

describe.concurrent('the packed package', () => {
  const page =
    '<html><head><script data-cfasync="false" nowprocket src="https://one.example/a.js" async></script>\n</head></html>';

  it.each(['require.cjs', 'import.mjs'])('serves a page with the tag through %s', async file => {
    const { stdout, stderr } = await run(`node ${file}`, { cwd: clean });
    expect(stderr).toBe('');
    expect(stdout).toBe(page);
  }, 30_000);

  it.each([
    ['nodenext', 'nodenext', 'types.cts types.mts'],
    ['esnext', 'bundler', 'types.mts'],
    ['commonjs', 'node10', 'types.cts'],
  ])('has types for module %s, resolution %s', async (module, resolution, files) => {
    const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
    // tsc prints its errors on stdout and exits non-zero, which rejects.
    const { stdout } = await run(
      `node "${tsc}" --noEmit --strict --target es2020 --module ${module} --moduleResolution ${resolution} --types node ${files}`,
      { cwd: clean }
    ).catch(error => ({ stdout: error.stdout || error.message }));
    expect(stdout).toBe('');
  }, 60_000);
});
