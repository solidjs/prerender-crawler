// The Vite plugin: `prerender()` from `prerender-crawler/vite`.
//
// Framework-agnostic by construction. It knows two things about the app:
// that `vite build` produces a client output directory, and that some
// environment's output includes a module exporting a fetch-shaped handler
// (`handleRequest` or `fetch`: Request in, Response out). Anything
// framework-specific rides along as an integration (see
// `PrerenderIntegration`), the same seam the engine exposes to non-Vite
// drivers. Which pages exist is the server's to say — through links and
// the hint header (see ./announce.ts) — not something read off the disk.
//
// Responsibilities, all build-only:
//
// 1. Orchestration: a `buildApp` hook (declaring one claims the app build;
//    Vite's build-everything fallback stands down) that builds the
//    remaining environments, imports the built server handler, and drives
//    the crawl against it in-process — no HTTP server, no subprocess.
//    Pages and integration-emitted files land in the client output.
// 2. Posture: `import.meta.env.PRERENDER_MODE` is defined in every build
//    environment so runtime code can ask "am I a prerendered build, and of
//    which kind" — the one bit of client-side knowledge integrations need —
//    and `import.meta.env.PRERENDER_BUILD` names the build, so files an
//    integration versions by it resolve to the same urls on both sides.
//    Absent (dev, or a build without this plugin) means "live".
import path from "node:path";
import type { Plugin } from "vite";
import { runPrerender } from "./crawl.ts";
import { moduleTransport } from "./transports.ts";
import type { PrerenderOptions } from "./types.ts";

export { redirects } from "./redirects.ts";
export type { RedirectsIntegrationOptions } from "./redirects.ts";
export { report } from "./report.ts";
export type {
  PrerenderReport,
  ReportIntegrationOptions,
  ReportPage,
  ReportSkip
} from "./report.ts";
export { sitemap } from "./sitemap.ts";
export type { SitemapChangeFrequency, SitemapEntry, SitemapIntegrationOptions } from "./sitemap.ts";
export type * from "./types.ts";

/** The `import.meta.env` key the plugin defines with the build's `PrerenderMode`. */
export const PRERENDER_MODE_ENV = "PRERENDER_MODE";
/** The `import.meta.env` key the plugin defines with the build's `buildId`. */
export const PRERENDER_BUILD_ENV = "PRERENDER_BUILD";

export interface PrerenderPluginOptions extends Omit<PrerenderOptions, "serverDir"> {
  /**
   * Path (relative to the project root) of the built module exporting the
   * request handler — `handleRequest`, `fetch`, or `default.fetch`.
   * Defaults to `server.js` inside the `ssr` environment's output directory.
   */
  serverEntry?: string;
}

/**
 * Prerenders the app at build time: crawls the built server handler from
 * `pages` (default `["/"]`, plus every page the server announces on the
 * hint header, plus every same-origin link discovered along the way) and
 * writes each page's HTML — and whatever the integrations emit — into the
 * client output.
 *
 * ```ts
 * import { prerender } from "prerender-crawler/vite";
 * export default defineConfig({
 *   plugins: [framework(), prerender({ mode: "static", integrations: [...] })]
 * });
 * ```
 */
