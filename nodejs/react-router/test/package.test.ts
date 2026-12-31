import { exec } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The package as npm would publish it: built, packed, and installed from the
// tarball outside the repo, beside each React Router it supports (the other
// tests run on 7).
const run = promisify(exec);
const root = fileURLToPath(new URL("..", import.meta.url));
let clean: string;

const ROUTERS = {
  "React Router 6": { install: "react-router-dom@6 react@18 react-dom@18", server: "react-router-dom/server" },
  "React Router 7": { install: "react-router@7 react@19 react-dom@19 @types/react@19", server: "react-router" },
  "React Router 8": { install: "react-router@8 react@19 react-dom@19", server: "react-router" },
};
type Router = keyof typeof ROUTERS;
const names = Object.keys(ROUTERS) as Router[];
const folder = (router: Router) => join(clean, router.replaceAll(" ", "-"));

// A script for each folder: one server-rendered page with the tag, its script
// list coming from a real sources server.
const APP = `
const { createServer } = require("node:http");

module.exports = async (serverTag, router, { createElement: h }, { renderToStaticMarkup }) => {
  const { ServerTag, serverTagLoader } = serverTag;
  if (serverTag.default !== ServerTag) throw new Error("the default export is not ServerTag");
  const sources = createServer((req, res) => res.end('["https://one.example/a.js"]'));
  await new Promise(resolve => sources.listen(0, "127.0.0.1", resolve));
  const remoteUrl = "http://127.0.0.1:" + sources.address().port;
  const page = h("html", null, h("head", null,
    h(ServerTag, { scriptAttributes: { "data-code": "123" } })));
  const handler = router.createStaticHandler([
    { path: "/", loader: () => serverTagLoader({ remoteUrl }), element: page },
  ]);
  const context = await handler.query(new Request("http://site.example/"));
  process.stdout.write(renderToStaticMarkup(h(router.StaticRouterProvider, {
    router: router.createStaticRouter(handler.dataRoutes, context), context, hydrate: false,
  })));
  sources.closeAllConnections();
  sources.close();
};
`;

const TYPES = `
import ServerTag, { serverTagLoader, type ServerTagProps } from "@adunblock/server-tag-react-router";
import type { FC } from "react";
const component: FC<ServerTagProps> = ServerTag;
const list: Promise<{ js: string[] }> = serverTagLoader({ remoteUrl: "https://s.example/" });
// @ts-expect-error remoteUrl is required, so the types are the real ones
serverTagLoader({});
export { component, list };
`;

beforeAll(async () => {
  clean = mkdtempSync(join(tmpdir(), "server-tag-react-router-"));
  await run("npm run build", { cwd: root });
  const { stdout } = await run(`npm pack --ignore-scripts --pack-destination "${clean}"`, { cwd: root });
  const tarball = stdout.trim().split("\n").pop()!.trim();

  await Promise.all(
    names.map(async (name) => {
      const cwd = folder(name);
      const { install, server } = ROUTERS[name];
      mkdirSync(cwd);
      writeFileSync(join(cwd, "package.json"), '{ "private": true }');
      writeFileSync(join(cwd, "app.cjs"), APP);
      writeFileSync(
        join(cwd, "require.cjs"),
        `require("./app.cjs")(require("@adunblock/server-tag-react-router"), require("${server}"), require("react"), require("react-dom/server"));`
      );
      writeFileSync(
        join(cwd, "import.mjs"),
        `import * as serverTag from "@adunblock/server-tag-react-router";
import * as router from "${server === "react-router" ? server : `${server}.mjs`}";
import React from "react";
import ReactDOMServer from "react-dom/server";
import app from "./app.cjs";
await app(serverTag, router, React, ReactDOMServer);`
      );
      writeFileSync(join(cwd, "types.cts"), TYPES);
      writeFileSync(join(cwd, "types.mts"), TYPES);
      await run(`npm install --prefer-offline --no-audit --no-fund ../${tarball} ${install}`, { cwd });
    })
  );
}, 180_000);

afterAll(() => {
  if (clean) rmSync(clean, { recursive: true, force: true });
});

describe.concurrent("the packed package", () => {
  const page =
    '<html><head><script data-cfasync="false" nowprocket="" src="https://one.example/a.js" async="" data-code="123"></script></head></html>';

  it.each(names.flatMap((name) => ["require.cjs", "import.mjs"].map((file) => [name, file] as const)))(
    "prints the tag on %s through %s",
    async (name, file) => {
      const { stdout, stderr } = await run(`node ${file}`, { cwd: folder(name) });
      expect(stderr).toBe("");
      expect(stdout).toBe(page);
    },
    30_000
  );

  it("brings no React Router of its own", () => {
    for (const name of ["React Router 7", "React Router 8"] as const) {
      expect(existsSync(join(folder(name), "node_modules/react-router/package.json"))).toBe(true);
      expect(existsSync(join(folder(name), "node_modules/react-router-dom"))).toBe(false);
    }
  });

  it.each([
    ["nodenext", "nodenext", "types.cts types.mts"],
    ["esnext", "bundler", "types.mts"],
    ["commonjs", "node10", "types.cts"],
  ])("has types for module %s, resolution %s", async (module, resolution, files) => {
    const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
    // tsc prints its errors on stdout and exits non-zero, which rejects.
    const { stdout } = await run(
      `node "${tsc}" --noEmit --strict --target es2020 --lib es2020,dom --module ${module} --moduleResolution ${resolution} --types react --esModuleInterop ${files}`,
      { cwd: folder("React Router 7") }
    ).catch((error) => ({ stdout: error.stdout || error.message }));
    expect(stdout).toBe("");
  }, 60_000);
});
