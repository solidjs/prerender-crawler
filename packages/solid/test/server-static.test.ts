// A `prerendered` call in a page the live server of a hybrid build renders
// answers from the artifact, and runs the function whenever
// the artifact cannot stand in for it.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runPrerender } from "prerender-crawler";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createServerReference,
  handleServerFunctionRequest,
  registerServerReference
} from "@solidjs/web/server-functions/server";
import { createRequestEvent, renderToString, setLinkClaim } from "@solidjs/web";
import { provideRequestEvent } from "@solidjs/web/storage";
import { prerendered } from "../src/server.ts";
import { serverFunctions } from "../src/integration.ts";
import { artifactReader, claimLinks, plainMarkup } from "../src/saved.ts";
import { CAPTURE_SINK, encodeArtifact, staticArtifactPathSync } from "../src/shared.ts";

let ids = 0;
const read = artifactReader.read;
const globals = globalThis as { [CAPTURE_SINK]?: unknown };

afterEach(() => {
  artifactReader.read = read;
  delete globals[CAPTURE_SINK];
  vi.unstubAllEnvs();
});

const withEvent = <T>(body: () => T): T =>
  provideRequestEvent(createRequestEvent(new Request("http://localhost/")), body);

function setup(result: unknown) {
  const id = `test/server-static.ts#fn${ids++}`;
  const run = vi.fn(async (_arg: string): Promise<unknown> => result);
  const fn = prerendered(createServerReference(registerServerReference(id, run)));
  const files = new Map<string, Uint8Array>();
  artifactReader.read = async file => files.get(file);
  vi.stubEnv("PRERENDER_MODE", "hybrid");
  vi.stubEnv("PRERENDER_BUILD", "b1");
  const save = async (arg: string, response: Response, build = "b1") =>
    void files.set(staticArtifactPathSync(id, [arg], build), await encodeArtifact(response));
  const saveLive = async (arg: string) => {
    const url = `http://localhost/_server/data/${encodeURIComponent(id)}?args=${encodeURIComponent(JSON.stringify([arg]))}`;
    const headers = { "Sec-Fetch-Site": "same-origin" };
    await save(
      arg,
      await handleServerFunctionRequest(new Request(url, { headers }), {
        provideEvent: provideRequestEvent
      })
    );
    run.mockClear();
  };
  return { fn, run, save, saveLive, call: (arg: string) => withEvent(() => fn(arg)) };
}

const chunk = (message: unknown) => {
  const json = JSON.stringify(message);
  const size = new TextEncoder().encode(json).length.toString(16).padStart(8, "0");
  return `;0x${size};${json}`;
};
const frames = (...rows: object[]) =>
  [{ type: "start", id: "x", version: 1 }, ...rows.map(r => ({ id: "x", r }))].map(chunk).join("");
const html = (value: string) => ({ "": { kind: "html", value, digest: "0" } });
const frameResponse = (body: string) => new Response(body, { headers: { "X-Frame-Stream": "x" } });