export function prerender(options: PrerenderPluginOptions = {}): Plugin {
  const mode = options.mode ?? "static";
  // One id for every environment and the crawl: the client derives artifact
  // urls from it, the integrations write under it. Minted per process, not
  // per plugin instance: a build may evaluate the config (and so call
  // `prerender()`) more than once, and every instance must agree.
  const buildId = options.buildId ?? (processBuild[BUILD_ID] ??= mintBuildId());

  const integrations = options.integrations ?? [];
  // the trailing colon keeps one placeholder from being a prefix of another
  const serverModules = integrations
    .flatMap(integration => integration.serverModule ?? [])
    .map((module, index) => ({ ...module, placeholder: `prerender-server-module:${index}:` }));
  const serverDirs = new Set<string>();
  const bundled: Record<string, string> = Object.assign({}, ...integrations.map(i => i.bundle));

  return {
    name: "prerender",
    apply: "build",
    config() {
      // Vite merges `import.meta.env.*` defines into the whole-object form
      // too, so `import.meta.env.PRERENDER_MODE` and `import.meta.env`
      // destructuring both see it. Every environment gets it: the server
      // build may legitimately ask as well.
      return {
        define: {
          [`import.meta.env.${PRERENDER_MODE_ENV}`]: JSON.stringify(mode),
          [`import.meta.env.${PRERENDER_BUILD_ENV}`]: JSON.stringify(buildId)
        }
      };
    },
    configEnvironment(name, config) {
      if ((config.consumer ?? (name === "client" ? "client" : "server")) === "server")
        return { resolve: { noExternal: Object.keys(bundled) } };
    },
    // External, not a chunk: a build without code splitting (a worker target)
    // would inline a chunk, and the file written later would never be read.
    resolveId: {
      order: "pre",
      handler(id, importer) {
        if (this.environment.config.consumer !== "server") return;
        const module = serverModules.find(module => module.specifier === id);
        if (module) return { id: module.placeholder, external: true };
        if (Object.hasOwn(bundled, id))
          return this.resolve(bundled[id], importer, { skipSelf: true });
      }
    },
    generateBundle(output, bundle) {
      if (output.dir && this.environment.config.consumer === "server")
        serverDirs.add(path.resolve(this.environment.config.root, output.dir));
      for (const { placeholder, filename } of serverModules) {
        let used = false;
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== "chunk" || !chunk.code.includes(placeholder)) continue;
          used = true;
          const relative = path.posix.relative(path.posix.dirname(chunk.fileName), filename);
          chunk.code = chunk.code.replaceAll(
            placeholder,
            relative.startsWith("../") ? relative : "./" + relative
          );
        }
        if (used)
          this.emitFile({ type: "asset", fileName: filename, source: "export default {};\n" });
      }
    },
    buildApp: {
      order: "post",
      async handler(builder) {
        // Build whatever is not yet built, in definition order. Frameworks
        // that build the client first at normal order have already done so
        // here; declaring this hook suppressed the fallbacks that would
        // otherwise have built the rest.
        for (const environment of Object.values(builder.environments)) {
          if (!environment.isBuilt) await builder.build(environment);
        }

        const root = builder.config.root;
        const logger = builder.config.logger;
        const clientOut = path.resolve(
          root,
          builder.environments.client?.config.build.outDir ?? "dist/client"
        );
        const ssrOut = path.resolve(
          root,
          builder.environments.ssr?.config.build.outDir ?? "dist/server"
        );
        const entry = options.serverEntry
          ? path.resolve(root, options.serverEntry)
          : path.join(ssrOut, "server.js");
        // the entry may come from a server environment other than `ssr`
        const serverOut =
          [...serverDirs]
            .filter(dir => entry.startsWith(dir + path.sep))
            .sort((a, b) => b.length - a.length)[0] ?? ssrOut;

        let transport;
        try {
          transport = await moduleTransport(entry);
        } catch (error) {
          throw new Error(
            `${describe(error)} Prerendering renders pages through the server build — make ` +
              `sure an SSR build runs (the server build is a build-time tool here; it need not ` +
              `be deployed) or point \`serverEntry\` at the module.`,
            { cause: error }
          );
        }
        const { serverEntry: _entry, ...crawl } = options;
        const result = await runPrerender({
          ...crawl,
          mode,
          buildId,
          transport,
          outDir: clientOut,
          serverDir: serverOut
        });

        const written = result.pages.filter(page => page.emitted).length;
        const redirected = result.redirects.length
          ? `, ${result.redirects.length} redirect(s)`
          : "";
        logger.info(
          `[prerender] rendered ${result.pages.length} page(s) (${written} written)` +
            `${redirected}, ${result.files.length} file(s) emitted -> ${path.relative(root, clientOut)}`
        );
        for (const miss of result.skipped) {
          logger.warn(`[prerender] skipped ${miss.path}: ${describe(miss.error)}`);
        }
      }
    }
  };
}

const BUILD_ID = Symbol.for("prerender-crawler.buildId");
const processBuild = globalThis as { [BUILD_ID]?: string };
const mintBuildId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));
