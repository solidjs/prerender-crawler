// The server build's half of an integration: `serverModule`, a file it imports
// that the integration writes once the crawl is done, and `bundle`, packages
// compiled in as their server half. Worker targets differ in both.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PrerenderContext } from "../src/types.ts";
import { prerender } from "../src/vite.ts";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "prerender-vite-")));
  await writeFile(join(root, "package.json"), '{ "type": "module" }');
  await writeFile(join(root, "client.js"), "console.log(1);");
  await writeFile(
    join(root, "server.js"),
    `export default { fetch: async () => new Response("<p></p>") };
     export { half } from "pkg";
     export const load = () => import("pkg/data");
     export const more = () => import("pkg/data/more");`
  );
  const pkg = join(root, "node_modules/pkg");
  await mkdir(pkg, { recursive: true });
  const exports = {
    ".": { browser: "./client.js", default: "./server.js" },
    "./server": "./server.js"
  };
  await writeFile(
    join(pkg, "package.json"),
    JSON.stringify({ name: "pkg", type: "module", exports })
  );
  await writeFile(join(pkg, "client.js"), 'export const half = "client";');
  await writeFile(
    join(pkg, "server.js"),
    'export const half = "server " + import.meta.env.PRERENDER_MODE;'
  );
});
afterEach(() => rm(root, { recursive: true }));

const writes = (specifier: string, filename: string, contents: string) => ({
  name: specifier,
  serverModule: { specifier, filename },
  teardown: (context: PrerenderContext) =>
    context.emitFile({
      filename: join(context.serverDir!, filename),
      contents: `export default ${JSON.stringify(contents)};`
    })
});

describe("the server build", () => {
  it.each([
    ["node", "ssr"],
    ["webworker", "ssr"],
    ["node", "worker"],
    ["node", "moved"]
  ] as const)("of a %s target, in the %s environment", async (target, name) => {
    const outDir = `dist/${name}`;
    // `moved` writes somewhere other than its `outDir`
    const output = name === "moved" ? { dir: join(root, outDir) } : {};
    const server = {
      build: { outDir: "dist/worker", ssr: true, rollupOptions: { input: "server.js", output } }
    };
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: "silent",
      builder: {},
      ssr: { target },
      environments: {
        client: { build: { outDir: "dist/client", rollupOptions: { input: "client.js" } } },
        ssr: { build: { outDir: "dist/ssr", ssr: true, rollupOptions: { input: "server.js" } } },
        ...(name !== "ssr" && { worker: server })
      },
      plugins: [
        prerender({
          mode: "hybrid",
          serverEntry: `${outDir}/server.js`,
          integrations: [
            { name: "bundle", bundle: { pkg: "pkg/server" } },
            writes("pkg/data", ".data/index.mjs", "data"),
            writes("pkg/data/more", "more.mjs", "more")
          ]
        })
      ]
    });
    await builder.buildApp();
    const built = await import(
      /* @vite-ignore */ pathToFileURL(join(root, outDir, "server.js")).href
    );
    expect(built.half).toBe("server hybrid");
    expect((await built.load()).default).toBe("data");
    expect((await built.more()).default).toBe("more");
  });
});
