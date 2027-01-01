import { readFileSync } from 'node:fs';
import { createServer, request, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  serverTagMiddleware,
  generateScriptTags,
  getScripts,
  injectScripts,
  withDomain,
  clearCache,
  getCacheSize,
} from '../src/index.js';

const SCRIPT_1 = 'https://one.example/a.js';
const SCRIPT_2 = 'https://two.example/b.js';

// A stand-in for the sources endpoint: records each query it receives.
let sources: Server;
let sourcesUrl: string;
let answer: (res: ServerResponse) => void;
const queries: URLSearchParams[] = [];

const good = (res: ServerResponse) => void res.end(JSON.stringify([SCRIPT_1, SCRIPT_2]));

function listen(server: Server): Promise<string> {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}

async function get(app: express.Express, path: string, host?: string) {
  const server = createServer(app);
  const base = await listen(server);
  try {
    // node:http, not fetch: fetch won't send a Host header of our choosing.
    return await new Promise<string>((resolve, reject) => {
      const req = request(base + path, host ? { headers: { host } } : {}, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => (body += chunk));
        res.on('end', () => resolve(body));
      });
      req.on('error', reject);
      req.end();
    });
  } finally {
    server.close();
  }
}

function appWith(options: Parameters<typeof serverTagMiddleware>[0]) {
  const app = express();
  app.use(serverTagMiddleware({ retries: 1, ...options }));
  app.get('/tag', (_req, res) => {
    res.type('text/plain').send(res.locals.serverTagHtml);
  });
  app.get('/page', (_req, res) => {
    res.type('html').send('<html><head></head><body></body></html>');
  });
  return app;
}

beforeAll(async () => {
  sources = createServer((req, res) => {
    queries.push(new URL(req.url!, 'http://x').searchParams);
    res.setHeader('Content-Type', 'application/json');
    answer(res);
  });
  sourcesUrl = (await listen(sources)) + '/api/vendor_scripts';
});

afterAll(() => {
  sources.closeAllConnections();
  sources.close();
});

beforeEach(() => {
  clearCache();
  queries.length = 0;
  answer = good;
});

describe('generateScriptTags', () => {
  it('prints data-cfasync and nowprocket before src, async after', () => {
    expect(generateScriptTags([SCRIPT_1])).toBe(
      `<script data-cfasync="false" nowprocket src="${SCRIPT_1}" async></script>`
    );
  });

  it('prints caller attributes after src', () => {
    expect(generateScriptTags([SCRIPT_1], { 'data-code': '12345678' })).toBe(
      `<script data-cfasync="false" nowprocket src="${SCRIPT_1}" async data-code="12345678"></script>`
    );
  });

  it('keeps a caller-passed data-cfasync ahead of src, once', () => {
    expect(
      generateScriptTags([SCRIPT_1], { 'data-cfasync': 'false', 'data-code': '1' })
    ).toBe(
      `<script data-cfasync="false" nowprocket src="${SCRIPT_1}" async data-code="1"></script>`
    );
  });

  it('lets a caller drop the leading defaults or async', () => {
    expect(
      generateScriptTags([SCRIPT_1], { 'data-cfasync': false, nowprocket: false, async: false })
    ).toBe(`<script src="${SCRIPT_1}"></script>`);
  });

  it('renders only the first valid URL', () => {
    expect(generateScriptTags(['javascript:alert(1)', SCRIPT_1, SCRIPT_2])).toBe(
      `<script data-cfasync="false" nowprocket src="${SCRIPT_1}" async></script>`
    );
    expect(generateScriptTags([])).toBe('');
  });
});

describe('withDomain', () => {
  it('appends the domain, URL-encoded, keeping the existing query', () => {
    expect(withDomain('https://s.example/api/vendor_scripts/v1?x=1', 'ex ample.com')).toBe(
      'https://s.example/api/vendor_scripts/v1?x=1&domain=ex+ample.com'
    );
  });

  it('leaves the URL alone without a domain or when it already has one', () => {
    expect(withDomain('https://s.example/a', undefined)).toBe('https://s.example/a');
    expect(withDomain('https://s.example/a', '')).toBe('https://s.example/a');
    expect(withDomain('https://s.example/a?domain=mine.com', 'other.com')).toBe(
      'https://s.example/a?domain=mine.com'
    );
  });
});