describe("prerendered (server half, hybrid posture)", () => {
  it("answers from the artifact without running the function, rich values included", async () => {
    const value = { at: new Date(5), tags: new Map([["a", 1]]) };
    const { run, saveLive, call } = setup(value);
    await saveLive("a");
    expect(await call("a")).toEqual(value);
    expect(run).not.toHaveBeenCalled();
  });

  it("answers a call that returned nothing", async () => {
    const { run, saveLive, call } = setup(undefined);
    await saveLive("a");
    expect(await call("a")).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("runs the function for arguments the build never saw, or another build's artifact", async () => {
    const { run, save, saveLive, call } = setup("live");
    await saveLive("a");
    await save("c", Response.json("old"), "b0");
    expect(await call("b")).toBe("live");
    expect(await call("c")).toBe("live");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("runs the function when the artifact does not decode to a value", async () => {
    const { run, save, call } = setup("live");
    const json = { "X-Server-Function-Format": "8" };
    await save("bad", new Response("{", { headers: json }));
    await save("raw", new Response("old", { headers: { "X-Content-Raw": "1" } }));
    await save(
      "to",
      new Response("null", { headers: { ...json, "X-Server-Function-Redirect": "/" } })
    );
    await save("new", new Response("old", { headers: { "X-Server-Function-Format": "99" } }));
    for (const arg of ["bad", "raw", "to", "new"]) expect(await call(arg)).toBe("live");
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("runs the function outside a hybrid build, and while the crawl captures", async () => {
    const { run, saveLive, call } = setup("live");
    await saveLive("a");
    globals[CAPTURE_SINK] = { capture() {} };
    await call("a");
    delete globals[CAPTURE_SINK];
    vi.stubEnv("PRERENDER_MODE", undefined);
    await call("a");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("answers a plain server component with a component, and runs any other", async () => {
    const live = () => "live";
    const { run, save, call } = setup(live);
    await save("plain", frameResponse(frames(html("<p>caf\u00e9</p>"), { ":complete": true })));
    await save(
      "slot",
      frameResponse(frames(html("<!--slot:a:start--><!--slot:a:end-->"), { ":complete": true }))
    );
    const saved = (await call("plain")) as () => { t: string };
    expect(run).not.toHaveBeenCalled();
    expect(saved().t).toBe("<p>caf\u00e9</p>");
    expect(await call("slot")).toBe(live);
  });

  it("takes only a single complete block of markup from a frame stream", () => {
    const done = { ":complete": true };
    expect(plainMarkup(frames(html("<p>a</p>"), done))).toBe("<p>a</p>");
    expect(plainMarkup(frames(html("<p>a</p>")))).toBeUndefined();
    expect(
      plainMarkup(frames(html("<p>a</p>"), { "slot:a": { kind: "slot" } }, done))
    ).toBeUndefined();
    expect(plainMarkup(frames(html("<p>a</p>"), { ":error": "x" }, done))).toBeUndefined();
    expect(plainMarkup(frames(html("<p>a</p>"), done).slice(0, -3))).toBeUndefined();
    expect(plainMarkup("<!doctype html>")).toBeUndefined();
  });

  it("gives saved links this render's link state", () => {
    const seen: unknown[] = [];
    let out = "";
    renderToString(() => {
      setLinkClaim(attrs => (seen.push(attrs), attrs.href === "/?a=1&b=2" ? " data-active" : ""));
      out = claimLinks(
        '<a class="x" href="/?a=1&amp;b=2">1</a><a href="/b" download>2</a><abbr>3</abbr>'
      );
      return "";
    });
    expect(out).toBe(
      '<a class="x" href="/?a=1&amp;b=2" data-active>1</a><a href="/b" download>2</a><abbr>3</abbr>'
    );
    expect(seen).toEqual([
      { class: "x", href: "/?a=1&b=2" },
      { href: "/b", download: "" }
    ]);
  });

  it("leaves links spelled in scripts, styles and comments alone", () => {
    const html = `<script>x = "<a href='/'>"; y = '<a href="/">'</script><!--<a href="/">-->`;
    let out = "";
    renderToString(() => {
      setLinkClaim(() => " data-active");
      out = claimLinks(html + '<a href="/">1</a>');
      return "";
    });
    expect(out).toBe(html + '<a href="/" data-active>1</a>');
  });

  it("builds the calls the server reads into modules of the server output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prerender-"));
    try {
      const names = ["one", "empty"].map(name => `test/server-static.ts#${name}${ids++}`);
      const [one, empty] = names.map(id =>
        prerendered(
          createServerReference(
            registerServerReference(id, async (n: number) => (n ? { n, id } : new Response(null)))
          )
        )
      );
      const serverDir = join(dir, "server");
      const result = await runPrerender({
        mode: "hybrid",
        buildId: "b1",
        outDir: join(dir, "client"),
        serverDir,
        integrations: [serverFunctions()],
        transport: {
          fetch: async request => {
            if (new URL(request.url).pathname.startsWith("/_server/"))
              return handleServerFunctionRequest(
                new Request(request, { headers: { "Sec-Fetch-Site": "same-origin" } }),
                { provideEvent: provideRequestEvent }
              );
            await withEvent(() => Promise.all([one(1), one(2), empty(0)]));
            return new Response("<p></p>", { headers: { "content-type": "text/html" } });
          }
        }
      });
      const index = pathToFileURL(join(serverDir, "_prerendered/index.mjs")).href;
      const { default: answers } = await import(/* @vite-ignore */ index);
      expect(result.files.every(file => !file.filename.startsWith("/"))).toBe(true);
      const path = staticArtifactPathSync(names[0], [2], "b1");
      expect(Object.keys(answers)).toHaveLength(2);
      expect((await answers[path]()).default).toContain("solid-prerender-artifact/1");
      expect(await readdir(join(dir, "client/_static/b1"))).toHaveLength(3);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