describe('serverTagMiddleware', () => {
  it('sends the request hostname as the domain by default', async () => {
    const html = await get(appWith({ remoteUrl: sourcesUrl, injectIntoHtml: false }), '/tag', 'www.publisher.com:8080');
    expect(queries.map(q => q.get('domain'))).toEqual(['www.publisher.com']);
    expect(html).toBe(`<script data-cfasync="false" nowprocket src="${SCRIPT_1}" async></script>`);
  });

  it('uses the domain option over the request host', async () => {
    await get(appWith({ remoteUrl: sourcesUrl, domain: 'chosen.com', injectIntoHtml: false }), '/tag', 'other.com');
    expect(queries.map(q => q.get('domain'))).toEqual(['chosen.com']);
  });

  it('keeps a domain already in remoteUrl (existing callers)', async () => {
    await get(appWith({ remoteUrl: `${sourcesUrl}?domain=fixed.com`, injectIntoHtml: false }), '/tag', 'other.com');
    expect(queries.map(q => q.getAll('domain'))).toEqual([['fixed.com']]);
  });

  it('caches per domain', async () => {
    const app = appWith({ remoteUrl: sourcesUrl, injectIntoHtml: false });
    await get(app, '/tag', 'a.com');
    await get(app, '/tag', 'a.com');
    await get(app, '/tag', 'b.com');
    expect(queries.map(q => q.get('domain'))).toEqual(['a.com', 'b.com']);
    expect(getCacheSize()).toBe(2);
  });

  it('injects the tag with scriptAttributes into HTML responses', async () => {
    const html = await get(
      appWith({ remoteUrl: sourcesUrl, scriptAttributes: { 'data-code': '12345678' } }),
      '/page',
      'publisher.com'
    );
    expect(html).toBe(
      `<html><head><script data-cfasync="false" nowprocket src="${SCRIPT_1}" async data-code="12345678"></script>\n</head><body></body></html>`
    );
  });
});

describe('when the sources endpoint is slow or down', () => {
  const MINUTE = 60_000;
  const GOOD = [SCRIPT_1, SCRIPT_2];
  const look = async () => (await getScripts(sourcesUrl)).js;
  const failing = (res: ServerResponse) => void res.writeHead(500).end();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['never answers', () => {}],
    ['stalls after its headers', (res: ServerResponse) => void res.write('[')],
  ])('gives up after 3 seconds when it %s, and asks again only 5 minutes later', async (_name, slow) => {
    answer = slow;
    const started = performance.now();
    expect(await look()).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3500);

    vi.advanceTimersByTime(4 * MINUTE);
    expect(await look()).toEqual([]);
    expect(queries).toHaveLength(1);

    answer = good;
    vi.advanceTimersByTime(2 * MINUTE);
    expect(await look()).toEqual(GOOD);
  });

  it('keeps the last good list for a day, then none', async () => {
    await look();

    answer = failing;
    vi.advanceTimersByTime(6 * MINUTE);
    expect(await look()).toEqual(GOOD);
    vi.advanceTimersByTime(4 * MINUTE);
    expect(await look()).toEqual(GOOD);
    expect(queries).toHaveLength(2);

    vi.advanceTimersByTime(23 * 60 * MINUTE);
    expect(await look()).toEqual(GOOD);
    vi.advanceTimersByTime(60 * MINUTE);
    expect(await look()).toEqual([]);
    expect(queries).toHaveLength(4);
  });

  it('makes one request wait for a new list, and the others use the old one', async () => {
    await look();

    vi.advanceTimersByTime(6 * MINUTE);
    const asked = new Promise<ServerResponse>(resolve => (answer = resolve));
    const waiting = look();
    expect(await look()).toEqual(GOOD);
    (await asked).end(JSON.stringify([SCRIPT_2]));
    expect(await waiting).toEqual([SCRIPT_2]);
    expect(await look()).toEqual([SCRIPT_2]);
    expect(queries).toHaveLength(2);
  });

  it('tries again only as often as the caller asks for', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    answer = failing;
    await getScripts(sourcesUrl, { retries: 3, retryDelay: 1 });
    expect(queries).toHaveLength(3);
  });
});

const CODE = { 'data-code': '12345678' };
const TAG = `<script data-cfasync="false" nowprocket src="${SCRIPT_1}" async data-code="12345678"></script>`;
const AD = '<script src="https://ads.example/ad.js"></script>';
const PAGE = `<!DOCTYPE html><html><head>${AD}</head><body></body></html>`;
const PAGE_WITH_TAG = `<!DOCTYPE html><html><head>${TAG}\n${AD}</head><body></body></html>`;

type Options = Partial<Parameters<typeof serverTagMiddleware>[0]>;

// One request through the middleware, answered by `handler`.
function respond(handler: express.RequestHandler, options: Options = {}) {
  const app = express();
  app.use(serverTagMiddleware({ remoteUrl: sourcesUrl, retries: 1, scriptAttributes: CODE, ...options }));
  app.get('/', handler);
  return get(app, '/', 'publisher.com');
}

describe('automatic injection', () => {
  it('injects above the ad code for a plain res.send', async () => {
    expect(await respond((_req, res) => void res.send(PAGE))).toBe(PAGE_WITH_TAG);
  });

  it('injects above the ad code after res.type("html")', async () => {
    expect(await respond((_req, res) => void res.type('html').send(PAGE))).toBe(PAGE_WITH_TAG);
  });

  describe('res.render', () => {
    const views = fileURLToPath(new URL('./views', import.meta.url));

    // The view has `<!-- tag -->` where a template would print serverTagHtml.
    async function render(print: boolean) {
      const app = express();
      app.engine('html', (file, options, done) => {
        const html = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
        done(null, print ? html.replace('<!-- tag -->', (options as any).serverTagHtml) : html);
      });
      app.set('views', views);
      app.use(serverTagMiddleware({ remoteUrl: sourcesUrl, retries: 1, scriptAttributes: CODE }));
      app.get('/', (_req, res) => res.render('page.html'));
      return get(app, '/', 'publisher.com');
    }

    it('injects right after <head>', async () => {
      const html = await render(false);
      expect(html).toContain(`<head>${TAG}\n`);
      expect(html.split(TAG)).toHaveLength(2);
      expect(html.indexOf(TAG)).toBeLessThan(html.indexOf(AD));
    });

    it('adds no second tag when the template printed serverTagHtml', async () => {
      const html = await render(true);
      expect(html).toContain(`<head>\n  ${TAG}\n  ${AD}`);
      expect(html.split(SCRIPT_1)).toHaveLength(2);
    });
  });

  it('adds no second tag to a page that has one, however it was printed', async () => {
    const pages = [
      (res: express.Response) => `<html><head>${res.locals.serverTagHtml}</head></html>`,
      (res: express.Response) => injectScripts(PAGE, res.locals.serverTagScripts),
      () => `<html><head></head><body><script async src='${SCRIPT_1}'></script></body></html>`,
      // The account's tag with an earlier script URL, in a page the app cached.
      () => `<html><head>${TAG.replace(SCRIPT_1, 'https://old.example/a.js')}</head></html>`,
    ];
    for (const page of pages) {
      let sent = '';
      const html = await respond((_req, res) => void res.send((sent = page(res))));
      expect(html).toBe(sent);
    }
  });

  it('still injects when the tag is only mentioned or commented out', async () => {
    const head = `<link rel="preload" href="${SCRIPT_1}" as="script"><!-- ${TAG} -->`;
    expect(await respond((_req, res) => void res.send(`<html><head>${head}</head></html>`))).toBe(
      `<html><head>${TAG}\n${head}</head></html>`
    );
  });

  it('prints one tag when the middleware runs for the app and for the route', async () => {
    // Two lists with no URL in common, as when one of the two is still cached.
    const otherScript = 'https://three.example/c.js';
    const other = createServer((_req, res) => res.end(JSON.stringify([otherScript])));
    const otherUrl = await listen(other);
    try {
      const app = express();
      app.use(serverTagMiddleware({ remoteUrl: sourcesUrl, retries: 1 }));
      app.get('/', serverTagMiddleware({ remoteUrl: otherUrl, retries: 1 }), (_req, res) => {
        res.send(PAGE);
      });
      expect(await get(app, '/')).toBe(
        PAGE.replace('<head>', `<head>${generateScriptTags([otherScript])}\n`)
      );
    } finally {
      other.close();
    }
  });

  it('leaves everything but HTML pages alone', async () => {
    const fragment = '<div><header>Hi</header></div>';
    expect(await respond((_req, res) => void res.send(fragment))).toBe(fragment);
    expect(await respond((_req, res) => void res.type('text/plain').send(PAGE))).toBe(PAGE);
    expect(await respond((_req, res) => void res.json({ PAGE }))).toBe(JSON.stringify({ PAGE }));
    expect(await respond((_req, res) => void res.send({ PAGE }))).toBe(JSON.stringify({ PAGE }));
  });

  it('honours injectIntoHtml, shouldInject and injectPosition', async () => {
    const send: express.RequestHandler = (_req, res) => void res.send(PAGE);
    expect(await respond(send, { injectIntoHtml: false })).toBe(PAGE);
    expect(await respond(send, { shouldInject: () => false })).toBe(PAGE);
    expect(await respond(send, { injectPosition: '</head>' })).toBe(
      PAGE.replace('</head>', `${TAG}\n</head>`)
    );
    expect(await respond(send, { injectPosition: '<!-- nowhere -->' })).toBe(PAGE);
  });

  it('sends the page untouched when the list is empty', async () => {
    expect(await respond((_req, res) => void res.send(PAGE), { remoteUrl: 'http://127.0.0.1:1/' })).toBe(PAGE);
  });
});

describe('injectScripts', () => {
  it('finds the opening <head> tag whatever its attributes and case', () => {
    const tag = generateScriptTags([SCRIPT_1]);
    expect(injectScripts('<HEAD data-x="a>b">x', [SCRIPT_1])).toBe(`<HEAD data-x="a>b">${tag}\nx`);
    expect(injectScripts('<!-- <head> --><head>x', [SCRIPT_1])).toBe(`<!-- <head> --><head>${tag}\nx`);
  });

  it('goes after <html> when the page leaves <head> out', () => {
    expect(injectScripts('<html lang="en"><body><header>', [SCRIPT_1])).toBe(
      `<html lang="en">${generateScriptTags([SCRIPT_1])}\n<body><header>`
    );
  });

  it('keeps $ in an attribute as it is', () => {
    expect(injectScripts('<head>', [SCRIPT_1], { 'data-x': "$&$'" })).toContain(`data-x="$&$'"`);
  });

  it('stays fast on large pages with unclosed markup', () => {
    const started = Date.now();
    for (const piece of ['<!--', '<script ', '<script a="', "<head '", '<script a="b" ']) {
      injectScripts(piece.repeat(200_000), [SCRIPT_1]);
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
